import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { encode as encodePng } from 'fast-png';
import { unzipSync } from 'fflate';
import { NHentaiClient, NotFoundError, UnauthorizedError } from '../src/api.js';
import { buildCbzFromImages } from '../src/cbz.js';
import { getArgs, parseCodes, parseCodesSources, parseCodesText } from '../src/cli.js';
import { clearDohCache, isNhentaiHost, resolveDoh, setDohCacheEntry } from '../src/dns.js';
import { ConcurrencyLimiter, downloadFile } from '../src/downloader.js';
import { formatSummaryCard } from '../src/interactive.js';
import { buildPdfFromImages, resetPdfEngineCache, resolvePdfEngine } from '../src/pdf.js';
import {
    loadState,
    loadUserConfig,
    resolveCredentials,
    saveState,
    saveUserConfig,
} from '../src/state.js';
import {
    getFolderName,
    getPageImages,
    getPageImagesSync,
    sanitizeFilename,
    scanCompletedIds,
} from '../src/storage.js';
import { BatchLogBuffer, ResizeAwareProgress } from '../src/ui.js';

// Valid 1x1 transparent lossless WebP (26 bytes)
const TINY_WEBP = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');

const tempDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-core-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    clearDohCache();
    resetPdfEngineCache();
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
});

describe('CLI code parsing', () => {
    it('parses mixed newlines, commas, URLs, comments, and deduplicates in order', () => {
        const raw = `
      # comment line
      177013, https://nhentai.net/g/228922/
      177013 # duplicate
      https://nhentai.net/g/300000/, 400000
    `;
        assert.deepEqual(parseCodesText(raw), [177013, 228922, 300000, 400000]);
    });

    it('reads codes from a file and throws on missing .txt paths', async () => {
        const dir = await makeTmpDir();
        const filePath = path.join(dir, 'codes.txt');
        await fs.writeFile(filePath, '111, 222\n333\n', 'utf8');
        assert.deepEqual(await parseCodes(filePath), [111, 222, 333]);
        assert.deepEqual(await parseCodesSources([filePath, '333, 444']), [111, 222, 333, 444]);

        await assert.rejects(() => parseCodes(path.join(dir, 'missing.txt')), /File not found/);
    });

    it('routes subcommands, shorthand download, and saved credentials cleanly', async () => {
        const dir = await makeTmpDir();
        const cfgPath = path.join(dir, 'config.json');
        await saveUserConfig({ apiKey: 'saved-key' }, cfgPath);

        let interactiveCalled = false;
        const bare = await getArgs(['node', 'nh-dl'], {
            exitOverride: true,
            userConfigPath: cfgPath,
            interactiveHandler: async () => {
                interactiveCalled = true;
                return {
                    mode: 'serve',
                    output: './downloads',
                    folderName: 'both',
                    formats: ['image'],
                    flat: false,
                    concurrency: 5,
                    saveInfo: true,
                };
            },
        });
        assert.equal(interactiveCalled, true);
        assert.equal(bare.mode, 'serve');

        const shorthand = await getArgs(['node', 'nh-dl', '177013', '-f', 'pdf,cbz', '--serve'], {
            exitOverride: true,
            userConfigPath: cfgPath,
        });
        assert.equal(shorthand.mode, 'download_file');
        assert.deepEqual(shorthand.inputSources, ['177013']);
        assert.deepEqual(shorthand.formats, ['pdf', 'cbz']);
        assert.equal(shorthand.serve, true);
        assert.equal(shorthand.apiKey, 'saved-key');

        const dlAlias = await getArgs(['node', 'nh-dl', 'dl', 'codes.txt'], {
            exitOverride: true,
            userConfigPath: cfgPath,
        });
        assert.equal(dlAlias.mode, 'download_file');
        assert.deepEqual(dlAlias.inputSources, ['codes.txt']);

        const serveCfg = await getArgs(['node', 'nh-dl', 'serve', '--expose', '--port', '8080'], {
            exitOverride: true,
            userConfigPath: cfgPath,
        });
        assert.equal(serveCfg.mode, 'serve');
        assert.equal(serveCfg.expose, true);
        assert.equal(serveCfg.port, 8080);

        const searchCfg = await getArgs(
            ['node', 'nh-dl', 'search', 'language:english', '--sort', 'popular', '--limit', '10'],
            { exitOverride: true, userConfigPath: cfgPath },
        );
        assert.equal(searchCfg.mode, 'download_search');
        assert.equal(searchCfg.searchQuery, 'language:english');
        assert.equal(searchCfg.searchSort, 'popular');
        assert.equal(searchCfg.searchLimit, 10);

        const favExport = await getArgs(['node', 'nh-dl', 'fav', '--export', 'my_favs.txt'], {
            exitOverride: true,
            userConfigPath: cfgPath,
        });
        assert.equal(favExport.mode, 'export_favorites');
        assert.equal(favExport.exportFile, 'my_favs.txt');
        assert.equal(favExport.apiKey, 'saved-key');

        const favServePin = await getArgs(['node', 'nh-dl', 'fav', '--serve', '--pin', '1234'], {
            exitOverride: true,
            userConfigPath: cfgPath,
        });
        assert.equal(favServePin.mode, 'download_favorites');
        assert.equal(favServePin.serve, true);
        assert.equal(favServePin.pin, '1234');

        const favServeAuth = await getArgs(
            ['node', 'nh-dl', 'favorites', '--serve', '--auth', '5678'],
            { exitOverride: true, userConfigPath: cfgPath },
        );
        assert.equal(favServeAuth.pin, '5678');

        const setupCfg = await getArgs(
            ['node', 'nh-dl', 'setup', '--api-key', 'new-key', '--fast-pdf'],
            { exitOverride: true, userConfigPath: cfgPath },
        );
        assert.equal(setupCfg.mode, 'setup');
        assert.equal(setupCfg.interactive, false);
        assert.equal(setupCfg.apiKey, 'new-key');
        assert.equal(setupCfg.setupFastPdf, true);

        const setupAliasCfg = await getArgs(['node', 'nh-dl', 'setup-fast-pdf'], {
            exitOverride: true,
            userConfigPath: cfgPath,
        });
        assert.equal(setupAliasCfg.mode, 'setup');
        assert.equal(setupAliasCfg.interactive, false);
        assert.equal(setupAliasCfg.setupFastPdf, true);
    });
});

describe('Storage sanitization and fast-skip scan', () => {
    it('sanitizes Windows-forbidden and control characters', () => {
        assert.equal(sanitizeFilename('A\\B/C:D*E?F"G<H>I|J\u0007'), 'A_B_C_D_E_F_G_H_I_J_');
        assert.equal(sanitizeFilename('...   '), 'untitled');
        assert.equal(getFolderName(12345, 'Test/Title', 'both'), '[12345] Test_Title');
        assert.equal(getFolderName(12345, 'Test/Title', 'code'), '12345');
    });

    it('scans completed galleries for image, pdf, both, and flat pdf modes', async () => {
        const dir = await makeTmpDir();

        // Gallery 100: 2 pages + PDF
        const g100 = path.join(dir, '[100] First');
        await fs.mkdir(g100);
        await fs.writeFile(path.join(g100, 'info.json'), JSON.stringify({ id: 100, pages: 2 }));
        await fs.writeFile(path.join(g100, '001.jpg'), 'img1');
        await fs.writeFile(path.join(g100, '002.jpg'), 'img2');
        await fs.writeFile(path.join(g100, '[100] First.pdf'), '%PDF-1.4');
        await fs.writeFile(path.join(g100, '[100] First.cbz'), 'PK');

        // Gallery 200: 1/2 pages only
        const g200 = path.join(dir, '[200] Incomplete');
        await fs.mkdir(g200);
        await fs.writeFile(path.join(g200, 'info.json'), JSON.stringify({ id: 200, pages: 2 }));
        await fs.writeFile(path.join(g200, '001.jpg'), 'img1');

        // Flat PDF & CBZ 300
        await fs.writeFile(path.join(dir, '[300] Flat.pdf'), '%PDF-1.4');
        await fs.writeFile(path.join(dir, '[300] Flat.cbz'), 'PK');

        assert.deepEqual([...scanCompletedIds(dir, ['image'], false)], [100]);
        assert.deepEqual([...scanCompletedIds(dir, ['image', 'pdf'], false)], [100]);
        assert.deepEqual([...scanCompletedIds(dir, ['pdf'], false)], [100]);
        assert.deepEqual([...scanCompletedIds(dir, ['cbz'], false)], [100]);
        assert.deepEqual([...scanCompletedIds(dir, ['pdf', 'cbz'], false)], [100]);
        assert.deepEqual([...scanCompletedIds(dir, ['pdf'], true)], [300]);
        assert.deepEqual([...scanCompletedIds(dir, ['cbz'], true)], [300]);
        assert.deepEqual([...scanCompletedIds(dir, ['pdf', 'cbz'], true)], [300]);
    });

    it('sorts non-zero-padded page filenames in natural numeric order', async () => {
        const dir = await makeTmpDir();
        await fs.writeFile(path.join(dir, '10.jpg'), 'p10');
        await fs.writeFile(path.join(dir, '2.jpg'), 'p2');
        await fs.writeFile(path.join(dir, '1.jpg'), 'p1');
        await fs.writeFile(path.join(dir, 'cover.jpg'), 'cover');

        const syncNames = getPageImagesSync(dir).map((p) => path.basename(p));
        const asyncNames = (await getPageImages(dir)).map((p) => path.basename(p));
        assert.deepEqual(syncNames, ['1.jpg', '2.jpg', '10.jpg']);
        assert.deepEqual(asyncNames, ['1.jpg', '2.jpg', '10.jpg']);
    });
});

describe('State persistence', () => {
    it('loads defaults on corrupt file and saves atomically', async () => {
        const dir = await makeTmpDir();
        const statePath = path.join(dir, '.nh_dl.json');
        await fs.writeFile(statePath, '{broken json', 'utf8');
        assert.equal(loadState(statePath).concurrency, 5);

        await saveState(
            { input: '177013', formats: ['pdf', 'cbz'], flat: true, concurrency: 8 },
            statePath,
        );
        const loaded = loadState(statePath);
        assert.equal(loaded.input, '177013');
        assert.deepEqual(loaded.formats, ['pdf', 'cbz']);
        assert.equal(loaded.flat, true);
        assert.equal(loaded.concurrency, 8);

        const userCfgPath = path.join(dir, 'user-config.json');
        await saveUserConfig({ apiKey: 'default-key', token: 'default-token' }, userCfgPath);
        assert.equal(loadUserConfig(userCfgPath).apiKey, 'default-key');
        assert.equal(
            resolveCredentials({ apiKey: 'override-key' }, userCfgPath).apiKey,
            'override-key',
        );
        assert.equal(resolveCredentials({}, userCfgPath).apiKey, 'default-key');
    });
});

describe('DoH host matching and cache', () => {
    it('identifies *.nhentai.net hosts and caches resolved IPs', async () => {
        assert.equal(isNhentaiHost('nhentai.net'), true);
        assert.equal(isNhentaiHost('i2.nhentai.net'), true);
        assert.equal(isNhentaiHost('example.com'), false);

        setDohCacheEntry('i2.nhentai.net', '104.18.1.1');
        assert.equal(await resolveDoh('i2.nhentai.net'), '104.18.1.1');
    });
});

describe('NHentaiClient API normalization', () => {
    it('normalizes both v2 detail payloads and legacy image payloads', async () => {
        const client = new NHentaiClient({
            token: 'User secret-token',
            httpGet: async (url, opts) => {
                assert.equal(opts?.headers?.Authorization, 'User secret-token');
                if (url.endsWith('/galleries/177013')) {
                    return {
                        status: 200,
                        headers: {},
                        body: Buffer.from(
                            JSON.stringify({
                                id: 177013,
                                media_id: '987654',
                                title: { english: 'Sample', japanese: '', pretty: 'Sample' },
                                cover: { path: 'galleries/987654/cover.jpg' },
                                pages: [{ path: 'galleries/987654/1.webp', number: 1 }],
                                tags: [{ name: 'test-tag', type: 'tag' }],
                                num_pages: 1,
                            }),
                        ),
                    };
                }
                return { status: 404, headers: {}, body: Buffer.from('') };
            },
        });

        const g = await client.getGallery(177013);
        assert.equal(g.id, 177013);
        assert.equal(g.cover?.path, 'galleries/987654/cover.jpg');
        assert.equal(g.pages.length, 1);

        await assert.rejects(() => client.getGallery(999999), NotFoundError);
    });

    it('throws UnauthorizedError on 401 and paginates favorites', async () => {
        const unauth = new NHentaiClient({
            httpGet: async () => ({ status: 401, headers: {}, body: Buffer.from('') }),
        });
        await assert.rejects(() => unauth.getMe(), UnauthorizedError);

        const authed = new NHentaiClient({
            apiKey: 'my-key',
            httpGet: async (url, opts) => {
                assert.equal(opts?.headers?.Authorization, 'Key my-key');
                if (url.includes('page=1')) {
                    return {
                        status: 200,
                        headers: {},
                        body: Buffer.from(
                            JSON.stringify({ result: [{ id: 1 }, { id: 2 }], num_pages: 2 }),
                        ),
                    };
                }
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(JSON.stringify({ result: [{ id: 3 }], num_pages: 2 })),
                };
            },
        });

        const pages: number[][] = [];
        for await (const batch of authed.fetchAllFavoriteIds({ delayMs: 0 })) {
            pages.push(batch);
        }
        assert.deepEqual(pages, [[1, 2], [3]]);
    });

    it('paginates search results with sort and limit', async () => {
        const seenUrls: string[] = [];
        const client = new NHentaiClient({
            httpGet: async (url) => {
                seenUrls.push(url);
                if (url.includes('page=2')) {
                    return {
                        status: 200,
                        headers: {},
                        body: Buffer.from(
                            JSON.stringify({ result: [{ id: 30 }, { id: 40 }], num_pages: 3 }),
                        ),
                    };
                }
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(
                        JSON.stringify({ result: [{ id: 10 }, { id: 20 }], num_pages: 3 }),
                    ),
                };
            },
        });

        const ids: number[] = [];
        for await (const batch of client.fetchSearchIds('language:english', {
            sort: 'popular',
            limit: 3,
            delayMs: 0,
        })) {
            ids.push(...batch);
        }
        assert.deepEqual(ids, [10, 20, 30]);
        assert.ok(seenUrls[0]?.includes('query=language%3Aenglish'));
        assert.ok(seenUrls[0]?.includes('sort=popular'));
    });
});

describe('Downloader mirror rotation and 404 extension fallback', () => {
    it('rotates mirrors on retry and falls back to alternate extension on 404', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(2);
        const seenUrls: string[] = [];

        const dest1 = path.join(dir, '001.jpg');
        const r1 = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: dest1,
            limiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            backoffBaseMs: 0,
            downloader: async (url, dest) => {
                seenUrls.push(url);
                if (url.includes('i.nhentai.net')) return { status: 'retry', bytes: 0 };
                await fs.writeFile(dest, 'ok');
                return { status: 'ok', bytes: 2 };
            },
        });
        assert.equal(r1.ok, true);
        assert.deepEqual(seenUrls, [
            'https://i.nhentai.net/galleries/1/1.jpg',
            'https://i2.nhentai.net/galleries/1/1.jpg',
        ]);

        const dest2 = path.join(dir, '002.jpg');
        const r2 = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/2.jpg',
            destPath: dest2,
            limiter,
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async (url, dest) => {
                if (url.endsWith('.webp')) {
                    await fs.writeFile(dest, 'webp-bytes');
                    return { status: 'ok', bytes: 10 };
                }
                return { status: 'not_found', bytes: 0 };
            },
        });
        assert.equal(r2.ok, true);
        assert.equal(await fs.readFile(path.join(dir, '002.webp'), 'utf8'), 'webp-bytes');

        const ac = new AbortController();
        ac.abort();
        let callsAfterAbort = 0;
        const r3 = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/3.jpg',
            destPath: path.join(dir, '003.jpg'),
            limiter,
            signal: ac.signal,
            downloader: async () => {
                callsAfterAbort += 1;
                return { status: 'ok', bytes: 1 };
            },
        });
        assert.equal(r3.ok, false);
        assert.equal(callsAfterAbort, 0);
    });

    it('tries alternate extensions on the first mirror before rotating mirrors', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        const seenUrls: string[] = [];
        const dest = path.join(dir, '001.jpg');

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: dest,
            limiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async (url, destPath) => {
                seenUrls.push(url);
                if (url === 'https://i.nhentai.net/galleries/1/1.webp') {
                    await fs.writeFile(destPath, 'webp');
                    return { status: 'ok', bytes: 4 };
                }
                return { status: 'not_found', bytes: 0 };
            },
        });

        assert.equal(res.ok, true);
        assert.deepEqual(seenUrls, [
            'https://i.nhentai.net/galleries/1/1.jpg',
            'https://i.nhentai.net/galleries/1/1.png',
            'https://i.nhentai.net/galleries/1/1.webp',
        ]);
        assert.equal(await fs.readFile(path.join(dir, '001.webp'), 'utf8'), 'webp');
    });

    it('rotates mirrors after all extensions return 404 and uses the successful mirror', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        const seenUrls: string[] = [];
        const dest = path.join(dir, '001.jpg');

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: dest,
            limiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async (url, destPath) => {
                seenUrls.push(url);
                if (url === 'https://i2.nhentai.net/galleries/1/1.webp') {
                    await fs.writeFile(destPath, 'webp2');
                    return { status: 'ok', bytes: 5 };
                }
                return { status: 'not_found', bytes: 0 };
            },
        });

        assert.equal(res.ok, true);
        assert.deepEqual(seenUrls, [
            'https://i.nhentai.net/galleries/1/1.jpg',
            'https://i.nhentai.net/galleries/1/1.png',
            'https://i.nhentai.net/galleries/1/1.webp',
            'https://i.nhentai.net/galleries/1/1.gif',
            'https://i2.nhentai.net/galleries/1/1.jpg',
            'https://i2.nhentai.net/galleries/1/1.png',
            'https://i2.nhentai.net/galleries/1/1.webp',
        ]);
        assert.equal(await fs.readFile(path.join(dir, '001.webp'), 'utf8'), 'webp2');
    });

    it('keeps alternate-extension attempts on the current mirror host', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        const seenUrls: string[] = [];
        const dest = path.join(dir, '001.jpg');

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: dest,
            limiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async (url, destPath) => {
                seenUrls.push(url);
                if (url === 'https://i2.nhentai.net/galleries/1/1.png') {
                    await fs.writeFile(destPath, 'png');
                    return { status: 'ok', bytes: 3 };
                }
                return { status: 'not_found', bytes: 0 };
            },
        });

        assert.equal(res.ok, true);
        const firstMirrorCalls = seenUrls.filter((u) => u.startsWith('https://i.nhentai.net/'));
        const secondMirrorCalls = seenUrls.filter((u) => u.startsWith('https://i2.nhentai.net/'));
        assert.deepEqual(firstMirrorCalls, [
            'https://i.nhentai.net/galleries/1/1.jpg',
            'https://i.nhentai.net/galleries/1/1.png',
            'https://i.nhentai.net/galleries/1/1.webp',
            'https://i.nhentai.net/galleries/1/1.gif',
        ]);
        assert.deepEqual(secondMirrorCalls, [
            'https://i2.nhentai.net/galleries/1/1.jpg',
            'https://i2.nhentai.net/galleries/1/1.png',
        ]);
        // Ensure no alternate-extension URL was constructed using the wrong host.
        assert.ok(
            seenUrls.every(
                (u) =>
                    u.startsWith('https://i.nhentai.net/') ||
                    u.startsWith('https://i2.nhentai.net/'),
            ),
            'all requests should use one of the configured mirrors',
        );
        assert.equal(await fs.readFile(path.join(dir, '001.png'), 'utf8'), 'png');
    });

    it('falls back to gif when other extensions return 404', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        const seenUrls: string[] = [];
        const dest = path.join(dir, '001.jpg');

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: dest,
            limiter,
            mirrors: ['i.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async (url, destPath) => {
                seenUrls.push(url);
                if (url.endsWith('.gif')) {
                    await fs.writeFile(destPath, 'gif');
                    return { status: 'ok', bytes: 3 };
                }
                return { status: 'not_found', bytes: 0 };
            },
        });

        assert.equal(res.ok, true);
        assert.deepEqual(seenUrls, [
            'https://i.nhentai.net/galleries/1/1.jpg',
            'https://i.nhentai.net/galleries/1/1.png',
            'https://i.nhentai.net/galleries/1/1.webp',
            'https://i.nhentai.net/galleries/1/1.gif',
        ]);
        assert.equal(await fs.readFile(path.join(dir, '001.gif'), 'utf8'), 'gif');
    });

    it('recognizes an already-downloaded alternate extension without network requests', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        const existing = path.join(dir, '001.webp');
        await fs.writeFile(existing, 'already-there');
        let calls = 0;

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: path.join(dir, '001.jpg'),
            limiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async () => {
                calls += 1;
                return { status: 'ok', bytes: 1 };
            },
        });

        assert.equal(res.ok, true);
        assert.equal(res.bytes, Buffer.byteLength('already-there'));
        assert.equal(calls, 0);
        await assert.rejects(() => fs.access(path.join(dir, '001.jpg')));
    });

    it('ignores zero-byte alternate-extension files and downloads normally', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        await fs.writeFile(path.join(dir, '001.webp'), '');
        const seenUrls: string[] = [];

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: path.join(dir, '001.jpg'),
            limiter,
            mirrors: ['i.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async (url, destPath) => {
                seenUrls.push(url);
                if (url.endsWith('.jpg')) {
                    await fs.writeFile(destPath, 'jpg');
                    return { status: 'ok', bytes: 3 };
                }
                return { status: 'not_found', bytes: 0 };
            },
        });

        assert.equal(res.ok, true);
        assert.deepEqual(seenUrls, ['https://i.nhentai.net/galleries/1/1.jpg']);
        assert.equal(await fs.readFile(path.join(dir, '001.jpg'), 'utf8'), 'jpg');
    });

    it('returns immediately when the original extension already exists', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        const dest = path.join(dir, '001.jpg');
        await fs.writeFile(dest, 'existing-jpg');
        let calls = 0;

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: dest,
            limiter,
            mirrors: ['i.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            downloader: async () => {
                calls += 1;
                return { status: 'ok', bytes: 1 };
            },
        });

        assert.equal(res.ok, true);
        assert.equal(res.bytes, Buffer.byteLength('existing-jpg'));
        assert.equal(calls, 0);
    });

    it('stops trying mirrors and alternate extensions after abort', async () => {
        const dir = await makeTmpDir();
        const limiter = new ConcurrencyLimiter(1);
        const ac = new AbortController();
        const seenUrls: string[] = [];

        const res = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: path.join(dir, '001.jpg'),
            limiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            tryAltExts: true,
            backoffBaseMs: 0,
            signal: ac.signal,
            downloader: async (url) => {
                seenUrls.push(url);
                ac.abort();
                return { status: 'aborted', bytes: 0 };
            },
        });

        assert.equal(res.ok, false);
        assert.deepEqual(seenUrls, ['https://i.nhentai.net/galleries/1/1.jpg']);
    });
});

describe('CBZ archive builder', () => {
    it('builds a valid CBZ archive with ordered pages and ComicInfo.xml', async () => {
        const dir = await makeTmpDir();
        const p1 = path.join(dir, '001.jpg');
        const p2 = path.join(dir, '002.png');
        const cbzPath = path.join(dir, 'out.cbz');

        await fs.writeFile(p1, 'jpg-bytes');
        await fs.writeFile(p2, 'png-bytes');

        await buildCbzFromImages([p2, p1], cbzPath, {
            id: 177013,
            media_id: '999',
            title: { english: 'Demo & Test', japanese: '', pretty: 'Demo & Test' },
            artists: ['Author'],
            parodies: ['Original'],
            characters: [],
            groups: [],
            languages: ['english'],
            categories: ['doujinshi'],
            tags: ['tag1'],
            pages: 2,
            cover: 'cover.jpg',
            downloaded_at: '2026-12-06T00:00:00.000Z',
        });

        const entries = unzipSync(new Uint8Array(await fs.readFile(cbzPath)));
        assert.equal(Buffer.from(entries['001.jpg']).toString('utf8'), 'jpg-bytes');
        assert.equal(Buffer.from(entries['002.png']).toString('utf8'), 'png-bytes');
        const xml = Buffer.from(entries['ComicInfo.xml']).toString('utf8');
        assert.ok(xml.includes('<Title>Demo &amp; Test</Title>'));
        assert.ok(xml.includes('<Writer>Author</Writer>'));
    });
});

describe('PDF builder (WASM WebP + PNG)', () => {
    it('builds a valid PDF from PNG and WebP images via portable WASM engine', async () => {
        const dir = await makeTmpDir();
        const pngPath = path.join(dir, '001.png');
        const webpPath = path.join(dir, '002.webp');
        const pdfPath = path.join(dir, 'out.pdf');

        const pngBytes = encodePng({
            width: 2,
            height: 2,
            channels: 4,
            data: new Uint8Array(16).fill(255),
        });
        await fs.writeFile(pngPath, pngBytes);
        await fs.writeFile(webpPath, TINY_WEBP);

        const engine = await buildPdfFromImages([webpPath, pngPath], pdfPath, { engine: 'wasm' });
        assert.equal(engine, 'wasm');
        const out = await fs.readFile(pdfPath);
        assert.equal(out.subarray(0, 5).toString('utf8'), '%PDF-');
    });

    it('rejects native engine when sharp is unavailable', async () => {
        await assert.rejects(
            () => resolvePdfEngine('native', async () => null),
            /nh-dl setup --fast-pdf/,
        );
    });
});

describe('BatchLogBuffer and ResizeAwareProgress', () => {
    it('truncates long details cleanly and handles non-TTY progress safely', () => {
        const buf = new BatchLogBuffer(2, './downloads');
        const entry = buf.add('success', 1, 2, 177013, 'A'.repeat(120));
        const formatted = buf.formatEntry(entry, 50);
        assert.ok(formatted.includes('…'));

        const prog = new ResizeAwareProgress(buf, 150, false);
        prog.start();
        prog.setBatchProgress(1, 2);
        prog.setGalleryProgress('[177013] Demo', 1, 10, '1.2 MB/s');
        prog.clearGalleryProgress();
        prog.stop();
    });

    it('formats interactive summary card without leaking secrets', () => {
        const card = formatSummaryCard({
            mode: 'download_favorites',
            output: './downloads',
            folderName: 'both',
            formats: ['pdf', 'cbz'],
            flat: true,
            concurrency: 5,
            saveInfo: true,
            token: 'super-secret-token',
            apiKey: 'super-secret-key',
        });
        assert.ok(!card.includes('super-secret-token'));
        assert.ok(!card.includes('super-secret-key'));
        assert.ok(card.includes('pdf + cbz (flat)'));
    });
});
