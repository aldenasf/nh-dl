import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FolderNamingScheme, GalleryInfoJson, OutputFormat } from './types.js';

export const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const WINDOWS_FORBIDDEN = /[\\/:*?"<>|]/g;

function stripControlChars(input: string): string {
    let out = '';
    for (const ch of input) {
        out += ch.charCodeAt(0) < 32 ? '_' : ch;
    }
    return out;
}

export function sanitizeFilename(name: string, maxLength = 150): string {
    let cleaned = stripControlChars(name)
        .replace(WINDOWS_FORBIDDEN, '_')
        .replace(/\s+/g, ' ')
        .replace(/^[. ]+|[. ]+$/g, '');
    if (!cleaned) {
        cleaned = 'untitled';
    }
    if (cleaned.length > maxLength) {
        cleaned = cleaned.slice(0, maxLength).replace(/[. ]+$/g, '');
    }
    return cleaned || 'untitled';
}

export function getFolderName(
    galleryId: number,
    title: string,
    scheme: FolderNamingScheme = 'both',
): string {
    const cleanTitle = sanitizeFilename(title);
    if (scheme === 'code') {
        return String(galleryId);
    }
    if (scheme === 'title') {
        return cleanTitle;
    }
    return `[${galleryId}] ${cleanTitle}`;
}

export async function createGalleryDir(outputBase: string, folderName: string): Promise<string> {
    const targetDir = path.join(outputBase, folderName);
    await fs.mkdir(targetDir, { recursive: true });
    return targetDir;
}

export async function saveInfoJson(galleryDir: string, data: GalleryInfoJson): Promise<void> {
    const targetPath = path.join(galleryDir, 'info.json');
    const tmpPath = path.join(galleryDir, 'info.json.tmp');
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tmpPath, targetPath);
}

export function compareFilenames(a: string, b: string): number {
    return path.basename(a).localeCompare(path.basename(b), undefined, {
        numeric: true,
        sensitivity: 'base',
    });
}

export function getPageImagesSync(galleryDir: string): string[] {
    if (!fsSync.existsSync(galleryDir)) {
        return [];
    }
    const entries = fsSync.readdirSync(galleryDir, { withFileTypes: true });
    return entries
        .filter((entry) => {
            if (!entry.isFile()) return false;
            const ext = path.extname(entry.name).toLowerCase();
            const stem = path.basename(entry.name, ext).toLowerCase();
            return IMAGE_EXTS.has(ext) && stem !== 'cover';
        })
        .map((entry) => path.join(galleryDir, entry.name))
        .sort(compareFilenames);
}

export async function getPageImages(galleryDir: string): Promise<string[]> {
    try {
        const entries = await fs.readdir(galleryDir, { withFileTypes: true });
        return entries
            .filter((entry) => {
                if (!entry.isFile()) return false;
                const ext = path.extname(entry.name).toLowerCase();
                const stem = path.basename(entry.name, ext).toLowerCase();
                return IMAGE_EXTS.has(ext) && stem !== 'cover';
            })
            .map((entry) => path.join(galleryDir, entry.name))
            .sort(compareFilenames);
    } catch {
        return [];
    }
}

export function getPdfPath(galleryDir: string, folderName?: string): string {
    const name = folderName || path.basename(galleryDir);
    return path.join(galleryDir, `${name}.pdf`);
}

export function getCbzPath(galleryDir: string, folderName?: string): string {
    const name = folderName || path.basename(galleryDir);
    return path.join(galleryDir, `${name}.cbz`);
}

export async function removePageImages(galleryDir: string): Promise<void> {
    const pages = await getPageImages(galleryDir);
    await Promise.all(pages.map((p) => fs.rm(p, { force: true })));
}

export function extractIdFromName(name: string): number | null {
    const match = name.trim().match(/^\[(\d+)\]|^(\d+)$/);
    if (!match) return null;
    const raw = match[1] || match[2];
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
}

function isNonEmptyFileSync(filePath: string): boolean {
    try {
        const stat = fsSync.statSync(filePath);
        return stat.isFile() && stat.size > 0;
    } catch {
        return false;
    }
}

export function scanCompletedIds(
    outputDir: string,
    outputFormats: OutputFormat[] = ['image'],
    flat = false,
): Set<number> {
    const completed = new Set<number>();
    if (!fsSync.existsSync(outputDir) || outputFormats.length === 0) {
        return completed;
    }

    let dirEntries: fsSync.Dirent[];
    try {
        dirEntries = fsSync.readdirSync(outputDir, { withFileTypes: true });
    } catch {
        return completed;
    }

    const wantsImage = outputFormats.includes('image');
    const wantsPdf = outputFormats.includes('pdf');
    const wantsCbz = outputFormats.includes('cbz');

    if (flat && !wantsImage) {
        const foundById = new Map<number, { pdf: boolean; cbz: boolean }>();
        for (const entry of dirEntries) {
            if (!entry.isFile()) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (ext !== '.pdf' && ext !== '.cbz') continue;
            const fullPath = path.join(outputDir, entry.name);
            if (!isNonEmptyFileSync(fullPath)) continue;

            const stem = path.basename(entry.name, path.extname(entry.name));
            const gid = extractIdFromName(stem);
            if (gid === null) continue;

            const rec = foundById.get(gid) ?? { pdf: false, cbz: false };
            if (ext === '.pdf') rec.pdf = true;
            if (ext === '.cbz') rec.cbz = true;
            foundById.set(gid, rec);
        }

        for (const [gid, rec] of foundById) {
            if ((!wantsPdf || rec.pdf) && (!wantsCbz || rec.cbz)) {
                completed.add(gid);
            }
        }
        return completed;
    }

    for (const entry of dirEntries) {
        if (!entry.isDirectory()) continue;
        const entryDir = path.join(outputDir, entry.name);
        let gid: number | null = null;
        let totalPages: number | null = null;
        const infoPath = path.join(entryDir, 'info.json');

        if (fsSync.existsSync(infoPath)) {
            try {
                const info = JSON.parse(fsSync.readFileSync(infoPath, 'utf8')) as Record<
                    string,
                    unknown
                >;
                if (typeof info.id === 'number' && Number.isInteger(info.id)) {
                    gid = info.id;
                }
                if (typeof info.pages === 'number' && Number.isInteger(info.pages)) {
                    totalPages = info.pages;
                }
            } catch {
                // Fall back to directory name when info.json is unreadable
            }
        }

        if (gid === null) {
            gid = extractIdFromName(entry.name);
        }
        if (gid === null) continue;

        const pdfPath = flat
            ? path.join(outputDir, `${entry.name}.pdf`)
            : getPdfPath(entryDir, entry.name);
        const hasPdf = isNonEmptyFileSync(pdfPath);

        const cbzPath = flat
            ? path.join(outputDir, `${entry.name}.cbz`)
            : getCbzPath(entryDir, entry.name);
        const hasCbz = isNonEmptyFileSync(cbzPath);

        let hasImages = false;
        if (wantsImage) {
            if (totalPages === null) continue;
            hasImages = getPageImagesSync(entryDir).length >= totalPages;
        }

        if ((!wantsImage || hasImages) && (!wantsPdf || hasPdf) && (!wantsCbz || hasCbz)) {
            completed.add(gid);
        }
    }

    return completed;
}

export async function isGalleryComplete(
    galleryDir: string,
    totalPages: number,
    outputFormats: OutputFormat[] = ['image'],
    folderName?: string,
): Promise<boolean> {
    if (!fsSync.existsSync(galleryDir) || outputFormats.length === 0) {
        return false;
    }
    const hasImages = (await getPageImages(galleryDir)).length >= totalPages;
    const hasPdf = isNonEmptyFileSync(getPdfPath(galleryDir, folderName));
    const hasCbz = isNonEmptyFileSync(getCbzPath(galleryDir, folderName));

    return (
        (!outputFormats.includes('image') || hasImages) &&
        (!outputFormats.includes('pdf') || hasPdf) &&
        (!outputFormats.includes('cbz') || hasCbz)
    );
}
