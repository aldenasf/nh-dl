import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import decodeWebp, { init as initWebpDecoder } from '@jsquash/webp/decode.js';
import { encode as encodePng } from 'fast-png';
import { PDFDocument, type PDFImage } from 'pdf-lib';
import type { PdfEngineChoice } from './types.js';

export const DEFAULT_WASM_PDF_WARNING =
    'Warning: Default WASM PDF engine can be slow on large .webp galleries. Run "nh-dl setup --fast-pdf" to enable the faster native sharp engine.';

export function getNativeCacheDir(): string {
    return path.join(os.homedir(), '.nh-dl', 'native');
}

type SharpPipeline = {
    flatten(opts: { background: string }): SharpPipeline;
    jpeg(opts: { quality: number }): SharpPipeline;
    toBuffer(): Promise<Buffer>;
};
type SharpFn = (input: Buffer) => SharpPipeline;

let cachedSharp: SharpFn | null | undefined;
let webpInitPromise: Promise<void> | null = null;

async function ensureWebpInitialized(): Promise<void> {
    if (!webpInitPromise) {
        webpInitPromise = (async () => {
            const req = createRequire(import.meta.url);
            const wasmPath = req.resolve('@jsquash/webp/codec/dec/webp_dec.wasm');
            const wasmBytes = await fs.readFile(wasmPath);
            const wasmModule = await WebAssembly.compile(new Uint8Array(wasmBytes));
            await initWebpDecoder(wasmModule);
        })();
    }
    await webpInitPromise;
}

export function resetPdfEngineCache(): void {
    cachedSharp = undefined;
}

export async function tryLoadSharp(): Promise<SharpFn | null> {
    if (cachedSharp !== undefined) {
        return cachedSharp;
    }

    const req = createRequire(import.meta.url);

    try {
        const mod = req('sharp') as SharpFn | { default?: SharpFn };
        const fn = typeof mod === 'function' ? mod : mod?.default;
        if (typeof fn === 'function') {
            cachedSharp = fn;
            return cachedSharp;
        }
    } catch {
        // Try native cache directory next
    }

    const nativePkgJson = path.join(getNativeCacheDir(), 'package.json');
    if (fsSync.existsSync(nativePkgJson)) {
        try {
            const nativeReq = createRequire(nativePkgJson);
            const mod = nativeReq('sharp') as SharpFn | { default?: SharpFn };
            const fn = typeof mod === 'function' ? mod : mod?.default;
            if (typeof fn === 'function') {
                cachedSharp = fn;
                return cachedSharp;
            }
        } catch {
            // Fall through to null
        }
    }

    cachedSharp = null;
    return null;
}

export async function isFastPdfAvailable(): Promise<boolean> {
    return (await tryLoadSharp()) !== null;
}

export async function resolvePdfEngine(
    choice: PdfEngineChoice = 'auto',
    loadSharp: () => Promise<SharpFn | null> = tryLoadSharp,
): Promise<'sharp' | 'wasm'> {
    if (choice === 'wasm') return 'wasm';
    const sharpFn = await loadSharp();
    if (choice === 'native') {
        if (!sharpFn) {
            throw new Error(
                'Native sharp engine requested (--pdf-engine native) but sharp is not installed. Run "nh-dl setup --fast-pdf" first.',
            );
        }
        return 'sharp';
    }
    return sharpFn ? 'sharp' : 'wasm';
}

function detectPackageManager(): { cmd: string; args: string[] } {
    const userAgent = process.env.npm_config_user_agent ?? '';
    if (userAgent.startsWith('bun/')) {
        return { cmd: 'bun', args: ['add', 'sharp'] };
    }
    if (userAgent.startsWith('pnpm/')) {
        return { cmd: 'pnpm', args: ['add', 'sharp'] };
    }
    return { cmd: 'npm', args: ['install', '--no-save', 'sharp'] };
}

export async function setupFastPdf(): Promise<string> {
    const nativeDir = getNativeCacheDir();
    await fs.mkdir(nativeDir, { recursive: true });

    const pkgPath = path.join(nativeDir, 'package.json');
    if (!fsSync.existsSync(pkgPath)) {
        await fs.writeFile(
            pkgPath,
            JSON.stringify({ name: 'nh-dl-native-pdf', private: true, version: '1.0.0' }, null, 2),
            'utf8',
        );
    }

    const { cmd, args } = detectPackageManager();
    const isWin = process.platform === 'win32';
    const fullArgs =
        cmd === 'npm'
            ? [...args, '--include=optional', `--os=${process.platform}`, `--cpu=${process.arch}`]
            : args;

    await new Promise<void>((resolve, reject) => {
        const child = isWin
            ? spawn('cmd.exe', ['/d', '/s', '/c', `${cmd} ${fullArgs.join(' ')}`], {
                  cwd: nativeDir,
                  stdio: 'inherit',
              })
            : spawn(cmd, fullArgs, {
                  cwd: nativeDir,
                  stdio: 'inherit',
              });
        child.on('error', reject);
        child.on('exit', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(
                    new Error(`${cmd} ${fullArgs.join(' ')} exited with code ${code ?? 'unknown'}`),
                );
            }
        });
    });

    resetPdfEngineCache();
    try {
        const nativeReq = createRequire(pkgPath);
        const mod = nativeReq('sharp') as SharpFn | { default?: SharpFn };
        const fn = typeof mod === 'function' ? mod : mod?.default;
        if (typeof fn !== 'function') {
            throw new Error('Loaded sharp module did not export a function.');
        }
        cachedSharp = fn;
    } catch (err) {
        throw new Error(
            `sharp installation finished, but the module could not be loaded: ${(err as Error).message}`,
        );
    }
    return nativeDir;
}

async function decodeWebpToPngBuffer(bytes: Buffer): Promise<Uint8Array> {
    await ensureWebpInitialized();
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const imageData = await decodeWebp(copy.buffer);
    return encodePng({
        width: imageData.width,
        height: imageData.height,
        data: imageData.data,
        channels: 4,
    });
}

async function embedImageIntoPdf(
    pdfDoc: PDFDocument,
    filePath: string,
    sharpFn: SharpFn | null,
): Promise<PDFImage> {
    const rawBytes = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();

    if (ext === '.jpg' || ext === '.jpeg') {
        try {
            return await pdfDoc.embedJpg(rawBytes);
        } catch {
            // Fall through in case file extension did not match image bytes
        }
    }

    if (ext === '.png') {
        try {
            return await pdfDoc.embedPng(rawBytes);
        } catch {
            // Fall through in case file extension did not match image bytes
        }
    }

    if (sharpFn) {
        const jpgBuffer = await sharpFn(rawBytes)
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: 92 })
            .toBuffer();
        return pdfDoc.embedJpg(jpgBuffer);
    }

    if (ext === '.webp' || ext === '.jpg' || ext === '.jpeg' || ext === '.png') {
        const pngBytes = await decodeWebpToPngBuffer(rawBytes);
        return pdfDoc.embedPng(pngBytes);
    }

    throw new Error(
        `Unsupported image format "${ext}" for pure-JS PDF engine. Run "nh-dl setup --fast-pdf" to enable sharp.`,
    );
}

export interface BuildPdfOptions {
    engine?: PdfEngineChoice;
}

export async function buildPdfFromImages(
    imagePaths: string[],
    pdfPath: string,
    options: BuildPdfOptions = {},
): Promise<'sharp' | 'wasm'> {
    if (imagePaths.length === 0) {
        throw new Error('No images provided for PDF generation.');
    }

    const engineChoice = options.engine ?? 'auto';
    const resolvedEngine = await resolvePdfEngine(engineChoice);
    const sharpFn = resolvedEngine === 'sharp' ? await tryLoadSharp() : null;

    const sortedPaths = [...imagePaths].sort((a, b) =>
        path.basename(a).localeCompare(path.basename(b)),
    );
    const tmpPath = `${pdfPath}.tmp`;

    try {
        await fs.mkdir(path.dirname(path.resolve(pdfPath)), { recursive: true });
        const pdfDoc = await PDFDocument.create();

        for (const imgPath of sortedPaths) {
            const embedded = await embedImageIntoPdf(pdfDoc, imgPath, sharpFn);
            const page = pdfDoc.addPage([embedded.width, embedded.height]);
            page.drawImage(embedded, {
                x: 0,
                y: 0,
                width: embedded.width,
                height: embedded.height,
            });
        }

        const pdfBytes = await pdfDoc.save();
        await fs.writeFile(tmpPath, pdfBytes);
        await fs.rename(tmpPath, pdfPath);
        return resolvedEngine;
    } catch (err) {
        if (fsSync.existsSync(tmpPath)) {
            await fs.rm(tmpPath, { force: true });
        }
        throw err;
    }
}
