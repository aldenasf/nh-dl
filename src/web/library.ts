import fsSync from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import {
    compareFilenames,
    extractIdFromName,
    getCbzPath,
    getPageImagesSync,
    getPdfPath,
    IMAGE_EXTS,
} from '../storage.js';

const SAFE_KEY_RE = /[^A-Za-z0-9._-]+/g;
const PREFIX_ID_RE = /^\[\d+\]\s*/;

function strList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.map((v) => String(v).trim()).filter(Boolean);
}

function mtimeIso(filePath: string): string {
    try {
        return new Date(fsSync.statSync(filePath).mtimeMs).toISOString();
    } catch {
        return new Date().toISOString();
    }
}

function fallbackTitle(name: string): string {
    const stripped = name.replace(PREFIX_ID_RE, '').trim();
    return stripped || name;
}

function makeUniqueKey(baseId: number | null, fallbackName: string, usedKeys: Set<string>): string {
    const base =
        baseId !== null
            ? String(baseId)
            : fallbackName.replace(SAFE_KEY_RE, '-').replace(/^-+|-+$/g, '') || 'gallery';

    let candidate = base;
    let suffix = 2;
    while (usedKeys.has(candidate)) {
        candidate = `${base}-${suffix}`;
        suffix += 1;
    }
    usedKeys.add(candidate);
    return candidate;
}

function findCoverFile(
    galleryDir: string,
    info: Record<string, unknown>,
    pages: string[],
): string | null {
    if (typeof info.cover === 'string' && info.cover) {
        const hintPath = path.join(galleryDir, info.cover);
        const ext = path.extname(hintPath).toLowerCase();
        try {
            if (fsSync.statSync(hintPath).isFile() && IMAGE_EXTS.has(ext)) {
                return hintPath;
            }
        } catch {
            // Fall through to standard cover filenames
        }
    }

    for (const ext of ['.jpg', '.jpeg', '.png', '.webp', '.gif']) {
        const candidate = path.join(galleryDir, `cover${ext}`);
        try {
            if (fsSync.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch {
            // Continue checking
        }
    }

    return pages[0] ?? null;
}

function findPdfFile(galleryDir: string): string | null {
    const dirName = path.basename(galleryDir);
    const preferred = getPdfPath(galleryDir, dirName);
    try {
        const stat = fsSync.statSync(preferred);
        if (stat.isFile() && stat.size > 0) return preferred;
    } catch {
        // Scan for any non-empty PDF
    }

    try {
        const files = fsSync
            .readdirSync(galleryDir, { withFileTypes: true })
            .filter((d) => d.isFile() && path.extname(d.name).toLowerCase() === '.pdf')
            .map((d) => path.join(galleryDir, d.name))
            .sort(compareFilenames);

        for (const file of files) {
            if (fsSync.statSync(file).size > 0) return file;
        }
    } catch {
        // Ignore read error
    }
    return null;
}

function countPdfPagesSync(pdfFile: string): number {
    try {
        const raw = fsSync.readFileSync(pdfFile, 'latin1');
        const matches = raw.match(/\/Type\s*\/Page\b(?!s)/g);
        return matches ? matches.length : 0;
    } catch {
        return 0;
    }
}

function findFlatCoverFile(rootDir: string, stem: string): string | null {
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
        const candidate = path.join(rootDir, `${stem}${ext}`);
        try {
            if (fsSync.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch {
            // Continue checking
        }
    }
    return null;
}

function findCbzFile(galleryDir: string): string | null {
    const dirName = path.basename(galleryDir);
    const preferred = getCbzPath(galleryDir, dirName);
    try {
        const stat = fsSync.statSync(preferred);
        if (stat.isFile() && stat.size > 0) return preferred;
    } catch {
        // Scan for any non-empty CBZ
    }

    try {
        const files = fsSync
            .readdirSync(galleryDir, { withFileTypes: true })
            .filter((d) => d.isFile() && path.extname(d.name).toLowerCase() === '.cbz')
            .map((d) => path.join(galleryDir, d.name))
            .sort(compareFilenames);

        for (const file of files) {
            if (fsSync.statSync(file).size > 0) return file;
        }
    } catch {
        // Ignore read error
    }
    return null;
}

function unescapeXml(value: string): string {
    return value
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, '>')
        .replace(/&lt;/g, '<')
        .replace(/&amp;/g, '&');
}

function xmlTagValue(xml: string, tag: string): string {
    const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
    return match ? unescapeXml(match[1].trim()) : '';
}

function splitCsv(value: string): string[] {
    return value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

interface CbzMetaFallback {
    id: number | null;
    title: string;
    artists: string[];
    parodies: string[];
    tags: string[];
    languages: string[];
}

function parseComicInfoXml(xml: string): CbzMetaFallback {
    const web = xmlTagValue(xml, 'Web');
    const idMatch = web.match(/\/g\/(\d+)/);
    return {
        id: idMatch ? Number.parseInt(idMatch[1], 10) : null,
        title: xmlTagValue(xml, 'Title'),
        artists: splitCsv(xmlTagValue(xml, 'Writer')),
        parodies: splitCsv(xmlTagValue(xml, 'Series')),
        tags: splitCsv(xmlTagValue(xml, 'Tags')),
        languages: splitCsv(xmlTagValue(xml, 'LanguageISO')),
    };
}

function inspectCbz(
    cbzFile: string,
    readComicInfo: boolean,
): { pages: string[]; cbzEntries: Map<string, string>; meta: CbzMetaFallback | null } {
    const raw = new Uint8Array(fsSync.readFileSync(cbzFile));
    const entryNames: string[] = [];
    let comicInfoEntryName: string | null = null;

    const extracted = unzipSync(raw, {
        filter: (file) => {
            const lower = file.name.toLowerCase();
            if (readComicInfo && path.posix.basename(lower) === 'comicinfo.xml') {
                comicInfoEntryName = file.name;
                return true;
            }
            const ext = path.posix.extname(lower);
            const stem = path.posix.basename(lower, ext);
            if (!file.name.endsWith('/') && IMAGE_EXTS.has(ext) && stem !== 'cover') {
                entryNames.push(file.name);
            }
            return false;
        },
    });

    entryNames.sort((a, b) =>
        path.posix.basename(a).localeCompare(path.posix.basename(b), undefined, { numeric: true }),
    );

    const cbzEntries = new Map<string, string>();
    const pages: string[] = [];
    for (const entryName of entryNames) {
        const base = path.posix.basename(entryName);
        if (!cbzEntries.has(base)) {
            cbzEntries.set(base, entryName);
            pages.push(base);
        }
    }

    let meta: CbzMetaFallback | null = null;
    if (comicInfoEntryName && extracted[comicInfoEntryName]) {
        const xml = new TextDecoder().decode(extracted[comicInfoEntryName]);
        meta = parseComicInfoXml(xml);
    }

    return { pages, cbzEntries, meta };
}

export interface GallerySummary {
    key: string;
    id: number | null;
    title: { english: string; japanese: string; pretty: string };
    display_title: string;
    artists: string[];
    parodies: string[];
    characters: string[];
    groups: string[];
    languages: string[];
    categories: string[];
    tags: string[];
    page_count: number;
    downloaded_at: string;
    cover_url: string | null;
    pdf_url: string | null;
    has_images: boolean;
    has_pdf: boolean;
    has_cbz: boolean;
}

export interface GalleryDetail extends GallerySummary {
    pages: Array<{ num: number; name: string; url: string }>;
}

export class GalleryEntry {
    constructor(
        public readonly key: string,
        public readonly galleryId: number | null,
        public readonly title: { english: string; japanese: string; pretty: string },
        public readonly displayTitle: string,
        public readonly artists: string[],
        public readonly parodies: string[],
        public readonly characters: string[],
        public readonly groups: string[],
        public readonly languages: string[],
        public readonly categories: string[],
        public readonly tags: string[],
        public readonly pageCount: number,
        public readonly downloadedAt: string,
        public readonly pages: string[],
        public readonly coverName: string | null,
        public readonly pdfName: string | null,
        public readonly rootDir: string,
        public readonly allowedFiles: Map<string, string>,
        public readonly cbzPath: string | null = null,
        public readonly cbzEntries: Map<string, string> = new Map(),
    ) {}

    mediaUrl(filename: string | null): string | null {
        if (!filename) return null;
        return `/media/${encodeURIComponent(this.key)}/${encodeURIComponent(filename)}`;
    }

    toSummary(): GallerySummary {
        return {
            key: this.key,
            id: this.galleryId,
            title: this.title,
            display_title: this.displayTitle,
            artists: this.artists,
            parodies: this.parodies,
            characters: this.characters,
            groups: this.groups,
            languages: this.languages,
            categories: this.categories,
            tags: this.tags,
            page_count: this.pageCount,
            downloaded_at: this.downloadedAt,
            cover_url: this.mediaUrl(this.coverName),
            pdf_url: this.mediaUrl(this.pdfName),
            has_images: this.pages.length > 0,
            has_pdf: this.pdfName !== null,
            has_cbz: this.cbzPath !== null,
        };
    }

    toDetail(): GalleryDetail {
        return {
            ...this.toSummary(),
            pages: this.pages.map((name, idx) => ({
                num: idx + 1,
                name,
                url: this.mediaUrl(name) ?? '',
            })),
        };
    }
}

function statSignature(filePath: string): string {
    try {
        const st = fsSync.statSync(filePath);
        return `${st.mtimeMs}:${st.size}`;
    } catch {
        return 'none';
    }
}

interface CachedScanEntry {
    signature: string;
    fallbackName: string;
    entry: GalleryEntry;
}

function cloneEntryWithKey(entry: GalleryEntry, key: string): GalleryEntry {
    if (entry.key === key) return entry;
    return new GalleryEntry(
        key,
        entry.galleryId,
        entry.title,
        entry.displayTitle,
        entry.artists,
        entry.parodies,
        entry.characters,
        entry.groups,
        entry.languages,
        entry.categories,
        entry.tags,
        entry.pageCount,
        entry.downloadedAt,
        entry.pages,
        entry.coverName,
        entry.pdfName,
        entry.rootDir,
        entry.allowedFiles,
        entry.cbzPath,
        entry.cbzEntries,
    );
}

export class LibraryIndex {
    public outputDir: string;
    public entries = new Map<string, GalleryEntry>();
    public orderedKeys: string[] = [];
    public lastRescanStats = { scanned: 0, cached: 0 };
    private scanCache = new Map<string, CachedScanEntry>();

    constructor(outputDir: string) {
        this.outputDir = outputDir;
        this.rescan();
    }

    rescan(): number {
        const entries = new Map<string, GalleryEntry>();
        const usedKeys = new Set<string>();
        const seenPaths = new Set<string>();
        let scanned = 0;
        let cached = 0;

        if (fsSync.existsSync(this.outputDir) && fsSync.statSync(this.outputDir).isDirectory()) {
            const rootResolved = path.resolve(this.outputDir);
            const folderPdfNames = new Set<string>();
            const dirItems = fsSync
                .readdirSync(this.outputDir, { withFileTypes: true })
                .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

            for (const item of dirItems) {
                const fullPath = path.join(this.outputDir, item.name);
                const resolvedPath = path.resolve(fullPath);
                const ext = path.extname(item.name).toLowerCase();

                if (item.isDirectory()) {
                    seenPaths.add(resolvedPath);
                    const prev = this.scanCache.get(resolvedPath);
                    const sig = this.getFolderSignature(fullPath, prev?.entry);
                    if (prev && prev.signature === sig) {
                        const key = makeUniqueKey(
                            prev.entry.galleryId,
                            prev.fallbackName,
                            usedKeys,
                        );
                        const reused = cloneEntryWithKey(prev.entry, key);
                        entries.set(reused.key, reused);
                        if (reused.pdfName) folderPdfNames.add(reused.pdfName);
                        cached += 1;
                        continue;
                    }

                    const entry = this.scanFolder(fullPath, usedKeys);
                    scanned += 1;
                    if (entry) {
                        entries.set(entry.key, entry);
                        if (entry.pdfName) folderPdfNames.add(entry.pdfName);
                        this.scanCache.set(resolvedPath, {
                            signature: this.getFolderSignature(fullPath, entry),
                            fallbackName: path.basename(fullPath),
                            entry,
                        });
                    } else {
                        this.scanCache.delete(resolvedPath);
                    }
                } else if (item.isFile() && ext === '.pdf' && fsSync.statSync(fullPath).size > 0) {
                    if (folderPdfNames.has(item.name)) continue;
                    seenPaths.add(resolvedPath);
                    const stem = path.basename(fullPath, path.extname(fullPath));
                    const sig = this.getFlatPdfSignature(fullPath, rootResolved, stem);
                    const prev = this.scanCache.get(resolvedPath);
                    if (prev && prev.signature === sig) {
                        const key = makeUniqueKey(
                            prev.entry.galleryId,
                            prev.fallbackName,
                            usedKeys,
                        );
                        const reused = cloneEntryWithKey(prev.entry, key);
                        entries.set(reused.key, reused);
                        cached += 1;
                        continue;
                    }

                    const entry = this.scanFlatPdf(fullPath, rootResolved, usedKeys);
                    scanned += 1;
                    entries.set(entry.key, entry);
                    this.scanCache.set(resolvedPath, {
                        signature: sig,
                        fallbackName: stem,
                        entry,
                    });
                } else if (item.isFile() && ext === '.cbz' && fsSync.statSync(fullPath).size > 0) {
                    seenPaths.add(resolvedPath);
                    const stem = path.basename(fullPath, path.extname(fullPath));
                    const sig = `cbz:${statSignature(fullPath)}`;
                    const prev = this.scanCache.get(resolvedPath);
                    if (prev && prev.signature === sig) {
                        const key = makeUniqueKey(
                            prev.entry.galleryId,
                            prev.fallbackName,
                            usedKeys,
                        );
                        const reused = cloneEntryWithKey(prev.entry, key);
                        entries.set(reused.key, reused);
                        cached += 1;
                        continue;
                    }

                    const entry = this.scanFlatCbz(fullPath, rootResolved, usedKeys);
                    scanned += 1;
                    if (entry) {
                        entries.set(entry.key, entry);
                        this.scanCache.set(resolvedPath, {
                            signature: sig,
                            fallbackName: stem,
                            entry,
                        });
                    } else {
                        this.scanCache.delete(resolvedPath);
                    }
                }
            }
        }

        for (const cachedPath of this.scanCache.keys()) {
            if (!seenPaths.has(cachedPath)) {
                this.scanCache.delete(cachedPath);
            }
        }

        const ordered = [...entries.values()].sort((a, b) => {
            if (a.downloadedAt !== b.downloadedAt) {
                return b.downloadedAt.localeCompare(a.downloadedAt);
            }
            if ((a.galleryId ?? 0) !== (b.galleryId ?? 0)) {
                return (b.galleryId ?? 0) - (a.galleryId ?? 0);
            }
            return b.displayTitle.toLowerCase().localeCompare(a.displayTitle.toLowerCase());
        });

        this.entries = entries;
        this.orderedKeys = ordered.map((e) => e.key);
        this.lastRescanStats = { scanned, cached };
        return this.entries.size;
    }

    private getFolderSignature(galleryDir: string, cached?: GalleryEntry): string {
        const dirSig = statSignature(galleryDir);
        const infoSig = statSignature(path.join(galleryDir, 'info.json'));
        const dirName = path.basename(galleryDir);
        const pdfTarget = cached?.pdfName
            ? path.join(galleryDir, cached.pdfName)
            : getPdfPath(galleryDir, dirName);
        const cbzTarget = cached?.cbzPath ?? getCbzPath(galleryDir, dirName);
        return `dir:${dirSig}|info:${infoSig}|pdf:${statSignature(pdfTarget)}|cbz:${statSignature(cbzTarget)}`;
    }

    private getFlatPdfSignature(pdfFile: string, rootResolved: string, stem: string): string {
        const coverFile = findFlatCoverFile(rootResolved, stem);
        return `pdf:${statSignature(pdfFile)}|cover:${coverFile ? statSignature(coverFile) : 'none'}`;
    }

    private scanFolder(galleryDir: string, usedKeys: Set<string>): GalleryEntry | null {
        let info: Record<string, unknown> = {};
        const infoPath = path.join(galleryDir, 'info.json');
        if (fsSync.existsSync(infoPath)) {
            try {
                const parsed = JSON.parse(fsSync.readFileSync(infoPath, 'utf8'));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    info = parsed as Record<string, unknown>;
                }
            } catch {
                info = {};
            }
        }

        const pages = getPageImagesSync(galleryDir);
        const pdfFile = findPdfFile(galleryDir);
        const cbzFile = findCbzFile(galleryDir);
        if (pages.length === 0 && pdfFile === null && cbzFile === null) {
            return null;
        }

        let cbzPages: string[] = [];
        let cbzEntries = new Map<string, string>();
        let cbzMeta: CbzMetaFallback | null = null;
        if (pages.length === 0 && cbzFile) {
            try {
                const inspected = inspectCbz(cbzFile, Object.keys(info).length === 0);
                cbzPages = inspected.pages;
                cbzEntries = inspected.cbzEntries;
                cbzMeta = inspected.meta;
            } catch {
                // Corrupt CBZ archive
            }
        }

        if (
            typeof info.pages === 'number' &&
            Number.isInteger(info.pages) &&
            info.pages > 0 &&
            pdfFile === null &&
            cbzFile === null &&
            pages.length < info.pages
        ) {
            return null;
        }

        const dirName = path.basename(galleryDir);
        const gid =
            typeof info.id === 'number' && Number.isInteger(info.id)
                ? info.id
                : extractIdFromName(dirName);
        const key = makeUniqueKey(gid, dirName, usedKeys);

        const rawTitle = (info.title && typeof info.title === 'object' ? info.title : {}) as Record<
            string,
            unknown
        >;
        const fallback = fallbackTitle(dirName);
        const title = {
            english: String(rawTitle.english ?? '').trim(),
            japanese: String(rawTitle.japanese ?? '').trim(),
            pretty: String(rawTitle.pretty ?? '').trim(),
        };
        const displayTitle =
            title.pretty || title.english || title.japanese || cbzMeta?.title || fallback;
        if (!title.english && !title.pretty) {
            title.english = cbzMeta?.title || fallback;
        }

        const coverFile = findCoverFile(galleryDir, info, pages);
        const coverName = coverFile ? path.basename(coverFile) : (cbzPages[0] ?? null);
        const downloadedAt = String(info.downloaded_at ?? '').trim() || mtimeIso(galleryDir);

        const rootResolved = path.resolve(galleryDir);
        const allowedFiles = new Map<string, string>();
        for (const p of pages) {
            allowedFiles.set(path.basename(p), path.resolve(p));
        }
        if (coverFile) {
            allowedFiles.set(path.basename(coverFile), path.resolve(coverFile));
        }
        if (pdfFile) {
            allowedFiles.set(path.basename(pdfFile), path.resolve(pdfFile));
        }

        const effectivePages = pages.length > 0 ? pages.map((p) => path.basename(p)) : cbzPages;
        const pageCount =
            effectivePages.length > 0
                ? effectivePages.length
                : typeof info.pages === 'number' && Number.isInteger(info.pages)
                  ? info.pages
                  : 0;

        const artists = strList(info.artists);
        const parodies = strList(info.parodies);
        const languages = strList(info.languages);
        const tags = strList(info.tags);

        return new GalleryEntry(
            key,
            gid,
            title,
            displayTitle,
            artists.length > 0 ? artists : (cbzMeta?.artists ?? []),
            parodies.length > 0 ? parodies : (cbzMeta?.parodies ?? []),
            strList(info.characters),
            strList(info.groups),
            languages.length > 0 ? languages : (cbzMeta?.languages ?? []),
            strList(info.categories),
            tags.length > 0 ? tags : (cbzMeta?.tags ?? []),
            pageCount,
            downloadedAt,
            effectivePages,
            coverName,
            pdfFile ? path.basename(pdfFile) : null,
            rootResolved,
            allowedFiles,
            cbzFile ? path.resolve(cbzFile) : null,
            cbzEntries,
        );
    }

    private scanFlatPdf(
        pdfFile: string,
        rootResolved: string,
        usedKeys: Set<string>,
    ): GalleryEntry {
        const fileName = path.basename(pdfFile);
        const stem = path.basename(pdfFile, path.extname(pdfFile));
        const gid = extractIdFromName(stem);
        const key = makeUniqueKey(gid, stem, usedKeys);
        const displayTitle = fallbackTitle(stem);
        const pageCount = countPdfPagesSync(pdfFile);
        const coverFile = findFlatCoverFile(rootResolved, stem);
        // Fall back to an on-demand page-1 image extracted by the media handler. The
        // synthetic name is preferred whenever a sidecar cover is absent because the
        // sync page-count check cannot see pages stored in compressed object streams.
        const coverName = coverFile ? path.basename(coverFile) : `${stem}.cover.img`;

        const allowedFiles = new Map<string, string>([[fileName, path.resolve(pdfFile)]]);
        if (coverFile) {
            allowedFiles.set(path.basename(coverFile), path.resolve(coverFile));
        }

        return new GalleryEntry(
            key,
            gid,
            { english: displayTitle, japanese: '', pretty: displayTitle },
            displayTitle,
            [],
            [],
            [],
            [],
            [],
            ['pdf'],
            [],
            pageCount,
            mtimeIso(pdfFile),
            [],
            coverName,
            fileName,
            rootResolved,
            allowedFiles,
        );
    }

    private scanFlatCbz(
        cbzFile: string,
        rootResolved: string,
        usedKeys: Set<string>,
    ): GalleryEntry | null {
        let inspected: ReturnType<typeof inspectCbz>;
        try {
            inspected = inspectCbz(cbzFile, true);
        } catch {
            return null;
        }
        if (inspected.pages.length === 0) return null;

        const stem = path.basename(cbzFile, path.extname(cbzFile));
        const gid = inspected.meta?.id ?? extractIdFromName(stem);
        const key = makeUniqueKey(gid, stem, usedKeys);
        const displayTitle = inspected.meta?.title || fallbackTitle(stem);

        return new GalleryEntry(
            key,
            gid,
            { english: displayTitle, japanese: '', pretty: displayTitle },
            displayTitle,
            inspected.meta?.artists ?? [],
            inspected.meta?.parodies ?? [],
            [],
            [],
            inspected.meta?.languages ?? [],
            ['cbz'],
            inspected.meta?.tags ?? [],
            inspected.pages.length,
            mtimeIso(cbzFile),
            inspected.pages,
            inspected.pages[0] ?? null,
            null,
            rootResolved,
            new Map(),
            path.resolve(cbzFile),
            inspected.cbzEntries,
        );
    }

    listSummaries(): GallerySummary[] {
        return this.orderedKeys
            .map((k) => this.entries.get(k)?.toSummary())
            .filter((s): s is GallerySummary => s !== undefined);
    }

    get(key: string): GalleryEntry | undefined {
        return this.entries.get(key);
    }
}
