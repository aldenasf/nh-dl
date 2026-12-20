import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { encode as encodePng } from 'fast-png';
import { unzipSync } from 'fflate';
import type { PDFObject } from 'pdf-lib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import { LibraryIndex } from './library.js';
import { loadWebState, updateWebState, WEB_STATE_FILE } from './state.js';

export interface WebServerLogger {
    info(message: string): void;
    warn(message: string): void;
    success(message: string): void;
}

const defaultWebLogger: WebServerLogger = {
    info: (message) => console.log(message),
    warn: (message) => console.warn(message),
    success: (message) => console.log(message),
};

export const DEFAULT_WEB_PORT = 17013;

const STATIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'static');

const MIME_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.pdf': 'application/pdf',
};

function getMimeType(filePath: string): string {
    return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function isWithinRoot(rootDir: string, targetResolved: string): boolean {
    const rel = path.relative(rootDir, targetResolved);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSafeSingleSegment(segment: string): boolean {
    return (
        Boolean(segment) &&
        !segment.includes('/') &&
        !segment.includes('\\') &&
        !segment.includes('..') &&
        !segment.includes('\0')
    );
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
    res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > 1024 * 1024) {
            throw new Error('Request body too large');
        }
        chunks.push(buf);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
    }
    return parsed as Record<string, unknown>;
}

function resolveFlateChannels(
    doc: PDFDocument,
    colorSpaceObj: PDFObject | undefined,
): 1 | 3 | null {
    const cs = doc.context.lookup(colorSpaceObj);
    if (cs === PDFName.of('DeviceRGB')) return 3;
    if (cs === PDFName.of('DeviceGray')) return 1;
    if (cs instanceof PDFArray && cs.size() >= 1) {
        const kind = doc.context.lookup(cs.get(0));
        if (kind === PDFName.of('CalRGB')) return 3;
        if (kind === PDFName.of('CalGray')) return 1;
        if (kind === PDFName.of('ICCBased') && cs.size() >= 2) {
            const profile = doc.context.lookup(cs.get(1));
            if (profile instanceof PDFRawStream) {
                const nObj = doc.context.lookup(profile.dict.get(PDFName.of('N')));
                if (nObj instanceof PDFNumber) {
                    const n = nObj.asNumber();
                    if (n === 1 || n === 3) return n;
                }
            }
        }
    }
    return null;
}

function decodeFlatePdfImage(doc: PDFDocument, stream: PDFRawStream): Uint8Array | null {
    const decodeParms = doc.context.lookup(stream.dict.get(PDFName.of('DecodeParms')));
    if (decodeParms instanceof PDFDict) {
        const predictor = doc.context.lookup(decodeParms.get(PDFName.of('Predictor')));
        if (predictor instanceof PDFNumber && predictor.asNumber() > 1) {
            return null;
        }
    }

    const widthObj = doc.context.lookup(stream.dict.get(PDFName.of('Width')));
    const heightObj = doc.context.lookup(stream.dict.get(PDFName.of('Height')));
    const width = widthObj instanceof PDFNumber ? widthObj.asNumber() : 0;
    const height = heightObj instanceof PDFNumber ? heightObj.asNumber() : 0;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        return null;
    }

    const bpcObj = doc.context.lookup(stream.dict.get(PDFName.of('BitsPerComponent')));
    const bpc = bpcObj instanceof PDFNumber ? bpcObj.asNumber() : 8;
    if (bpc !== 8) return null;

    const channels = resolveFlateChannels(doc, stream.dict.get(PDFName.of('ColorSpace')));
    if (!channels) return null;

    const inflated = zlib.inflateSync(stream.contents);
    const expectedBytes = width * height * channels;
    if (inflated.length < expectedBytes) return null;

    return encodePng({
        width,
        height,
        channels,
        data: new Uint8Array(inflated.buffer, inflated.byteOffset, expectedBytes),
    });
}

async function extractFirstPdfImage(
    pdfPath: string,
): Promise<{ bytes: Uint8Array; mime: string } | null> {
    try {
        const pdfBytes = await fs.readFile(pdfPath);
        const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
        const pages = doc.getPages();
        if (pages.length === 0) return null;

        const resourcesObj = pages[0].node.get(PDFName.of('Resources'));
        const resources = doc.context.lookup(resourcesObj);
        if (!(resources instanceof PDFDict)) return null;

        const xObjects = resources.lookupMaybe(PDFName.of('XObject'), PDFDict);
        if (!xObjects) return null;

        for (const [, value] of xObjects.entries()) {
            const obj = doc.context.lookup(value);
            if (!(obj instanceof PDFRawStream)) continue;
            if (obj.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;

            const rawFilter = doc.context.lookup(obj.dict.get(PDFName.of('Filter')));
            const filter =
                rawFilter instanceof PDFArray && rawFilter.size() === 1
                    ? doc.context.lookup(rawFilter.get(0))
                    : rawFilter;

            if (filter === PDFName.of('DCTDecode')) {
                return { bytes: obj.contents, mime: 'image/jpeg' };
            }
            if (filter === PDFName.of('FlateDecode')) {
                const pngBytes = decodeFlatePdfImage(doc, obj);
                if (pngBytes) {
                    return { bytes: pngBytes, mime: 'image/png' };
                }
            }
        }
    } catch {
        // Fallback to placeholder in UI if PDF has no extractable image stream
    }
    return null;
}

function serveFile(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    filePath: string,
    cacheControl: string,
): void {
    let stat: fsSync.Stats;
    try {
        stat = fsSync.statSync(filePath);
        if (!stat.isFile()) {
            sendText(res, 404, 'Not found');
            return;
        }
    } catch {
        sendText(res, 404, 'Not found');
        return;
    }

    const mime = getMimeType(filePath);
    const range = req.headers.range;

    if (range) {
        const match = range.match(/^bytes=(\d*)-(\d*)$/);
        if (match) {
            const start = match[1] ? Number.parseInt(match[1], 10) : 0;
            const end = match[2]
                ? Math.min(stat.size - 1, Number.parseInt(match[2], 10))
                : stat.size - 1;
            if (start <= end && start < stat.size) {
                res.writeHead(206, {
                    'Content-Type': mime,
                    'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                    'Accept-Ranges': 'bytes',
                    'Content-Length': end - start + 1,
                    'Cache-Control': cacheControl,
                });
                fsSync.createReadStream(filePath, { start, end }).pipe(res);
                return;
            }
        }
    }

    res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
    });
    fsSync.createReadStream(filePath).pipe(res);
}

export interface WebServerOptions {
    outputDir: string;
    statePath?: string;
    useSavedLibraryDir?: boolean;
    staticDir?: string;
    pin?: string;
    isLocalClient?: (req: http.IncomingMessage) => boolean;
}

export function timingSafeMatch(a: string, b: string): boolean {
    const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
    const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function isAuthorized(req: http.IncomingMessage, pin: string, sessionToken: string): boolean {
    const cookieHeader = req.headers.cookie ?? '';
    for (const part of cookieHeader.split(';')) {
        const [k, ...rest] = part.trim().split('=');
        if (k === 'nh_dl_session') {
            const val = rest.join('=');
            if (timingSafeMatch(val, sessionToken)) return true;
        }
    }

    const header = req.headers.authorization;
    if (!header?.startsWith('Basic ')) return false;
    try {
        const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
        const colonIdx = decoded.indexOf(':');
        if (colonIdx === -1) return false;
        const user = decoded.slice(0, colonIdx);
        const pass = decoded.slice(colonIdx + 1);
        return timingSafeMatch(pass, pin) || (pass === '' && timingSafeMatch(user, pin));
    } catch {
        return false;
    }
}

export function isLoopbackAddress(addr: string | undefined): boolean {
    if (!addr) return false;
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

class ByteLruCache<T> {
    private map = new Map<string, { value: T; byteLength: number }>();
    private totalBytes = 0;

    constructor(
        private readonly maxEntries: number,
        private readonly maxBytes: number,
    ) {}

    get(key: string): T | undefined {
        const hit = this.map.get(key);
        if (!hit) return undefined;
        this.map.delete(key);
        this.map.set(key, hit);
        return hit.value;
    }

    set(key: string, value: T, byteLength: number): void {
        const existing = this.map.get(key);
        if (existing) {
            this.totalBytes -= existing.byteLength;
            this.map.delete(key);
        }
        if (byteLength > this.maxBytes) return;
        while (
            this.map.size > 0 &&
            (this.map.size >= this.maxEntries || this.totalBytes + byteLength > this.maxBytes)
        ) {
            const oldestKey = this.map.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = this.map.get(oldestKey);
            if (oldest) this.totalBytes -= oldest.byteLength;
            this.map.delete(oldestKey);
        }
        this.map.set(key, { value, byteLength });
        this.totalBytes += byteLength;
    }
}

export function createWebServer(options: WebServerOptions): {
    server: http.Server;
    library: LibraryIndex;
    notifyLibraryUpdated: () => void;
} {
    const statePath = options.statePath ?? WEB_STATE_FILE;
    const staticDir = options.staticDir ?? STATIC_DIR;
    const isLocalClient =
        options.isLocalClient ??
        ((req: http.IncomingMessage) => isLoopbackAddress(req.socket.remoteAddress));

    let effectiveDir = options.outputDir;
    if (options.useSavedLibraryDir) {
        const savedDir = loadWebState(statePath).library_dir;
        if (savedDir && fsSync.existsSync(savedDir) && fsSync.statSync(savedDir).isDirectory()) {
            effectiveDir = savedDir;
        }
    }

    const library = new LibraryIndex(effectiveDir);
    let stateQueue: Promise<unknown> = Promise.resolve();
    const sseClients = new Set<http.ServerResponse>();
    const notifyLibraryUpdated = () => {
        const payload = `event: library-updated\ndata: ${JSON.stringify({ count: library.entries.size })}\n\n`;
        for (const client of sseClients) {
            client.write(payload);
        }
    };

    const enqueueState = <T>(fn: () => Promise<T>): Promise<T> => {
        const next = stateQueue.then(fn, fn);
        stateQueue = next.catch(() => {});
        return next;
    };

    const sessionToken = options.pin
        ? crypto.createHmac('sha256', crypto.randomBytes(32)).update(options.pin).digest('hex')
        : '';

    const coverCache = new ByteLruCache<{
        mtimeMs: number;
        size: number;
        bytes: Buffer | null;
        mime: string;
    }>(64, 32 * 1024 * 1024);
    const cbzArchiveCache = new ByteLruCache<{
        mtimeMs: number;
        size: number;
        bytes: Uint8Array;
    }>(4, 128 * 1024 * 1024);
    const cbzInflight = new Map<string, Promise<Uint8Array>>();
    const cbzPageCache = new ByteLruCache<{
        mtimeMs: number;
        size: number;
        bytes: Buffer;
    }>(64, 64 * 1024 * 1024);

    const readCbzArchiveCached = async (
        resolvedCbz: string,
        stat: fsSync.Stats,
    ): Promise<Uint8Array> => {
        const cached = cbzArchiveCache.get(resolvedCbz);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            return cached.bytes;
        }
        const inflightKey = `${resolvedCbz}\0${stat.mtimeMs}\0${stat.size}`;
        const existingPromise = cbzInflight.get(inflightKey);
        if (existingPromise) {
            return existingPromise;
        }
        const loadPromise = fs
            .readFile(resolvedCbz)
            .then((buf) => {
                const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                cbzArchiveCache.set(
                    resolvedCbz,
                    { mtimeMs: stat.mtimeMs, size: stat.size, bytes },
                    bytes.byteLength,
                );
                return bytes;
            })
            .finally(() => {
                cbzInflight.delete(inflightKey);
            });
        cbzInflight.set(inflightKey, loadPromise);
        return loadPromise;
    };

    const server = http.createServer(async (req, res) => {
        try {
            const method = req.method ?? 'GET';
            const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
            const pathname = parsedUrl.pathname;

            if (method === 'POST' && pathname === '/api/auth') {
                if (!options.pin) {
                    sendJson(res, 200, { ok: true });
                    return;
                }
                let payload: Record<string, unknown> | null;
                try {
                    payload = await readJsonBody(req);
                } catch {
                    sendJson(res, 400, { error: 'Invalid JSON body' });
                    return;
                }
                const candidate = typeof payload?.pin === 'string' ? payload.pin : '';
                if (!timingSafeMatch(candidate, options.pin)) {
                    sendJson(res, 401, { error: 'Invalid PIN' });
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Set-Cookie': `nh_dl_session=${sessionToken}; HttpOnly; SameSite=Lax; Path=/`,
                });
                res.end(JSON.stringify({ ok: true }));
                return;
            }

            const isPublicAsset =
                method === 'GET' && (pathname === '/' || pathname.startsWith('/static/'));

            if (options.pin && !isPublicAsset && !isAuthorized(req, options.pin, sessionToken)) {
                sendJson(res, 401, { error: 'Authentication required' });
                return;
            }

            if (method === 'GET' && pathname === '/api/events') {
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache',
                    Connection: 'keep-alive',
                });
                res.write(': connected\n\n');
                sseClients.add(res);
                req.on('close', () => {
                    sseClients.delete(res);
                });
                return;
            }

            if (method === 'GET' && pathname === '/') {
                const indexPath = path.join(staticDir, 'index.html');
                if (!fsSync.existsSync(indexPath)) {
                    sendText(res, 404, 'Frontend assets missing.');
                    return;
                }
                serveFile(req, res, indexPath, 'no-cache');
                return;
            }

            if (method === 'GET' && pathname.startsWith('/static/')) {
                const rawName = pathname.slice('/static/'.length);
                let filename: string;
                try {
                    filename = decodeURIComponent(rawName);
                } catch {
                    sendText(res, 403, 'Forbidden');
                    return;
                }
                if (!isSafeSingleSegment(filename)) {
                    sendText(res, 403, 'Forbidden');
                    return;
                }
                const staticRoot = path.resolve(staticDir);
                const target = path.resolve(staticRoot, filename);
                if (!isWithinRoot(staticRoot, target) || !fsSync.existsSync(target)) {
                    sendText(res, 404, 'Not found');
                    return;
                }
                serveFile(req, res, target, 'no-cache');
                return;
            }

            if (method === 'GET' && pathname === '/api/galleries') {
                const state = await enqueueState(async () => loadWebState(statePath));
                const resolvedDir = fsSync.existsSync(library.outputDir)
                    ? path.resolve(library.outputDir)
                    : library.outputDir;
                sendJson(res, 200, {
                    galleries: library.listSummaries(),
                    state,
                    output_dir: resolvedDir,
                });
                return;
            }

            if (method === 'GET' && pathname.startsWith('/api/galleries/')) {
                const key = decodeURIComponent(pathname.slice('/api/galleries/'.length));
                const entry = library.get(key);
                if (!entry) {
                    sendJson(res, 404, { error: 'Gallery not found' });
                    return;
                }
                sendJson(res, 200, entry.toDetail());
                return;
            }

            if (method === 'POST' && pathname === '/api/rescan') {
                if (!isLocalClient(req)) {
                    sendJson(res, 403, {
                        error: 'Library rescans are restricted to local clients.',
                    });
                    return;
                }
                const count = library.rescan();
                notifyLibraryUpdated();
                const resolvedDir = fsSync.existsSync(library.outputDir)
                    ? path.resolve(library.outputDir)
                    : library.outputDir;
                sendJson(res, 200, {
                    count,
                    output_dir: resolvedDir,
                    galleries: library.listSummaries(),
                });
                return;
            }

            if (method === 'POST' && pathname === '/api/library-dir') {
                if (!isLocalClient(req)) {
                    sendJson(res, 403, {
                        error: 'Library folder changes are restricted to local clients.',
                    });
                    return;
                }
                let payload: Record<string, unknown> | null;
                try {
                    payload = await readJsonBody(req);
                } catch {
                    sendJson(res, 400, { error: 'Invalid JSON body' });
                    return;
                }
                if (!payload || typeof payload.path !== 'string') {
                    sendJson(res, 400, { error: "Missing 'path' string" });
                    return;
                }
                const rawPath = payload.path.trim().replace(/^['"]|['"]$/g, '');
                if (!rawPath) {
                    sendJson(res, 400, { error: 'Folder path cannot be empty' });
                    return;
                }
                const expanded =
                    rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')
                        ? path.join(os.homedir(), rawPath.slice(1))
                        : rawPath;
                const target = path.resolve(expanded);
                try {
                    const stat = await fs.stat(target);
                    if (!stat.isDirectory()) {
                        sendJson(res, 400, { error: `Directory not found: ${target}` });
                        return;
                    }
                } catch {
                    sendJson(res, 400, { error: `Directory not found: ${target}` });
                    return;
                }

                library.outputDir = target;
                const count = library.rescan();
                notifyLibraryUpdated();
                const state = await enqueueState(() =>
                    updateWebState({ library_dir: target }, statePath),
                );
                sendJson(res, 200, {
                    count,
                    output_dir: target,
                    galleries: library.listSummaries(),
                    state,
                });
                return;
            }

            if (method === 'GET' && pathname === '/api/state') {
                const state = await enqueueState(async () => loadWebState(statePath));
                sendJson(res, 200, state);
                return;
            }

            if (method === 'PATCH' && pathname === '/api/state') {
                let payload: Record<string, unknown> | null;
                try {
                    payload = await readJsonBody(req);
                } catch {
                    sendJson(res, 400, { error: 'Invalid JSON body' });
                    return;
                }
                if (!payload) {
                    sendJson(res, 400, { error: 'JSON object expected' });
                    return;
                }
                const validPayload = payload;
                const state = await enqueueState(() => updateWebState(validPayload, statePath));
                sendJson(res, 200, state);
                return;
            }

            if (method === 'GET' && pathname.startsWith('/media/')) {
                const rest = pathname.slice('/media/'.length);
                const slashIdx = rest.indexOf('/');
                if (slashIdx <= 0) {
                    sendText(res, 403, 'Forbidden');
                    return;
                }
                let key: string;
                let filename: string;
                try {
                    key = decodeURIComponent(rest.slice(0, slashIdx));
                    filename = decodeURIComponent(rest.slice(slashIdx + 1));
                } catch {
                    sendText(res, 403, 'Forbidden');
                    return;
                }

                if (!isSafeSingleSegment(filename)) {
                    sendText(res, 403, 'Forbidden');
                    return;
                }

                const entry = library.get(key);
                if (!entry) {
                    sendText(res, 404, 'Gallery not found');
                    return;
                }

                const target = entry.allowedFiles.get(filename);
                if (target) {
                    const resolved = path.resolve(target);
                    if (!isWithinRoot(entry.rootDir, resolved)) {
                        sendText(res, 403, 'Forbidden');
                        return;
                    }
                    serveFile(req, res, resolved, 'public, max-age=86400');
                    return;
                }

                if (entry.pdfName && filename.endsWith('.cover.img')) {
                    const pdfTarget = entry.allowedFiles.get(entry.pdfName);
                    if (!pdfTarget) {
                        sendText(res, 404, 'File not found');
                        return;
                    }
                    const resolvedPdf = path.resolve(pdfTarget);
                    if (!isWithinRoot(entry.rootDir, resolvedPdf)) {
                        sendText(res, 403, 'Forbidden');
                        return;
                    }
                    let pdfStat: fsSync.Stats;
                    try {
                        pdfStat = await fs.stat(resolvedPdf);
                    } catch {
                        sendText(res, 404, 'File not found');
                        return;
                    }
                    const cachedCover = coverCache.get(resolvedPdf);
                    if (
                        cachedCover &&
                        cachedCover.mtimeMs === pdfStat.mtimeMs &&
                        cachedCover.size === pdfStat.size
                    ) {
                        if (!cachedCover.bytes) {
                            sendText(res, 404, 'File not found');
                            return;
                        }
                        res.writeHead(200, {
                            'Content-Type': cachedCover.mime,
                            'Content-Length': cachedCover.bytes.byteLength,
                            'Cache-Control': 'public, max-age=86400',
                        });
                        res.end(cachedCover.bytes);
                        return;
                    }
                    const extracted = await extractFirstPdfImage(resolvedPdf);
                    if (extracted) {
                        const buf = Buffer.from(extracted.bytes);
                        coverCache.set(
                            resolvedPdf,
                            {
                                mtimeMs: pdfStat.mtimeMs,
                                size: pdfStat.size,
                                bytes: buf,
                                mime: extracted.mime,
                            },
                            buf.byteLength,
                        );
                        res.writeHead(200, {
                            'Content-Type': extracted.mime,
                            'Content-Length': buf.byteLength,
                            'Cache-Control': 'public, max-age=86400',
                        });
                        res.end(buf);
                        return;
                    }
                    coverCache.set(
                        resolvedPdf,
                        { mtimeMs: pdfStat.mtimeMs, size: pdfStat.size, bytes: null, mime: '' },
                        0,
                    );
                    sendText(res, 404, 'File not found');
                    return;
                }

                const zipEntryName = entry.cbzEntries.get(filename);
                if (entry.cbzPath && zipEntryName) {
                    const resolvedCbz = path.resolve(entry.cbzPath);
                    if (!isWithinRoot(entry.rootDir, resolvedCbz)) {
                        sendText(res, 403, 'Forbidden');
                        return;
                    }
                    let cbzStat: fsSync.Stats;
                    try {
                        cbzStat = await fs.stat(resolvedCbz);
                    } catch {
                        sendText(res, 404, 'File not found');
                        return;
                    }
                    const pageCacheKey = `${resolvedCbz}\0${zipEntryName}`;
                    const cachedPage = cbzPageCache.get(pageCacheKey);
                    if (
                        cachedPage &&
                        cachedPage.mtimeMs === cbzStat.mtimeMs &&
                        cachedPage.size === cbzStat.size
                    ) {
                        res.writeHead(200, {
                            'Content-Type': getMimeType(filename),
                            'Content-Length': cachedPage.bytes.byteLength,
                            'Cache-Control': 'public, max-age=86400',
                        });
                        res.end(cachedPage.bytes);
                        return;
                    }
                    const archiveBytes = await readCbzArchiveCached(resolvedCbz, cbzStat);
                    const extracted = unzipSync(archiveBytes, {
                        filter: (f) => f.name === zipEntryName,
                    });
                    const pageBytes = extracted[zipEntryName];
                    if (!pageBytes) {
                        sendText(res, 404, 'File not found');
                        return;
                    }
                    const pageBuf = Buffer.from(pageBytes);
                    cbzPageCache.set(
                        pageCacheKey,
                        { mtimeMs: cbzStat.mtimeMs, size: cbzStat.size, bytes: pageBuf },
                        pageBuf.byteLength,
                    );
                    res.writeHead(200, {
                        'Content-Type': getMimeType(filename),
                        'Content-Length': pageBuf.byteLength,
                        'Cache-Control': 'public, max-age=86400',
                    });
                    res.end(pageBuf);
                    return;
                }

                sendText(res, 404, 'File not found');
                return;
            }

            sendText(res, 404, 'Not found');
        } catch (err) {
            sendJson(res, 500, { error: (err as Error).message });
        }
    });

    const origClose = server.close.bind(server);
    server.close = ((cb?: (err?: Error) => void) => {
        for (const client of sseClients) {
            client.end();
        }
        sseClients.clear();
        return origClose(cb);
    }) as typeof server.close;

    return { server, library, notifyLibraryUpdated };
}

export function getLanAddresses(): string[] {
    const ips: string[] = [];
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
        if (!entries) continue;
        for (const info of entries) {
            if (info.family === 'IPv4' && !info.internal) {
                ips.push(info.address);
            }
        }
    }
    return ips;
}

export interface RunningWebServer {
    server: http.Server;
    library: LibraryIndex;
    notifyLibraryUpdated: () => void;
    close: () => Promise<void>;
}

export async function startWebServer(params: {
    outputDir: string;
    port?: number;
    host?: string;
    expose?: boolean;
    pin?: string;
    statePath?: string;
    useSavedLibraryDir?: boolean;
    logger?: WebServerLogger;
}): Promise<RunningWebServer> {
    const {
        outputDir,
        port = DEFAULT_WEB_PORT,
        expose = false,
        pin,
        statePath = WEB_STATE_FILE,
        useSavedLibraryDir = false,
        logger = defaultWebLogger,
    } = params;

    const host = params.host || (expose ? '0.0.0.0' : '127.0.0.1');
    const { server, library, notifyLibraryUpdated } = createWebServer({
        outputDir,
        statePath,
        useSavedLibraryDir,
        pin,
    });

    await new Promise<void>((resolve, reject) => {
        const onErr = (err: NodeJS.ErrnoException) => {
            reject(
                new Error(
                    `Could not bind http://${host}:${port} (${err.message}). Try passing --port <other_port>.`,
                ),
            );
        };
        server.once('error', onErr);
        server.listen(port, host, () => {
            server.removeListener('error', onErr);
            resolve();
        });
    });

    const resolvedDir = fsSync.existsSync(library.outputDir)
        ? path.resolve(library.outputDir)
        : library.outputDir;
    logger.info(`Indexed ${library.entries.size} galleries from ${resolvedDir}`);

    const isLocalOnly = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (!isLocalOnly) {
        logger.warn(
            `Web reader is exposed on ${host}:${port}. Anyone on your network can view your library and sync reader state (folder management stays local-only).`,
        );
        logger.success(`Local URL: http://127.0.0.1:${port}`);
        for (const ip of getLanAddresses()) {
            logger.success(`LAN URL:   http://${ip}:${port}`);
        }
    } else {
        logger.success(`Web reader running at http://${host}:${port} (Press Ctrl+C to stop)`);
    }
    if (pin) {
        logger.info('PIN protection enabled.');
    }

    return {
        server,
        library,
        notifyLibraryUpdated,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

export async function serveWebUi(params: {
    outputDir: string;
    port?: number;
    host?: string;
    expose?: boolean;
    pin?: string;
    statePath?: string;
    useSavedLibraryDir?: boolean;
    logger?: WebServerLogger;
}): Promise<void> {
    const running = await startWebServer(params);

    await new Promise<void>((resolve) => {
        const shutdown = () => {
            void running.close().then(resolve);
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
    });
}
