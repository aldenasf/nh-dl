import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type {
    ConfirmOptions,
    MultiSelectOptions,
    PasswordOptions,
    SelectOptions,
    TextOptions,
} from '@clack/prompts';
import { encode as encodePng } from 'fast-png';
import { unzipSync } from 'fflate';
import {
    calculateBackoffMs,
    isAbortError,
    NHentaiClient,
    NotFoundError,
    parseRetryAfterMs,
    UnauthorizedError,
} from '../src/api.js';
import { buildCbzFromImages } from '../src/cbz.js';
import { getArgs, parseCodes, parseCodesSources, parseCodesText } from '../src/cli.js';
import {
    clearDohCache,
    type HttpRequestFn,
    httpsDownloadToFile,
    httpsGetBuffer,
    isNhentaiHost,
    resolveDoh,
    setDohCacheEntry,
} from '../src/dns.js';
import { ConcurrencyLimiter, downloadFile, downloadGallery } from '../src/downloader.js';
import {
    formatSummaryCard,
    type InteractiveSession,
    type PromptAdapter,
    promptFavoritesConfig,
    promptWebReaderOptions,
    runInteractiveSession,
    watchServeView,
} from '../src/interactive.js';
import { type DownloadJob, downloadCodesList, mergeFailedCodes } from '../src/main.js';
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
import type { CliState } from '../src/types.js';
import {
    AttachableProgress,
    BatchLogBuffer,
    type KeypressEvent,
    type ProgressSink,
    ResizeAwareProgress,
    SpinnerStatus,
    TerminalKeyListener,
} from '../src/ui.js';
import { DEFAULT_WEB_PORT } from '../src/web/server.js';

// Valid 1x1 transparent lossless WebP (26 bytes)
const TINY_WEBP = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');

const tempDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-core-test-'));
    tempDirs.push(dir);
    return dir;
}

class ScriptedPromptAdapter implements PromptAdapter {
    readonly textOptions: TextOptions[] = [];
    readonly passwordOptions: PasswordOptions[] = [];
    readonly confirmOptions: ConfirmOptions[] = [];
    readonly selectOptions: SelectOptions<unknown>[] = [];
    readonly multiselectOptions: MultiSelectOptions<unknown>[] = [];

    private readonly textResponses: string[];
    private readonly passwordResponses: string[];
    private readonly confirmResponses: boolean[];
    private readonly selectResponses: unknown[];
    private readonly multiselectResponses: unknown[][];

    constructor(
        script: {
            text?: string[];
            password?: string[];
            confirm?: boolean[];
            select?: unknown[];
            multiselect?: unknown[][];
        } = {},
    ) {
        this.textResponses = [...(script.text ?? [])];
        this.passwordResponses = [...(script.password ?? [])];
        this.confirmResponses = [...(script.confirm ?? [])];
        this.selectResponses = [...(script.select ?? [])];
        this.multiselectResponses = [...(script.multiselect ?? [])];
    }

    async text(options: TextOptions): Promise<string> {
        this.textOptions.push(options);
        const value = this.textResponses.shift();
        if (value === undefined) throw new Error('Unexpected text prompt');
        return value;
    }

    async password(options: PasswordOptions): Promise<string> {
        this.passwordOptions.push(options);
        const value = this.passwordResponses.shift();
        if (value === undefined) throw new Error('Unexpected password prompt');
        return value;
    }

    async confirm(options: ConfirmOptions): Promise<boolean> {
        this.confirmOptions.push(options);
        const value = this.confirmResponses.shift();
        if (value === undefined) throw new Error('Unexpected confirm prompt');
        return value;
    }

    async select<Value>(options: SelectOptions<Value>): Promise<Value> {
        this.selectOptions.push(options as SelectOptions<unknown>);
        const value = this.selectResponses.shift();
        if (value === undefined) throw new Error('Unexpected select prompt');
        return value as Value;
    }

    async multiselect<Value>(options: MultiSelectOptions<Value>): Promise<Value[]> {
        this.multiselectOptions.push(options as MultiSelectOptions<unknown>);
        const value = this.multiselectResponses.shift();
        if (value === undefined) throw new Error('Unexpected multiselect prompt');
        return value as Value[];
    }
}

const INTERACTIVE_STATE: CliState = {
    input: '',
    output: './downloads',
    folderName: 'both',
    formats: ['image'],
    flat: false,
    concurrency: 5,
};

const ENV_KEYS = ['NHENTAI_API_KEY', 'NHENTAI_TOKEN', 'NHENTAI_SESSION_ID'] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
    }
});

afterEach(async () => {
    for (const key of ENV_KEYS) {
        const prev = savedEnv[key];
        if (prev === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = prev;
        }
    }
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

        assert.deepEqual(Array.from(scanCompletedIds(dir, ['image'], false)), [100]);
        assert.deepEqual(Array.from(scanCompletedIds(dir, ['image', 'pdf'], false)), [100]);
        assert.deepEqual(Array.from(scanCompletedIds(dir, ['pdf'], false)), [100]);
        assert.deepEqual(Array.from(scanCompletedIds(dir, ['cbz'], false)), [100]);
        assert.deepEqual(Array.from(scanCompletedIds(dir, ['pdf', 'cbz'], false)), [100]);
        assert.deepEqual(Array.from(scanCompletedIds(dir, ['pdf'], true)), [300]);
        assert.deepEqual(Array.from(scanCompletedIds(dir, ['cbz'], true)), [300]);
        assert.deepEqual(Array.from(scanCompletedIds(dir, ['pdf', 'cbz'], true)), [300]);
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

describe('httpsDownloadToFile idle timeout', () => {
    it('keeps slow but progressing downloads alive past timeoutMs and aborts stalled streams', async () => {
        const dir = await makeTmpDir();
        const slowDest = path.join(dir, 'slow.jpg');

        const slowGet: HttpRequestFn = (_url, _opts, cb) => {
            const req = new EventEmitter() as http.ClientRequest;
            req.destroy = (() => req) as typeof req.destroy;

            queueMicrotask(() => {
                const res = new EventEmitter() as http.IncomingMessage;
                res.statusCode = 200;
                res.headers = {};
                res.complete = false;
                res.resume = (() => res) as typeof res.resume;
                res.pipe = ((out: NodeJS.WritableStream) => {
                    res.on('data', (chunk: Buffer) => out.write(chunk));
                    res.on('end', () => out.end());
                    return out;
                }) as typeof res.pipe;
                cb(res);

                let count = 0;
                const interval = setInterval(() => {
                    count += 1;
                    res.emit('data', Buffer.from(`chunk-${count};`));
                    if (count === 4) {
                        clearInterval(interval);
                        res.complete = true;
                        res.emit('end');
                    }
                }, 25);
            });

            return req;
        };

        const okRes = await httpsDownloadToFile(
            'https://i.nhentai.net/galleries/1/1.jpg',
            slowDest,
            {
                timeoutMs: 55,
                get: slowGet,
            },
        );
        assert.equal(okRes.status, 'ok');
        assert.equal(await fs.readFile(slowDest, 'utf8'), 'chunk-1;chunk-2;chunk-3;chunk-4;');

        const stallDest = path.join(dir, 'stall.jpg');
        let stallTimer: ReturnType<typeof setTimeout> | null = null;
        const stallGet: HttpRequestFn = (_url, _opts, cb) => {
            const req = new EventEmitter() as http.ClientRequest;
            req.destroy = (() => {
                if (stallTimer) clearTimeout(stallTimer);
                return req;
            }) as typeof req.destroy;

            queueMicrotask(() => {
                const res = new EventEmitter() as http.IncomingMessage;
                res.statusCode = 200;
                res.headers = {};
                res.complete = false;
                res.resume = (() => res) as typeof res.resume;
                res.pipe = ((out: NodeJS.WritableStream) => {
                    res.on('data', (chunk: Buffer) => out.write(chunk));
                    return out;
                }) as typeof res.pipe;
                cb(res);
                res.emit('data', Buffer.from('partial'));
                stallTimer = setTimeout(() => {}, 5000);
            });

            return req;
        };

        const stallRes = await httpsDownloadToFile(
            'https://i.nhentai.net/galleries/1/2.jpg',
            stallDest,
            {
                timeoutMs: 45,
                get: stallGet,
            },
        );
        assert.equal(stallRes.status, 'retry');
        assert.equal(fsSync.existsSync(`${stallDest}.tmp`), false);
    });
});

describe('Redirect Authorization header handling', () => {
    it('keeps Authorization on same-origin redirects and strips it across hosts in httpsGetBuffer', async () => {
        const seenRequests: Array<{ url: string; headers: Record<string, string> }> = [];

        const mockGet: HttpRequestFn = (url, opts, cb) => {
            const req = new EventEmitter() as http.ClientRequest;
            req.destroy = (() => req) as typeof req.destroy;
            seenRequests.push({
                url,
                headers: { ...((opts.headers as Record<string, string>) ?? {}) },
            });

            queueMicrotask(() => {
                const res = new EventEmitter() as http.IncomingMessage;
                res.complete = true;
                res.resume = (() => res) as typeof res.resume;

                if (url === 'https://nhentai.net/api/v2/galleries/1') {
                    res.statusCode = 302;
                    res.headers = { location: '/api/v2/galleries/1-canonical' };
                    cb(res);
                    return;
                }
                if (url === 'https://nhentai.net/api/v2/galleries/1-canonical') {
                    res.statusCode = 302;
                    res.headers = { location: 'https://cdn.other-host.example/galleries/1' };
                    cb(res);
                    return;
                }

                res.statusCode = 200;
                res.headers = {};
                cb(res);
                res.emit('data', Buffer.from('{"ok":true}'));
                res.emit('end');
            });

            return req;
        };

        const result = await httpsGetBuffer('https://nhentai.net/api/v2/galleries/1', {
            headers: {
                Authorization: 'Key secret-token',
                'User-Agent': 'nh-dl-test',
            },
            get: mockGet,
        });

        assert.equal(result.status, 200);
        assert.equal(result.body.toString('utf8'), '{"ok":true}');
        assert.equal(seenRequests.length, 3);
        assert.equal(seenRequests[0].headers.Authorization, 'Key secret-token');
        assert.equal(seenRequests[1].headers.Authorization, 'Key secret-token');
        assert.equal(seenRequests[2].headers.Authorization, undefined);
        assert.equal(seenRequests[2].headers['User-Agent'], 'nh-dl-test');
    });

    it('strips Authorization across hosts on redirects in httpsDownloadToFile', async () => {
        const dir = await makeTmpDir();
        const dest = path.join(dir, 'page.jpg');
        const seenHeaders: Array<Record<string, string>> = [];

        const mockGet: HttpRequestFn = (url, opts, cb) => {
            const req = new EventEmitter() as http.ClientRequest;
            req.destroy = (() => req) as typeof req.destroy;
            seenHeaders.push({ ...((opts.headers as Record<string, string>) ?? {}) });

            queueMicrotask(() => {
                const res = new EventEmitter() as http.IncomingMessage;
                res.complete = false;
                res.resume = (() => res) as typeof res.resume;
                res.pipe = ((out: NodeJS.WritableStream) => {
                    res.on('data', (chunk: Buffer) => out.write(chunk));
                    res.on('end', () => out.end());
                    return out;
                }) as typeof res.pipe;

                if (url.startsWith('https://i.nhentai.net/')) {
                    res.statusCode = 307;
                    res.headers = { location: 'https://mirror.example.net/galleries/1/1.jpg' };
                    cb(res);
                    return;
                }

                res.statusCode = 200;
                res.headers = {};
                cb(res);
                res.emit('data', Buffer.from('image-bytes'));
                res.complete = true;
                res.emit('end');
            });

            return req;
        };

        const res = await httpsDownloadToFile('https://i.nhentai.net/galleries/1/1.jpg', dest, {
            headers: {
                authorization: 'Key secret-token',
                Accept: 'image/*',
            },
            get: mockGet,
        });

        assert.equal(res.status, 'ok');
        assert.equal(await fs.readFile(dest, 'utf8'), 'image-bytes');
        assert.equal(seenHeaders.length, 2);
        assert.equal(seenHeaders[0].authorization, 'Key secret-token');
        assert.equal(seenHeaders[1].authorization, undefined);
        assert.equal(seenHeaders[1].Accept, 'image/*');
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

describe('NHentaiClient API retry behavior', () => {
    it('retries 429 and succeeds on a later attempt', async () => {
        let calls = 0;
        const delays: number[] = [];
        const client = new NHentaiClient({
            maxRetries: 3,
            retryBaseDelayMs: 10,
            retryMaxDelayMs: 1000,
            sleep: async (ms) => {
                delays.push(ms);
            },
            httpGet: async () => {
                calls += 1;
                if (calls === 1) {
                    return { status: 429, headers: {}, body: Buffer.from('rate limited') };
                }
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(
                        JSON.stringify({ id: 1, media_id: '2', title: {}, pages: [] }),
                    ),
                };
            },
        });

        const gallery = await client.getGallery(1);
        assert.equal(gallery.id, 1);
        assert.equal(calls, 2);
        assert.equal(delays.length, 1);
        assert.ok(delays[0] > 0);
    });

    it('retries 5xx responses and succeeds', async () => {
        const statuses = [500, 502, 503, 504];
        for (const status of statuses) {
            let calls = 0;
            const client = new NHentaiClient({
                maxRetries: 2,
                retryBaseDelayMs: 1,
                retryMaxDelayMs: 10,
                sleep: async () => {},
                httpGet: async () => {
                    calls += 1;
                    if (calls === 1) {
                        return { status, headers: {}, body: Buffer.from('server error') };
                    }
                    return {
                        status: 200,
                        headers: {},
                        body: Buffer.from(JSON.stringify({ id: 7, username: 'ok' })),
                    };
                },
            });

            const me = await client.getMe();
            assert.equal(me.username, 'ok');
            assert.equal(calls, 2, `status ${status} should be retried once`);
        }
    });

    it('retries transient network timeout errors and succeeds', async () => {
        let calls = 0;
        const client = new NHentaiClient({
            maxRetries: 2,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 10,
            sleep: async () => {},
            httpGet: async () => {
                calls += 1;
                if (calls === 1) {
                    throw new Error(
                        'Request timed out after 30000ms: https://nhentai.net/api/v2/galleries/1',
                    );
                }
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(
                        JSON.stringify({ id: 1, media_id: '1', title: {}, pages: [] }),
                    ),
                };
            },
        });

        const gallery = await client.getGallery(1);
        assert.equal(gallery.id, 1);
        assert.equal(calls, 2);
    });

    it('throws after repeated 503 responses are exhausted', async () => {
        let calls = 0;
        const delays: number[] = [];
        const client = new NHentaiClient({
            maxRetries: 2,
            retryBaseDelayMs: 5,
            retryMaxDelayMs: 100,
            sleep: async (ms) => {
                delays.push(ms);
            },
            httpGet: async () => {
                calls += 1;
                return { status: 503, headers: {}, body: Buffer.from('unavailable') };
            },
        });

        await assert.rejects(() => client.getMe(), /HTTP 503/);
        assert.equal(calls, 3);
        assert.deepEqual(delays.length, 2);
    });

    it('throws after repeated timeout errors are exhausted', async () => {
        let calls = 0;
        const client = new NHentaiClient({
            maxRetries: 1,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 10,
            sleep: async () => {},
            httpGet: async () => {
                calls += 1;
                throw new Error('Request timed out after 30000ms');
            },
        });

        await assert.rejects(() => client.getGallery(1), /timed out/);
        assert.equal(calls, 2);
    });

    it('does not retry 401, 403, 404, or invalid JSON', async () => {
        const cases = [
            {
                name: '401',
                response: { status: 401, headers: {}, body: Buffer.from('') },
                error: UnauthorizedError,
            },
            {
                name: '403',
                response: { status: 403, headers: {}, body: Buffer.from('') },
                error: UnauthorizedError,
            },
            {
                name: '404',
                response: { status: 404, headers: {}, body: Buffer.from('') },
                error: NotFoundError,
            },
        ] as const;

        for (const c of cases) {
            let calls = 0;
            const client = new NHentaiClient({
                maxRetries: 3,
                retryBaseDelayMs: 1,
                retryMaxDelayMs: 10,
                sleep: async () => {
                    throw new Error('should not sleep');
                },
                httpGet: async () => {
                    calls += 1;
                    return c.response;
                },
            });
            await assert.rejects(() => client.getMe(), c.error);
            assert.equal(calls, 1, `${c.name} should not be retried`);
        }

        let invalidJsonCalls = 0;
        const invalidJsonClient = new NHentaiClient({
            maxRetries: 3,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 10,
            sleep: async () => {
                throw new Error('should not sleep');
            },
            httpGet: async () => {
                invalidJsonCalls += 1;
                return { status: 200, headers: {}, body: Buffer.from('{not json') };
            },
        });
        await assert.rejects(() => invalidJsonClient.getMe(), /Failed to parse JSON/);
        assert.equal(invalidJsonCalls, 1);
    });

    it('respects Retry-After seconds and HTTP-date values', () => {
        assert.equal(parseRetryAfterMs('5', 1000), 5000);
        assert.equal(parseRetryAfterMs('0', 1000), 0);
        assert.equal(parseRetryAfterMs(['2'], 1000), 2000);
        const httpDate = new Date(5000).toUTCString();
        assert.equal(parseRetryAfterMs(httpDate, 1000), 4000);
        assert.equal(parseRetryAfterMs('not-a-date', 1000), null);
    });

    it('uses Retry-After for 429 responses (capped by max delay)', async () => {
        const delays: number[] = [];
        let calls = 0;
        const client = new NHentaiClient({
            maxRetries: 2,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 1500,
            sleep: async (ms) => {
                delays.push(ms);
            },
            httpGet: async () => {
                calls += 1;
                if (calls === 1) {
                    return {
                        status: 429,
                        headers: { 'retry-after': '10' },
                        body: Buffer.from('rate limited'),
                    };
                }
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(JSON.stringify({ id: 7, username: 'u' })),
                };
            },
        });

        const me = await client.getMe();
        assert.equal(me.id, 7);
        assert.deepEqual(delays, [1500]); // 10s requested, capped to 1500ms
    });

    it('retries favorites pagination page without restarting or duplicating', async () => {
        const seenUrls: string[] = [];
        let page2Attempts = 0;
        const client = new NHentaiClient({
            maxRetries: 2,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 10,
            sleep: async () => {},
            httpGet: async (url) => {
                seenUrls.push(url);
                if (url.includes('page=1')) {
                    return {
                        status: 200,
                        headers: {},
                        body: Buffer.from(
                            JSON.stringify({ result: [{ id: 1 }, { id: 2 }], num_pages: 2 }),
                        ),
                    };
                }
                if (url.includes('page=2')) {
                    page2Attempts += 1;
                    if (page2Attempts === 1) {
                        return { status: 429, headers: {}, body: Buffer.from('slow down') };
                    }
                    return {
                        status: 200,
                        headers: {},
                        body: Buffer.from(JSON.stringify({ result: [{ id: 3 }], num_pages: 2 })),
                    };
                }
                return { status: 404, headers: {}, body: Buffer.from('') };
            },
        });

        const pages: number[][] = [];
        for await (const batch of client.fetchAllFavoriteIds({ delayMs: 0 })) {
            pages.push(batch);
        }
        assert.deepEqual(pages, [[1, 2], [3]]);
        assert.equal(page2Attempts, 2);
        // page 1 requested once, page 2 requested twice (retry), no restart from page 1
        assert.deepEqual(
            seenUrls.map((u) => new URL(u).searchParams.get('page')),
            ['1', '2', '2'],
        );
    });

    it('retries search pagination page without duplicating results', async () => {
        let page2Attempts = 0;
        const client = new NHentaiClient({
            maxRetries: 2,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 10,
            sleep: async () => {},
            httpGet: async (url) => {
                if (url.includes('page=2')) {
                    page2Attempts += 1;
                    if (page2Attempts === 1) {
                        return { status: 503, headers: {}, body: Buffer.from('busy') };
                    }
                    return {
                        status: 200,
                        headers: {},
                        body: Buffer.from(JSON.stringify({ result: [{ id: 30 }], num_pages: 2 })),
                    };
                }
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(
                        JSON.stringify({ result: [{ id: 10 }, { id: 20 }], num_pages: 2 }),
                    ),
                };
            },
        });

        const ids: number[] = [];
        for await (const batch of client.fetchSearchIds('test', { delayMs: 0 })) {
            ids.push(...batch);
        }
        assert.deepEqual(ids, [10, 20, 30]);
        assert.equal(page2Attempts, 2);
    });

    it('calculates bounded exponential backoff with jitter', () => {
        const low = calculateBackoffMs(0, 1000, 15000, () => 0);
        const mid = calculateBackoffMs(0, 1000, 15000, () => 0.5);
        const high = calculateBackoffMs(0, 1000, 15000, () => 1);
        assert.equal(low, 800);
        assert.equal(mid, 1000);
        assert.equal(high, 1200);

        const capped = calculateBackoffMs(10, 1000, 15000, () => 1);
        assert.equal(capped, 15000);
    });

    it('aborts retry backoff and pagination immediately when AbortSignal fires', async () => {
        const ac = new AbortController();
        let calls = 0;
        const client = new NHentaiClient({
            maxRetries: 3,
            retryBaseDelayMs: 5000,
            retryMaxDelayMs: 10000,
            httpGet: async (_url, opts) => {
                calls += 1;
                assert.equal(opts?.signal, ac.signal);
                setTimeout(() => ac.abort(), 10);
                return { status: 429, headers: {}, body: Buffer.from('rate limited') };
            },
        });

        const started = Date.now();
        await assert.rejects(() => client.getGallery(1, { signal: ac.signal }), isAbortError);
        assert.equal(calls, 1);
        assert.ok(Date.now() - started < 500);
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

    it('aborts mirror-rotation backoff immediately and releases limiter slot during sleep', async () => {
        const dir = await makeTmpDir();
        const ac = new AbortController();
        const seenUrls: string[] = [];

        const started = Date.now();
        const abortedRes = await downloadFile({
            url: 'https://i.nhentai.net/galleries/1/1.jpg',
            destPath: path.join(dir, '001.jpg'),
            limiter: new ConcurrencyLimiter(1),
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            backoffBaseMs: 5000,
            signal: ac.signal,
            downloader: async (url) => {
                seenUrls.push(url);
                setTimeout(() => ac.abort(), 10);
                return { status: 'retry', bytes: 0 };
            },
        });

        assert.equal(abortedRes.ok, false);
        assert.deepEqual(seenUrls, ['https://i.nhentai.net/galleries/1/1.jpg']);
        assert.ok(Date.now() - started < 500);

        const sharedLimiter = new ConcurrencyLimiter(1);
        const events: string[] = [];

        const p1 = downloadFile({
            url: 'https://i.nhentai.net/galleries/1/2.jpg',
            destPath: path.join(dir, '002.jpg'),
            limiter: sharedLimiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            backoffBaseMs: 60,
            downloader: async (url, destPath) => {
                events.push(`p1:${new URL(url).host}`);
                if (url.includes('i.nhentai.net')) {
                    return { status: 'retry', bytes: 0 };
                }
                await fs.writeFile(destPath, 'p1-ok');
                return { status: 'ok', bytes: 5 };
            },
        });

        await new Promise((r) => setTimeout(r, 15));

        const p2 = downloadFile({
            url: 'https://i.nhentai.net/galleries/1/3.jpg',
            destPath: path.join(dir, '003.jpg'),
            limiter: sharedLimiter,
            mirrors: ['i.nhentai.net', 'i2.nhentai.net'],
            backoffBaseMs: 60,
            downloader: async (url, destPath) => {
                events.push(`p2:${new URL(url).host}`);
                await fs.writeFile(destPath, 'p2-ok');
                return { status: 'ok', bytes: 5 };
            },
        });

        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
        assert.deepEqual(events, ['p1:i.nhentai.net', 'p2:i.nhentai.net', 'p1:i2.nhentai.net']);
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

describe('Interactive favorites configuration', () => {
    it('passes folder naming, concurrency, full sync, and saved credentials', async () => {
        const prompts = new ScriptedPromptAdapter({
            select: ['saved', 'code'],
            text: ['./downloads', '12'],
            confirm: [true, false],
            multiselect: [['image']],
        });

        const config = await promptFavoritesConfig(
            INTERACTIVE_STATE,
            { token: 'saved-token', apiKey: 'saved-key' },
            prompts,
        );

        assert.equal(config.mode, 'download_favorites');
        assert.equal(config.folderName, 'code');
        assert.equal(config.concurrency, 12);
        assert.equal(config.fullSync, true);
        assert.equal(config.token, 'saved-token');
        assert.equal(config.apiKey, 'saved-key');
        assert.equal(config.serve, false);
        assert.equal(config.port, DEFAULT_WEB_PORT);
        assert.equal(config.expose, false);
        assert.equal(config.pin, undefined);
        assert.equal(prompts.confirmOptions.length, 2);
        assert.equal(prompts.textOptions.length, 2);
        assert.equal(prompts.passwordOptions.length, 0);
    });

    it('rejects invalid concurrency values', async () => {
        const prompts = new ScriptedPromptAdapter({
            select: ['saved', 'both'],
            text: ['./downloads', '5'],
            confirm: [false, false],
            multiselect: [['image']],
        });

        await promptFavoritesConfig(INTERACTIVE_STATE, { token: 'saved-token' }, prompts);

        const concurrencyPrompt = prompts.textOptions.find(
            (options) => options.message === 'Concurrent page downloads',
        );
        assert.ok(concurrencyPrompt);
        const validate = concurrencyPrompt.validate;
        assert.equal(typeof validate, 'function');
        if (typeof validate !== 'function') return;

        for (const invalid of ['0', '-1', '1.5', 'abc']) {
            assert.ok(validate(invalid), `expected ${invalid} to be rejected`);
        }
        assert.equal(validate('3'), undefined);
    });

    it('uses an entered API key without populating the access token', async () => {
        const prompts = new ScriptedPromptAdapter({
            select: ['apiKey', 'both'],
            password: ['entered-api-key'],
            text: ['./downloads', '5'],
            confirm: [false, false],
            multiselect: [['image']],
        });

        const config = await promptFavoritesConfig(
            INTERACTIVE_STATE,
            { token: 'saved-token' },
            prompts,
        );

        assert.equal(config.apiKey, 'entered-api-key');
        assert.equal(config.token, undefined);
        assert.equal(prompts.passwordOptions[0].message, 'nhentai API key');
    });

    it('uses an entered access token without populating the API key', async () => {
        const prompts = new ScriptedPromptAdapter({
            select: ['token', 'both'],
            password: ['entered-token'],
            text: ['./downloads', '5'],
            confirm: [false, false],
            multiselect: [['image']],
        });

        const config = await promptFavoritesConfig(
            INTERACTIVE_STATE,
            { apiKey: 'saved-key' },
            prompts,
        );

        assert.equal(config.token, 'entered-token');
        assert.equal(config.apiKey, undefined);
        assert.equal(prompts.passwordOptions[0].message, 'nhentai access_token');
    });

    it('passes web reader port, LAN exposure, and PIN settings', async () => {
        const prompts = new ScriptedPromptAdapter({
            select: ['saved', 'both'],
            password: ['4321'],
            text: ['./downloads', '5', '8080'],
            confirm: [false, true, true],
            multiselect: [['image']],
        });

        const config = await promptFavoritesConfig(
            INTERACTIVE_STATE,
            { token: 'saved-token' },
            prompts,
        );

        assert.equal(config.serve, true);
        assert.equal(config.port, 8080);
        assert.equal(config.expose, true);
        assert.equal(config.pin, '4321');
    });
});

describe('Interactive web reader configuration', () => {
    it('configures a custom port when the web reader is enabled', async () => {
        const prompts = new ScriptedPromptAdapter({
            confirm: [true, false],
            text: ['8080'],
        });

        const web = await promptWebReaderOptions(prompts);

        assert.deepEqual(web, {
            serve: true,
            port: 8080,
            expose: false,
            pin: undefined,
        });
    });

    it('passes LAN exposure and an optional PIN', async () => {
        const prompts = new ScriptedPromptAdapter({
            confirm: [true, true],
            text: ['9000'],
            password: ['2468'],
        });

        const web = await promptWebReaderOptions(prompts);

        assert.deepEqual(web, {
            serve: true,
            port: 9000,
            expose: true,
            pin: '2468',
        });
    });

    it('skips port, LAN, and PIN prompts when the web reader is disabled', async () => {
        const prompts = new ScriptedPromptAdapter({ confirm: [false] });

        const web = await promptWebReaderOptions(prompts);

        assert.deepEqual(web, {
            serve: false,
            port: DEFAULT_WEB_PORT,
            expose: false,
        });
        assert.equal(prompts.confirmOptions.length, 1);
        assert.equal(prompts.textOptions.length, 0);
        assert.equal(prompts.passwordOptions.length, 0);
    });

    it('rejects invalid ports', async () => {
        const prompts = new ScriptedPromptAdapter({
            confirm: [true, false],
            text: ['8080'],
        });

        await promptWebReaderOptions(prompts);

        const portPrompt = prompts.textOptions[0];
        const validate = portPrompt.validate;
        assert.equal(typeof validate, 'function');
        if (typeof validate !== 'function') return;

        for (const invalid of ['0', '65536', '1.5', 'abc']) {
            assert.ok(validate(invalid), `expected ${invalid} to be rejected`);
        }
        assert.equal(validate('1'), undefined);
        assert.equal(validate('65535'), undefined);
    });
});

describe('Interactive summary security', () => {
    it('shows new favorites options without leaking credentials or PINs', () => {
        const card = formatSummaryCard({
            mode: 'download_favorites',
            output: './downloads',
            folderName: 'code',
            formats: ['pdf', 'cbz'],
            flat: true,
            concurrency: 8,
            fullSync: true,
            saveInfo: true,
            token: 'super-secret-token',
            apiKey: 'super-secret-key',
            serve: true,
            port: 8080,
            expose: true,
            pin: 'super-secret-pin',
        });

        assert.ok(card.includes('Naming'));
        assert.ok(card.includes('Full Sync'));
        assert.ok(card.includes('8080'));
        assert.ok(card.includes('LAN Expose'));
        assert.ok(card.includes('Protected'));
        assert.ok(!card.includes('super-secret-token'));
        assert.ok(!card.includes('super-secret-key'));
        assert.ok(!card.includes('super-secret-pin'));
    });

    it('shows web reader settings for search and download modes', () => {
        const searchCard = formatSummaryCard({
            mode: 'download_search',
            searchQuery: 'tag:example',
            searchSort: 'date',
            output: './downloads',
            folderName: 'both',
            formats: ['image'],
            flat: false,
            concurrency: 5,
            saveInfo: true,
            serve: true,
            port: 9000,
            expose: false,
        });
        const downloadCard = formatSummaryCard({
            mode: 'download_file',
            input: '177013',
            output: './downloads',
            folderName: 'both',
            formats: ['image'],
            flat: false,
            concurrency: 5,
            saveInfo: true,
            serve: true,
            port: 9001,
            expose: false,
        });

        assert.ok(searchCard.includes('9000'));
        assert.ok(downloadCard.includes('9001'));
        assert.ok(!searchCard.includes('Protected'));
        assert.ok(!downloadCard.includes('Protected'));
    });
});

describe('AttachableProgress and TerminalKeyListener', () => {
    it('buffers logs while detached, caps at 200, and replays recent lines on attach', () => {
        const logs: string[] = [];
        let starts = 0;
        let stops = 0;
        let lastBatch: [number, number] = [0, 0];
        let lastGallery: [string, number, number] | null = null;

        const inner: ProgressSink = {
            start: () => {
                starts += 1;
            },
            stop: () => {
                stops += 1;
            },
            setBatchProgress: (done, total) => {
                lastBatch = [done, total];
            },
            setGalleryProgress: (label, done, total) => {
                lastGallery = [label, done, total];
            },
            clearGalleryProgress: () => {
                lastGallery = null;
            },
            logLine: (line) => {
                logs.push(line);
            },
        };

        const progress = new AttachableProgress(inner);
        progress.start();
        assert.equal(starts, 1);

        progress.detach();
        assert.equal(stops, 1);
        assert.equal(progress.attached, false);

        for (let i = 1; i <= 205; i += 1) {
            progress.logLine(`line-${i}`);
        }
        progress.setBatchProgress(3, 10);
        progress.setGalleryProgress('[177013] Demo', 4, 20, '1.0 MB/s');

        assert.equal(logs.length, 0);
        assert.equal(progress.bufferedLogs.length, 200);
        assert.equal(progress.bufferedLogs[0], 'line-6');

        progress.attach(3);
        assert.equal(progress.attached, true);
        assert.equal(starts, 2);
        assert.deepEqual(logs, ['line-203', 'line-204', 'line-205']);
        assert.deepEqual(lastBatch, [3, 10]);
        assert.deepEqual(lastGallery, ['[177013] Demo', 4, 20]);
    });

    it('handles m, Escape, w, and Ctrl+C keypresses and restores raw mode', async () => {
        const stdin = new PassThrough() as PassThrough & {
            isTTY?: boolean;
            isRaw?: boolean;
            setRawMode?: (mode: boolean) => void;
        };
        stdin.isTTY = true;
        stdin.isRaw = false;
        const rawModes: boolean[] = [];
        stdin.setRawMode = (mode) => {
            stdin.isRaw = mode;
            rawModes.push(mode);
        };

        const received: KeypressEvent[] = [];
        const listener = new TerminalKeyListener((k) => received.push(k), stdin, 10);
        listener.start();
        assert.deepEqual(rawModes, [true]);

        stdin.write('m');
        stdin.write('w');
        stdin.write('\x1b');
        await new Promise((r) => setTimeout(r, 25));
        stdin.write('\x03');

        assert.equal(received[0].name, 'm');
        assert.equal(received[1].name, 'w');
        assert.equal(received[2].name, 'escape');
        assert.equal(received[3].ctrl, true);
        assert.equal(received[3].name, 'c');

        listener.stop();
        assert.deepEqual(rawModes, [true, false]);
    });

    it('suppresses batch summary when progress is detached mid-run', async () => {
        const dir = await makeTmpDir();
        const gDir = path.join(dir, '[101] Cached');
        await fs.mkdir(gDir, { recursive: true });
        await fs.writeFile(path.join(gDir, 'info.json'), JSON.stringify({ id: 101, pages: 1 }));
        await fs.writeFile(path.join(gDir, '001.jpg'), 'img');

        const progress = new AttachableProgress({
            start() {},
            stop() {},
            setBatchProgress() {},
            setGalleryProgress() {},
            clearGalleryProgress() {},
            logLine() {},
        });

        const logs: string[] = [];
        const origLog = console.log;
        console.log = (...args: unknown[]) => {
            logs.push(args.map(String).join(' '));
        };

        try {
            progress.detach();
            await downloadCodesList(
                [101],
                {
                    mode: 'download_file',
                    output: dir,
                    folderName: 'both',
                    formats: ['image'],
                    flat: false,
                    concurrency: 1,
                    saveInfo: true,
                },
                undefined,
                {
                    progress,
                    manageWebServer: false,
                    manageSigInt: false,
                    suppressSummary: () => !progress.attached,
                },
            );
        } finally {
            console.log = origLog;
        }

        assert.equal(
            logs.some((line) => line.includes('Summary') || line.includes('Total queued')),
            false,
        );
    });

    it('suppresses SpinnerStatus stdout writes when progress is detached', async () => {
        const progress = new AttachableProgress({
            start() {},
            stop() {},
            setBatchProgress() {},
            setGalleryProgress() {},
            clearGalleryProgress() {},
            logLine() {},
        });

        const writes: string[] = [];
        const stream = {
            write: (chunk: string) => {
                writes.push(chunk);
                return true;
            },
        };

        progress.detach();
        const detachedNonTty = new SpinnerStatus('Connecting...', {
            isAttached: () => progress.attached,
            isTty: false,
            stream,
        });
        detachedNonTty.stop();
        assert.equal(writes.length, 0);

        const detachedTty = new SpinnerStatus('Connecting...', {
            isAttached: () => progress.attached,
            isTty: true,
            stream,
        });
        await new Promise((r) => setTimeout(r, 110));
        detachedTty.stop();
        assert.equal(writes.length, 0);

        progress.attach();
        const attachedTty = new SpinnerStatus('Connecting...', {
            isAttached: () => progress.attached,
            isTty: true,
            stream,
        });
        progress.setActiveSpinner(attachedTty);
        await new Promise((r) => setTimeout(r, 110));
        progress.detach();
        const countAfterDetach = writes.length;
        assert.ok(countAfterDetach >= 2);
        assert.equal(writes[countAfterDetach - 1], '\r\x1b[2K');

        await new Promise((r) => setTimeout(r, 110));
        attachedTty.stop();
        assert.equal(writes.length, countAfterDetach);
    });

    it('does not repeat lines already shown while attached or on previous re-attach', () => {
        const logs: string[] = [];
        const inner: ProgressSink = {
            start() {},
            stop() {},
            setBatchProgress() {},
            setGalleryProgress() {},
            clearGalleryProgress() {},
            logLine: (line) => {
                logs.push(line);
            },
        };

        const progress = new AttachableProgress(inner);
        progress.start();

        // Lines logged while attached appear once and are not buffered
        progress.logLine('attached-1');
        progress.logLine('attached-2');
        assert.deepEqual(logs, ['attached-1', 'attached-2']);
        assert.equal(progress.bufferedLogs.length, 0);

        // Detaching and re-attaching with no new logs replays nothing
        progress.detach();
        progress.attach();
        assert.deepEqual(logs, ['attached-1', 'attached-2']);

        // Lines logged while detached replay once on attach, not again on a second cycle
        progress.detach();
        progress.logLine('detached-1');
        progress.attach();
        assert.deepEqual(logs, ['attached-1', 'attached-2', 'detached-1']);

        progress.detach();
        progress.attach();
        assert.deepEqual(logs, ['attached-1', 'attached-2', 'detached-1']);
    });
});

describe('Interactive session menu navigation', () => {
    it('returns to menu from serve with Esc, re-enters View Web UI status, returns with Esc again, then stops', async () => {
        const stdin = new PassThrough();
        let webClosed = false;
        let webStarts = 0;

        const prompts = new ScriptedPromptAdapter({
            select: ['serve', 'view_serve', 'stop_serve', 'exit'],
            text: ['./downloads', '17013'],
            confirm: [false, true],
        });

        const origSelect = prompts.select.bind(prompts);
        let selectCount = 0;
        prompts.select = async (opts) => {
            selectCount += 1;
            const res = await origSelect(opts);
            if (selectCount === 1 || selectCount === 2) {
                setTimeout(() => stdin.write('\x1b'), 20);
            }
            return res;
        };

        await runInteractiveSession({
            prompts,
            stdin,
            startWeb: async (opts) => {
                webStarts += 1;
                return {
                    server: {} as never,
                    library: {
                        outputDir: opts.outputDir,
                        entries: new Map(),
                        rescan: () => {},
                    } as never,
                    notifyLibraryUpdated: () => {},
                    close: async () => {
                        webClosed = true;
                    },
                };
            },
            startDownloadJob: () => {
                throw new Error('not expected');
            },
            runExportFavorites: async () => {},
        });

        assert.equal(webStarts, 1);
        assert.equal(webClosed, true);
    });

    it('detaches download to menu with m, toggles Web UI with w, and re-attaches', async () => {
        const stdin = new PassThrough();
        let webStarts = 0;
        let webClosed = false;
        let finishJob!: () => void;

        const prompts = new ScriptedPromptAdapter({
            select: ['download_file', 'both', 'view_download', 'exit'],
            text: ['177013', './downloads', '5'],
            confirm: [false, true],
            multiselect: [['image']],
        });

        const origSelect = prompts.select.bind(prompts);
        let menuCount = 0;
        prompts.select = async (opts) => {
            if (opts.message === 'Select mode') {
                menuCount += 1;
            }
            const res = await origSelect(opts);
            if (opts.message === 'Select mode' && menuCount === 1) {
                // While attached to download: toggle Web UI on ('w'), then return to menu ('m')
                setTimeout(() => {
                    stdin.write('w');
                    setTimeout(() => stdin.write('m'), 20);
                }, 20);
            } else if (opts.message === 'Select mode' && menuCount === 2) {
                // After re-attaching via view_download, finish the job
                setTimeout(() => finishJob(), 20);
            }
            return res;
        };

        await runInteractiveSession({
            prompts,
            stdin,
            startWeb: async (opts) => {
                webStarts += 1;
                return {
                    server: {} as never,
                    library: {
                        outputDir: opts.outputDir,
                        entries: new Map(),
                        rescan: () => {},
                    } as never,
                    notifyLibraryUpdated: () => {},
                    close: async () => {
                        webClosed = true;
                    },
                };
            },
            startDownloadJob: (config, _getWeb, onFinished) => {
                const progress = new AttachableProgress(
                    new ResizeAwareProgress(undefined, 150, false),
                );
                const job: DownloadJob = {
                    config,
                    progress,
                    abortController: new AbortController(),
                    phase: 'downloading',
                    done: 0,
                    total: 1,
                    succeeded: 0,
                    skipped: 0,
                    failed: [],
                    interrupted: false,
                    promise: Promise.resolve(),
                    notAttempted: [],
                };
                job.promise = new Promise<void>((resolve) => {
                    finishJob = () => {
                        job.done = 1;
                        job.succeeded = 1;
                        job.phase = 'finished';
                        onFinished?.(job);
                        resolve();
                    };
                });
                return job;
            },
            runExportFavorites: async () => {},
        });

        assert.equal(webStarts, 1);
        assert.equal(webClosed, true);
    });

    it('updates View active download label live while waiting in menu', async () => {
        const stdin = new PassThrough();
        let finishJob!: () => void;
        let observedUpdatedLabel = '';
        let activeMenuValues: string[] = [];

        const prompts = new ScriptedPromptAdapter({
            select: ['download_file', 'both', 'view_download', 'exit'],
            text: ['177013', './downloads', '5'],
            confirm: [false, true],
            multiselect: [['image']],
        });

        const origSelect = prompts.select.bind(prompts);
        let menuCount = 0;
        let activeJob: DownloadJob | null = null;
        prompts.select = async (opts) => {
            if (opts.message === 'Select mode') {
                menuCount += 1;
                if (menuCount === 2) {
                    activeMenuValues = opts.options.map((o) => (o as { value: string }).value);
                    const viewOpt = opts.options.find(
                        (o) => (o as { value: string }).value === 'view_download',
                    ) as { label?: string } | undefined;
                    if (activeJob) {
                        activeJob.done = 2;
                        activeJob.total = 5;
                    }
                    await new Promise((r) => setTimeout(r, 300));
                    observedUpdatedLabel = viewOpt?.label ?? '';
                    const res = await origSelect(opts);
                    setTimeout(() => finishJob(), 20);
                    return res;
                }
            }
            const res = await origSelect(opts);
            if (opts.message === 'Select mode' && menuCount === 1) {
                setTimeout(() => stdin.write('m'), 20);
            }
            return res;
        };

        await runInteractiveSession({
            prompts,
            stdin,
            startWeb: async () => ({
                server: {} as never,
                library: {
                    outputDir: './downloads',
                    entries: new Map(),
                    rescan: () => {},
                } as never,
                notifyLibraryUpdated: () => {},
                close: async () => {},
            }),
            startDownloadJob: (config, _getWeb, onFinished) => {
                const progress = new AttachableProgress(
                    new ResizeAwareProgress(undefined, 150, false),
                );
                const job: DownloadJob = {
                    config,
                    progress,
                    abortController: new AbortController(),
                    phase: 'downloading',
                    done: 0,
                    total: 5,
                    succeeded: 0,
                    skipped: 0,
                    failed: [],
                    interrupted: false,
                    promise: Promise.resolve(),
                    notAttempted: [],
                };
                activeJob = job;
                job.promise = new Promise<void>((resolve) => {
                    finishJob = () => {
                        job.done = 5;
                        job.succeeded = 5;
                        job.phase = 'finished';
                        onFinished?.(job);
                        resolve();
                    };
                });
                return job;
            },
            runExportFavorites: async () => {},
        });

        assert.equal(observedUpdatedLabel, 'View active download [2/5]');
        assert.ok(!activeMenuValues.includes('download_file'));
        assert.ok(!activeMenuValues.includes('download_search'));
        assert.ok(!activeMenuValues.includes('download_favorites'));
        assert.ok(!activeMenuValues.includes('repeat_last'));
        assert.ok(activeMenuValues.includes('serve'));
        assert.ok(activeMenuValues.includes('view_download'));
        assert.ok(activeMenuValues.includes('cancel_download'));
    });

    it('resolves watchServeView and returns to menu even if webServer.close() rejects', async () => {
        const stdin = new PassThrough();
        let closeAttempts = 0;

        const session: InteractiveSession = {
            activeDownload: null,
            webServer: {
                server: {} as never,
                library: {
                    outputDir: './downloads',
                    entries: new Map(),
                    rescan: () => 0,
                } as never,
                notifyLibraryUpdated: () => {},
                close: async () => {
                    closeAttempts += 1;
                    throw new Error('Server is not running');
                },
            },
            webConfig: {
                outputDir: './downloads',
                port: 17013,
                expose: false,
            },
            lastCompletedNotice: null,
        };

        const viewPromise = watchServeView(session, stdin, false);
        setTimeout(() => stdin.write('q'), 15);
        await viewPromise;

        assert.equal(closeAttempts, 1);
        assert.equal(session.webServer, null);
    });
});

describe('Failed codes persistence and merging', () => {
    it('writes failed_codes.txt inside outputDir, merges across runs, and prunes resolved codes', async () => {
        const outDir = await makeTmpDir();
        const failedPath = path.join(outDir, 'failed_codes.txt');

        // Pre-seed a locally completed gallery (101) so it resolves on retry
        const g101 = path.join(outDir, '[101] Completed');
        await fs.mkdir(g101, { recursive: true });
        await fs.writeFile(path.join(g101, 'info.json'), JSON.stringify({ id: 101, pages: 1 }));
        await fs.writeFile(path.join(g101, '001.jpg'), 'img');

        // Seed an earlier failure list with 101 and 202
        const firstWritten = await mergeFailedCodes(outDir, [101, 202]);
        assert.equal(firstWritten, failedPath);
        assert.equal(await fs.readFile(failedPath, 'utf8'), '101\n202\n');

        // Run a batch where 101 skips (resolved) and 303 fails with 404
        const mockClient = new NHentaiClient({
            maxRetries: 0,
            httpGet: async () => ({ status: 404, headers: {}, body: Buffer.from('') }),
        });

        const res = await downloadCodesList(
            [101, 303],
            {
                mode: 'download_file',
                output: outDir,
                folderName: 'both',
                formats: ['image'],
                flat: false,
                concurrency: 1,
                saveInfo: true,
            },
            undefined,
            {
                client: mockClient,
                manageWebServer: false,
                manageSigInt: false,
                suppressSummary: true,
            },
        );

        assert.equal(res.failedFile, failedPath);
        // 101 was resolved, 202 remained from prior run, 303 was added once
        assert.equal(await fs.readFile(failedPath, 'utf8'), '202\n303\n');

        // Resolving all remaining failed codes removes failed_codes.txt
        const afterAllResolved = await mergeFailedCodes(outDir, [], [202, 303]);
        assert.equal(afterAllResolved, undefined);
        assert.equal(fsSync.existsSync(failedPath), false);
    });

    it('tracks unattempted codes separately on abort without writing them to failed_codes.txt', async () => {
        const outDir = await makeTmpDir();
        const ac = new AbortController();

        const g101 = path.join(outDir, '[101] First');
        await fs.mkdir(g101, { recursive: true });
        await fs.writeFile(path.join(g101, 'info.json'), JSON.stringify({ id: 101, pages: 1 }));
        await fs.writeFile(path.join(g101, '001.jpg'), 'img');

        const logs: string[] = [];
        const origLog = console.log;
        console.log = (...args: unknown[]) => {
            logs.push(args.map(String).join(' '));
        };

        try {
            const res = await downloadCodesList(
                [101, 202, 303],
                {
                    mode: 'download_file',
                    output: outDir,
                    folderName: 'both',
                    formats: ['image'],
                    flat: false,
                    concurrency: 1,
                    saveInfo: true,
                },
                undefined,
                {
                    signal: ac.signal,
                    manageWebServer: false,
                    manageSigInt: false,
                    onProgressUpdate: (stats) => {
                        if (stats.done === 1) {
                            ac.abort();
                        }
                    },
                },
            );

            assert.equal(res.interrupted, true);
            assert.equal(res.succeeded, 1);
            assert.deepEqual(res.failed, []);
            assert.deepEqual(res.notAttempted, [202, 303]);
            assert.equal(res.failedFile, undefined);
            assert.equal(fsSync.existsSync(path.join(outDir, 'failed_codes.txt')), false);
            assert.equal(
                logs.some((l) => l.includes('Not attempted') && l.includes('2')),
                true,
            );
            assert.equal(
                logs.some((l) => l.includes('Failed')),
                false,
            );
        } finally {
            console.log = origLog;
        }
    });

    it('isolates per-gallery filesystem errors so remaining batch items still succeed', async () => {
        const root = await makeTmpDir();
        const blockedOutput = path.join(root, 'not-a-directory');
        await fs.writeFile(blockedOutput, 'file-blocking-mkdir');

        const mockClient = new NHentaiClient({
            maxRetries: 0,
            httpGet: async () => ({
                status: 200,
                headers: {},
                body: Buffer.from(
                    JSON.stringify({
                        id: 101,
                        media_id: '555',
                        title: { english: 'Blocked', japanese: '', pretty: 'Blocked' },
                        pages: [],
                        tags: [],
                        num_pages: 0,
                    }),
                ),
            }),
        });

        const singleRes = await downloadGallery({
            galleryId: 101,
            outputDir: blockedOutput,
            client: mockClient,
        });
        assert.equal(singleRes.ok, false);
        assert.match(singleRes.message, /Filesystem\/export error/);

        // Within a batch, one gallery failing with a filesystem error does not abort subsequent items
        const batchDir = await makeTmpDir();
        // Pre-create a regular file with the exact folder name of gallery 101 to trigger EEXIST/ENOTDIR
        await fs.writeFile(path.join(batchDir, '[101] Blocked'), 'blocking-file');

        const g202 = path.join(batchDir, '[202] Second');
        await fs.mkdir(g202, { recursive: true });
        await fs.writeFile(path.join(g202, 'info.json'), JSON.stringify({ id: 202, pages: 1 }));
        await fs.writeFile(path.join(g202, '001.jpg'), 'img');

        const batchRes = await downloadCodesList(
            [101, 202],
            {
                mode: 'download_file',
                output: batchDir,
                folderName: 'both',
                formats: ['image'],
                flat: false,
                concurrency: 1,
                saveInfo: true,
            },
            undefined,
            {
                client: mockClient,
                manageWebServer: false,
                manageSigInt: false,
                suppressSummary: true,
            },
        );

        assert.deepEqual(batchRes.failed, [101]);
        assert.equal(batchRes.succeeded, 1);
        assert.equal(await fs.readFile(path.join(batchDir, 'failed_codes.txt'), 'utf8'), '101\n');
    });
});
