import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isAbortError, type NHentaiClient, NotFoundError, sleepWithSignal } from './api.js';
import { buildCbzFromImages } from './cbz.js';
import { httpsDownloadToFile } from './dns.js';
import { buildPdfFromImages } from './pdf.js';
import {
    createGalleryDir,
    getCbzPath,
    getFolderName,
    getPageImages,
    getPdfPath,
    IMAGE_EXTS,
    removePageImages,
    saveInfoJson,
} from './storage.js';
import type {
    FolderNamingScheme,
    GalleryInfoJson,
    GalleryProgressEvent,
    GalleryProgressReporter,
    NormalizedGallery,
    NormalizedImage,
    OutputFormat,
    PdfEngineChoice,
} from './types.js';

export const MEDIA_TYPE_EXT: Record<string, string> = {
    j: '.jpg',
    p: '.png',
    g: '.gif',
    w: '.webp',
};

export const IMAGE_MIRRORS = [
    'i.nhentai.net',
    'i2.nhentai.net',
    'i3.nhentai.net',
    'i5.nhentai.net',
    'i7.nhentai.net',
];

export const THUMB_MIRRORS = ['t.nhentai.net', 't2.nhentai.net', 't3.nhentai.net'];
export const ALT_IMAGE_EXTS = ['.jpg', '.png', '.webp', '.gif'];

export class ConcurrencyLimiter {
    private active = 0;
    private readonly queue: Array<() => void> = [];

    constructor(private readonly maxConcurrency: number) {}

    async run<T>(fn: () => Promise<T>): Promise<T> {
        if (this.active >= this.maxConcurrency) {
            await new Promise<void>((resolve) => this.queue.push(resolve));
        }
        this.active += 1;
        try {
            return await fn();
        } finally {
            this.active -= 1;
            const next = this.queue.shift();
            if (next) next();
        }
    }
}

export function extractMetadata(
    gallery: NormalizedGallery,
    coverFilename = 'cover.jpg',
): GalleryInfoJson {
    const buckets = {
        artist: [] as string[],
        tag: [] as string[],
        parody: [] as string[],
        character: [] as string[],
        group: [] as string[],
        language: [] as string[],
        category: [] as string[],
    };

    for (const tag of gallery.tags) {
        if (tag.type in buckets && tag.name) {
            buckets[tag.type as keyof typeof buckets].push(tag.name);
        }
    }

    return {
        id: gallery.id,
        media_id: gallery.mediaId,
        title: {
            english: gallery.title.english,
            japanese: gallery.title.japanese,
            pretty: gallery.title.pretty || gallery.title.english || String(gallery.id),
        },
        artists: buckets.artist,
        parodies: buckets.parody,
        characters: buckets.character,
        groups: buckets.group,
        languages: buckets.language,
        categories: buckets.category,
        tags: buckets.tag,
        pages: gallery.pages.length || gallery.numPages,
        cover: coverFilename,
        downloaded_at: new Date().toISOString(),
    };
}

export function replaceHost(url: string, newHost: string): string {
    const parsed = new URL(url);
    parsed.host = newHost;
    return parsed.toString();
}

export function getPageExtension(page: NormalizedImage | null | undefined): string {
    if (!page) return '.jpg';
    if (page.t && MEDIA_TYPE_EXT[page.t]) {
        return MEDIA_TYPE_EXT[page.t];
    }
    if (page.path?.includes('.')) {
        const ext = path.extname(page.path).toLowerCase();
        if (ext) return ext;
    }
    return '.jpg';
}

export type DownloadFileFn = (
    url: string,
    destPath: string,
    options?: { headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ status: 'ok' | 'not_found' | 'retry' | 'aborted'; bytes: number }>;

function tryGetNonEmptyFile(filePath: string): { exists: boolean; bytes: number } {
    try {
        const stat = fsSync.statSync(filePath);
        if (stat.isFile() && stat.size > 0) {
            return { exists: true, bytes: stat.size };
        }
    } catch {
        // File does not exist
    }
    return { exists: false, bytes: 0 };
}

function findExistingAlternate(destPath: string): { exists: boolean; bytes: number } {
    const exact = tryGetNonEmptyFile(destPath);
    if (exact.exists) {
        return exact;
    }

    const origExt = path.extname(destPath).toLowerCase();
    if (!origExt) {
        return { exists: false, bytes: 0 };
    }

    const destBase = destPath.slice(0, destPath.length - origExt.length);
    for (const ext of IMAGE_EXTS) {
        if (ext === origExt) continue;
        const candidate = tryGetNonEmptyFile(`${destBase}${ext}`);
        if (candidate.exists) {
            return candidate;
        }
    }

    return { exists: false, bytes: 0 };
}

function replacePathnameExtension(url: string, ext: string): string {
    const parsed = new URL(url);
    const extIdx = parsed.pathname.lastIndexOf('.');
    if (extIdx <= parsed.pathname.lastIndexOf('/')) {
        parsed.pathname = `${parsed.pathname}${ext}`;
    } else {
        parsed.pathname = `${parsed.pathname.slice(0, extIdx)}${ext}`;
    }
    return parsed.toString();
}

export async function downloadFile(params: {
    url: string;
    destPath: string;
    limiter: ConcurrencyLimiter;
    mirrors?: string[];
    tryAltExts?: boolean;
    downloader?: DownloadFileFn;
    backoffBaseMs?: number;
    signal?: AbortSignal;
}): Promise<{ ok: boolean; bytes: number }> {
    const {
        url,
        destPath,
        limiter,
        mirrors,
        tryAltExts = false,
        downloader = httpsDownloadToFile,
        backoffBaseMs = 500,
        signal,
    } = params;

    if (signal?.aborted) {
        return { ok: false, bytes: 0 };
    }

    const existing = findExistingAlternate(destPath);
    if (existing.exists) {
        return { ok: true, bytes: existing.bytes };
    }

    const headers = { 'User-Agent': 'Mozilla/5.0' };
    const candidateUrls = mirrors ? mirrors.map((host) => replaceHost(url, host)) : [url];
    const origExt = path.extname(destPath).toLowerCase();

    for (let idx = 0; idx < candidateUrls.length; idx += 1) {
        if (signal?.aborted) {
            return { ok: false, bytes: 0 };
        }

        const existingDuringLoop = findExistingAlternate(destPath);
        if (existingDuringLoop.exists) {
            return { ok: true, bytes: existingDuringLoop.bytes };
        }

        const targetUrl = candidateUrls[idx];
        const mirrorResult = await limiter.run(
            async (): Promise<{ ok: boolean; bytes: number } | null> => {
                if (signal?.aborted) {
                    return { ok: false, bytes: 0 };
                }

                const attemptDownload = async (
                    attemptUrl: string,
                    attemptDest: string,
                ): Promise<{
                    status: 'ok' | 'not_found' | 'retry' | 'aborted';
                    bytes: number;
                }> => {
                    const existingAttempt = tryGetNonEmptyFile(attemptDest);
                    if (existingAttempt.exists) {
                        return { status: 'ok', bytes: existingAttempt.bytes };
                    }
                    return downloader(attemptUrl, attemptDest, {
                        headers,
                        timeoutMs: 20000,
                        signal,
                    });
                };

                const res = await attemptDownload(targetUrl, destPath);
                if (res.status === 'aborted' || signal?.aborted) {
                    return { ok: false, bytes: 0 };
                }
                if (res.status === 'ok') {
                    return { ok: true, bytes: res.bytes };
                }

                if (res.status === 'not_found' && tryAltExts) {
                    const destBase = destPath.slice(0, destPath.length - origExt.length);

                    for (const altExt of ALT_IMAGE_EXTS) {
                        if (altExt === origExt) continue;
                        if (signal?.aborted) {
                            return { ok: false, bytes: 0 };
                        }

                        const altUrl = replacePathnameExtension(targetUrl, altExt);
                        const altDest = `${destBase}${altExt}`;
                        const altRes = await attemptDownload(altUrl, altDest);
                        if (altRes.status === 'aborted') {
                            return { ok: false, bytes: 0 };
                        }
                        if (altRes.status === 'ok') {
                            return { ok: true, bytes: altRes.bytes };
                        }
                        if (altRes.status === 'retry') {
                            break;
                        }
                    }
                }

                return null;
            },
        );

        if (mirrorResult !== null) {
            return mirrorResult;
        }

        if (idx < candidateUrls.length - 1 && backoffBaseMs > 0) {
            try {
                await sleepWithSignal(backoffBaseMs * (idx + 1), undefined, signal);
            } catch (err) {
                if (isAbortError(err) || signal?.aborted) {
                    return { ok: false, bytes: 0 };
                }
                throw err;
            }
        }
    }

    return { ok: false, bytes: 0 };
}

function truncateTitle(title: string, maxLen = 80): string {
    const clean = title.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

async function downloadGalleryPages(params: {
    gallery: NormalizedGallery;
    galleryId: number;
    mediaId: string;
    targetDir: string;
    concurrency: number;
    coverDest?: string;
    coverExt: string;
    title: string;
    progress?: GalleryProgressReporter;
    formatLabel?: (galleryId: number, shortTitle: string) => string;
    onProgress?: (event: GalleryProgressEvent) => void;
    downloader?: DownloadFileFn;
    signal?: AbortSignal;
}): Promise<{ ok: boolean; successPages: number }> {
    const {
        gallery,
        galleryId,
        mediaId,
        targetDir,
        concurrency,
        coverDest,
        coverExt,
        title,
        progress,
        formatLabel,
        onProgress,
        downloader,
        signal,
    } = params;

    const totalPages = gallery.pages.length;
    const limiter = new ConcurrencyLimiter(concurrency);
    const padWidth = Math.max(3, String(totalPages).length);

    let coverPromise: Promise<{ ok: boolean; bytes: number }> | null = null;
    if (coverDest) {
        const coverPath = gallery.cover?.path;
        const coverUrl = coverPath
            ? `https://t.nhentai.net/${coverPath.replace(/^\/+/, '')}`
            : `https://t.nhentai.net/galleries/${mediaId}/cover${coverExt}`;
        coverPromise = downloadFile({
            url: coverUrl,
            destPath: coverDest,
            limiter,
            mirrors: THUMB_MIRRORS,
            downloader,
            signal,
        });
    }

    const shortTitle = title ? truncateTitle(title) : '';
    const defaultLabel = shortTitle ? `[${galleryId}] ${shortTitle}` : `[${galleryId}]`;
    const desc = formatLabel ? formatLabel(galleryId, shortTitle) : defaultLabel;

    let doneCount = 0;
    let totalBytes = 0;
    const startedAt = Date.now();

    progress?.setGalleryProgress(desc, 0, totalPages, '0.0 MB/s');
    onProgress?.({
        galleryId,
        title: shortTitle,
        label: desc,
        done: 0,
        total: totalPages,
        bytes: 0,
        speedBytesPerSec: 0,
        speedLabel: '0.0 MB/s',
    });

    const pagePromises = gallery.pages.map(async (page, idx) => {
        const pageNum = idx + 1;
        const ext = getPageExtension(page);
        const pageUrl = page.path
            ? `https://i.nhentai.net/${page.path.replace(/^\/+/, '')}`
            : `https://i.nhentai.net/galleries/${mediaId}/${pageNum}${ext}`;
        const filename = `${String(pageNum).padStart(padWidth, '0')}${ext}`;
        const destPath = path.join(targetDir, filename);

        const res = await downloadFile({
            url: pageUrl,
            destPath,
            limiter,
            mirrors: IMAGE_MIRRORS,
            tryAltExts: true,
            downloader,
            signal,
        });

        doneCount += 1;
        if (res.ok) totalBytes += res.bytes;
        const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
        const speedBytesPerSec = totalBytes / elapsedSec;
        const mbRate = speedBytesPerSec / (1024 * 1024);
        const speedLabel = `${mbRate.toFixed(1)} MB/s`;
        progress?.setGalleryProgress(desc, doneCount, totalPages, speedLabel);
        onProgress?.({
            galleryId,
            title: shortTitle,
            label: desc,
            done: doneCount,
            total: totalPages,
            bytes: totalBytes,
            speedBytesPerSec,
            speedLabel,
        });
        return res.ok;
    });

    try {
        const pageResults = await Promise.all(pagePromises);
        if (coverPromise) {
            await coverPromise;
        }
        const successPages = pageResults.filter(Boolean).length;
        return { ok: successPages === totalPages, successPages };
    } finally {
        progress?.clearGalleryProgress();
    }
}

function isNonEmptyFile(filePath: string): boolean {
    try {
        const stat = fsSync.statSync(filePath);
        return stat.isFile() && stat.size > 0;
    } catch {
        return false;
    }
}

export interface DownloadGalleryOptions {
    galleryId: number;
    outputDir: string;
    namingScheme?: FolderNamingScheme;
    concurrency?: number;
    saveInfo?: boolean;
    outputFormats?: OutputFormat[];
    flat?: boolean;
    pdfEngine?: PdfEngineChoice;
    client: NHentaiClient;
    progress?: GalleryProgressReporter;
    formatLabel?: (galleryId: number, shortTitle: string) => string;
    onProgress?: (event: GalleryProgressEvent) => void;
    downloader?: DownloadFileFn;
    signal?: AbortSignal;
}

export async function downloadGallery(
    options: DownloadGalleryOptions,
): Promise<{ ok: boolean; message: string }> {
    const {
        galleryId,
        outputDir,
        namingScheme = 'both',
        concurrency = 5,
        saveInfo = true,
        outputFormats = ['image'],
        flat = false,
        pdfEngine = 'auto',
        client,
        progress,
        formatLabel,
        onProgress,
        downloader,
        signal,
    } = options;

    const wantsImage = outputFormats.includes('image');
    const wantsPdf = outputFormats.includes('pdf');
    const wantsCbz = outputFormats.includes('cbz');

    if (signal?.aborted) {
        return { ok: false, message: 'Aborted by user' };
    }

    let gallery: NormalizedGallery;
    try {
        gallery = await client.getGallery(galleryId, { signal });
    } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
            return { ok: false, message: 'Aborted by user' };
        }
        if (err instanceof NotFoundError) {
            return { ok: false, message: `Gallery ${galleryId} not found (404)` };
        }
        return { ok: false, message: `Failed to fetch metadata: ${(err as Error).message}` };
    }

    const coverExt = getPageExtension(gallery.cover);
    const coverFilename = `cover${coverExt}`;
    const meta = extractMetadata(gallery, coverFilename);
    const title = meta.title.pretty || meta.title.english || String(galleryId);
    const folderName = getFolderName(galleryId, title, namingScheme);
    const totalPages = meta.pages;
    const mediaId = meta.media_id;

    try {
        if (flat && !wantsImage && (wantsPdf || wantsCbz)) {
            await fs.mkdir(outputDir, { recursive: true });
            const pdfPath = path.join(outputDir, `${folderName}.pdf`);
            const cbzPath = path.join(outputDir, `${folderName}.cbz`);
            const needPdf = wantsPdf && !isNonEmptyFile(pdfPath);
            const needCbz = wantsCbz && !isNonEmptyFile(cbzPath);

            if (!needPdf && !needCbz) {
                return { ok: true, message: `Already completed: ${folderName}` };
            }

            const tmpDir = await fs.mkdtemp(path.join(outputDir, `.tmp_${galleryId}_`));
            try {
                const { ok, successPages } = await downloadGalleryPages({
                    gallery,
                    galleryId,
                    mediaId,
                    targetDir: tmpDir,
                    concurrency,
                    coverExt,
                    title,
                    progress,
                    formatLabel,
                    onProgress,
                    downloader,
                    signal,
                });
                if (signal?.aborted) {
                    return { ok: false, message: 'Aborted by user' };
                }
                if (!ok) {
                    return {
                        ok: false,
                        message: `Incomplete: ${successPages}/${totalPages} pages downloaded`,
                    };
                }

                const pageImages = await getPageImages(tmpDir);
                const savedLabels: string[] = [];
                if (needPdf) {
                    await buildPdfFromImages(pageImages, pdfPath, { engine: pdfEngine });
                    savedLabels.push('PDF');
                }
                if (needCbz) {
                    await buildCbzFromImages(pageImages, cbzPath, saveInfo ? meta : undefined);
                    savedLabels.push('CBZ');
                }
                return {
                    ok: true,
                    message: `Saved ${savedLabels.join(' + ')} (${totalPages}p) -> ${folderName}`,
                };
            } finally {
                await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
            }
        }

        const galleryDir = await createGalleryDir(outputDir, folderName);
        const pdfPath = flat
            ? path.join(outputDir, `${folderName}.pdf`)
            : getPdfPath(galleryDir, folderName);
        const cbzPath = flat
            ? path.join(outputDir, `${folderName}.cbz`)
            : getCbzPath(galleryDir, folderName);
        const hasPdf = isNonEmptyFile(pdfPath);
        const hasCbz = isNonEmptyFile(cbzPath);
        const hasImages = (await getPageImages(galleryDir)).length >= totalPages;

        if ((!wantsImage || hasImages) && (!wantsPdf || hasPdf) && (!wantsCbz || hasCbz)) {
            return { ok: true, message: `Already completed: ${folderName}` };
        }

        const coverDest = path.join(galleryDir, coverFilename);
        if (!hasImages || !fsSync.existsSync(coverDest)) {
            const { ok, successPages } = await downloadGalleryPages({
                gallery,
                galleryId,
                mediaId,
                targetDir: galleryDir,
                concurrency,
                coverDest,
                coverExt,
                title,
                progress,
                formatLabel,
                onProgress,
                downloader,
                signal,
            });
            if (signal?.aborted) {
                return { ok: false, message: 'Aborted by user' };
            }
            if (!ok) {
                return {
                    ok: false,
                    message: `Incomplete: ${successPages}/${totalPages} pages downloaded`,
                };
            }
        }

        if (saveInfo) {
            await saveInfoJson(galleryDir, meta);
        }

        const pageImages = wantsPdf || wantsCbz ? await getPageImages(galleryDir) : [];

        if (wantsPdf && !hasPdf) {
            await buildPdfFromImages(pageImages, pdfPath, { engine: pdfEngine });
        }

        if (wantsCbz && !hasCbz) {
            await buildCbzFromImages(pageImages, cbzPath, saveInfo ? meta : undefined);
        }

        if (!wantsImage) {
            await removePageImages(galleryDir);
        }

        const parts: string[] = [];
        if (wantsImage) parts.push(`${totalPages} pages`);
        if (wantsPdf) parts.push('PDF');
        if (wantsCbz) parts.push('CBZ');
        return { ok: true, message: `Saved ${parts.join(' + ')} -> ${folderName}` };
    } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
            return { ok: false, message: 'Aborted by user' };
        }
        return { ok: false, message: `Filesystem/export error: ${(err as Error).message}` };
    }
}
