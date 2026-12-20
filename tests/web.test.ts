import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildCbzFromImages } from '@nh-dl/core';
import { encode as encodePng } from 'fast-png';
import { PDFDocument } from 'pdf-lib';
import { LibraryIndex } from '../packages/nh-dl/src/web/library.js';
import {
    createWebServer,
    isLoopbackAddress,
    timingSafeMatch,
} from '../packages/nh-dl/src/web/server.js';
import { loadWebState, updateWebState } from '../packages/nh-dl/src/web/state.js';

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTmpDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-web-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (activeServers.length > 0) {
        const srv = activeServers.pop();
        if (srv) {
            await new Promise<void>((resolve) => srv.close(() => resolve()));
        }
    }
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
});

describe('LibraryIndex and WebReaderState', () => {
    it('indexes info.json galleries, missing-info fallback, duplicate keys, and flat PDFs', async () => {
        const dir = await makeTmpDir();

        const g1 = path.join(dir, '[101] First');
        await fs.mkdir(g1);
        await fs.writeFile(
            path.join(g1, 'info.json'),
            JSON.stringify({ id: 101, title: { pretty: 'First Pretty' }, tags: ['tag1'] }),
        );
        await fs.writeFile(path.join(g1, 'cover.jpg'), 'cover');
        await fs.writeFile(path.join(g1, '001.jpg'), 'page1');

        const g2 = path.join(dir, '[101] Duplicate');
        await fs.mkdir(g2);
        await fs.writeFile(path.join(g2, '001.png'), 'page1');

        await fs.writeFile(
            path.join(dir, '[999] Flat.pdf'),
            '%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n',
        );
        await fs.writeFile(path.join(dir, '[999] Flat.jpg'), 'flat-cover');

        const incomplete = path.join(dir, '[888] Incomplete');
        await fs.mkdir(incomplete);
        await fs.writeFile(
            path.join(incomplete, 'info.json'),
            JSON.stringify({ id: 888, pages: 5 }),
        );
        await fs.writeFile(path.join(incomplete, '001.jpg'), 'page1');

        const lib = new LibraryIndex(dir);
        const summaries = lib.listSummaries();
        assert.equal(summaries.length, 3);
        assert.equal(lib.get('888'), undefined);
        assert.ok(lib.get('101'));
        assert.ok(lib.get('101-2'));
        assert.ok(lib.get('999'));
        assert.equal(lib.get('101')?.displayTitle, 'Duplicate');
        assert.equal(lib.get('101-2')?.displayTitle, 'First Pretty');
        assert.equal(lib.get('999')?.pageCount, 2);
        assert.equal(lib.get('999')?.coverName, '[999] Flat.jpg');
    });

    it('recovers from corrupt state and updates bookmarks, progress, and starred history', async () => {
        const dir = await makeTmpDir();
        const statePath = path.join(dir, '.nh_dl_web.json');
        await fs.writeFile(statePath, 'corrupt', 'utf8');

        assert.equal(loadWebState(statePath).bookmarks.length, 0);

        const s1 = await updateWebState(
            {
                toggle_bookmark: '101',
                progress: { '101': { page: 7 } },
                add_search: 'tag:vanilla',
                toggle_star_search: 'tag:vanilla',
            },
            statePath,
        );

        assert.deepEqual(s1.bookmarks, ['101']);
        assert.equal(s1.progress['101']?.page, 7);
        assert.equal(s1.search_history[0]?.starred, true);
    });

    it('caches unchanged LibraryIndex entries across rescans and invalidates modified items', async () => {
        const dir = await makeTmpDir();
        const tmpImgs = path.join(dir, '_tmp_imgs');
        await fs.mkdir(tmpImgs);
        const p1 = path.join(tmpImgs, '001.jpg');
        await fs.writeFile(p1, 'cbz-page-1');

        const cbzPath = path.join(dir, '[202] Cached Archive.cbz');
        await buildCbzFromImages([p1], cbzPath);
        await fs.rm(tmpImgs, { recursive: true, force: true });

        const g1 = path.join(dir, '[101] Cached Folder');
        await fs.mkdir(g1);
        await fs.writeFile(
            path.join(g1, 'info.json'),
            JSON.stringify({ id: 101, title: { pretty: 'Original Title' } }),
        );
        await fs.writeFile(path.join(g1, '001.jpg'), 'page1');

        const lib = new LibraryIndex(dir);
        assert.equal(lib.lastRescanStats.scanned, 2);
        assert.equal(lib.lastRescanStats.cached, 0);

        // Second rescan with no disk changes reuses both cached entries
        lib.rescan();
        assert.equal(lib.lastRescanStats.scanned, 0);
        assert.equal(lib.lastRescanStats.cached, 2);
        assert.equal(lib.get('101')?.displayTitle, 'Original Title');
        assert.equal(lib.get('202')?.pageCount, 1);

        // Updating info.json invalidates only the modified folder
        const nextMtime = new Date(Date.now() + 5000);
        await fs.writeFile(
            path.join(g1, 'info.json'),
            JSON.stringify({ id: 101, title: { pretty: 'Updated Title' } }),
        );
        await fs.utimes(path.join(g1, 'info.json'), nextMtime, nextMtime);

        lib.rescan();
        assert.equal(lib.lastRescanStats.scanned, 1);
        assert.equal(lib.lastRescanStats.cached, 1);
        assert.equal(lib.get('101')?.displayTitle, 'Updated Title');

        // Deleting a gallery prunes it from the index and cache
        await fs.rm(g1, { recursive: true, force: true });
        lib.rescan();
        assert.equal(lib.lastRescanStats.scanned, 0);
        assert.equal(lib.lastRescanStats.cached, 1);
        assert.equal(lib.get('101'), undefined);
    });
});

describe('Web server HTTP API and security', () => {
    it('serves SPA, gallery APIs, state updates, media files, and rejects path traversal', async () => {
        const root = await makeTmpDir();
        const downloadsDir = path.join(root, 'downloads');
        const g1 = path.join(downloadsDir, '[555] Demo');
        await fs.mkdir(g1, { recursive: true });
        await fs.writeFile(path.join(g1, 'info.json'), JSON.stringify({ id: 555 }));
        await fs.writeFile(path.join(g1, '001.jpg'), 'jpeg-bytes');
        await fs.writeFile(path.join(root, 'secret.txt'), 'top-secret');

        const statePath = path.join(root, '.nh_dl_web.json');
        const { server } = createWebServer({ outputDir: downloadsDir, statePath });
        activeServers.push(server);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;

        const indexRes = await fetch(`${base}/`);
        assert.equal(indexRes.status, 200);
        assert.ok((await indexRes.text()).includes('html'));

        const staticRes = await fetch(`${base}/static/app.js`);
        assert.equal(staticRes.status, 200);

        const listRes = await fetch(`${base}/api/galleries`);
        assert.equal(listRes.status, 200);
        const listJson = (await listRes.json()) as { galleries: Array<{ key: string }> };
        assert.equal(listJson.galleries.length, 1);
        assert.equal(listJson.galleries[0]?.key, '555');

        const detailRes = await fetch(`${base}/api/galleries/555`);
        assert.equal(detailRes.status, 200);

        const mediaRes = await fetch(`${base}/media/555/001.jpg`);
        assert.equal(mediaRes.status, 200);
        assert.equal(await mediaRes.text(), 'jpeg-bytes');

        const patchRes = await fetch(`${base}/api/state`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ toggle_bookmark: '555' }),
        });
        assert.equal(patchRes.status, 200);
        const patched = (await patchRes.json()) as { bookmarks: string[] };
        assert.deepEqual(patched.bookmarks, ['555']);

        // Path traversal attempts must be rejected
        const trav1 = await fetch(`${base}/media/555/..%2F..%2Fsecret.txt`);
        assert.ok(trav1.status === 403 || trav1.status === 404);

        const trav2 = await fetch(`${base}/static/..%2Fserver.js`);
        assert.ok(trav2.status === 403 || trav2.status === 404);

        const missing = await fetch(`${base}/api/galleries/does-not-exist`);
        assert.equal(missing.status, 404);
    });

    it('indexes flat CBZ archives with ComicInfo.xml metadata and streams pages', async () => {
        const root = await makeTmpDir();
        const downloadsDir = path.join(root, 'downloads');
        const tmpImgs = path.join(root, 'imgs');
        await fs.mkdir(downloadsDir, { recursive: true });
        await fs.mkdir(tmpImgs, { recursive: true });

        const p1 = path.join(tmpImgs, '001.jpg');
        const p2 = path.join(tmpImgs, '002.png');
        await fs.writeFile(p1, 'cbz-page-1');
        await fs.writeFile(p2, 'cbz-page-2');

        const cbzPath = path.join(downloadsDir, '[777] Archive Demo.cbz');
        await buildCbzFromImages([p1, p2], cbzPath, {
            id: 777,
            media_id: '123',
            title: { english: 'Archive Demo', japanese: '', pretty: 'Archive Demo' },
            artists: ['Artist A'],
            parodies: ['Original'],
            characters: [],
            groups: [],
            languages: ['english'],
            categories: ['doujinshi'],
            tags: ['tag-x'],
            pages: 2,
            cover: 'cover.jpg',
            downloaded_at: '2026-12-06T00:00:00.000Z',
        });

        const { server } = createWebServer({
            outputDir: downloadsDir,
            statePath: path.join(root, '.nh_dl_web.json'),
        });
        activeServers.push(server);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;

        const detailRes = await fetch(`${base}/api/galleries/777`);
        assert.equal(detailRes.status, 200);
        const detail = (await detailRes.json()) as {
            display_title: string;
            artists: string[];
            tags: string[];
            page_count: number;
            pages: Array<{ url: string }>;
        };
        assert.equal(detail.display_title, 'Archive Demo');
        assert.deepEqual(detail.artists, ['Artist A']);
        assert.deepEqual(detail.tags, ['tag-x']);
        assert.equal(detail.page_count, 2);

        const pageRes = await fetch(`${base}${detail.pages[0].url}`);
        assert.equal(pageRes.status, 200);
        assert.equal(await pageRes.text(), 'cbz-page-1');
    });

    it('extracts and re-encodes FlateDecode PNG cover images from a flat PDF', async () => {
        const root = await makeTmpDir();
        const rawPng = encodePng({
            width: 2,
            height: 2,
            channels: 3,
            data: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]),
        });
        const doc = await PDFDocument.create();
        const img = await doc.embedPng(rawPng);
        const page = doc.addPage([10, 10]);
        page.drawImage(img, { x: 0, y: 0, width: 10, height: 10 });
        const pdfBytes = await doc.save();
        await fs.writeFile(path.join(root, '[445] Flate.pdf'), pdfBytes);

        const { server } = createWebServer({
            outputDir: root,
            statePath: path.join(root, '.nh_dl_web.json'),
        });
        activeServers.push(server);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;

        const coverUrl = `/media/445/${encodeURIComponent('[445] Flate.cover.img')}`;
        const coverRes = await fetch(`${base}${coverUrl}`);
        assert.equal(coverRes.status, 200);
        assert.equal(coverRes.headers.get('content-type'), 'image/png');
        const coverBytes = new Uint8Array(await coverRes.arrayBuffer());
        assert.deepEqual(Array.from(coverBytes.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
    });

    it('streams library-updated SSE events on /api/events', async () => {
        const root = await makeTmpDir();
        const downloadsDir = path.join(root, 'downloads');
        await fs.mkdir(downloadsDir, { recursive: true });

        const { server, notifyLibraryUpdated } = createWebServer({
            outputDir: downloadsDir,
            statePath: path.join(root, '.nh_dl_web.json'),
        });
        activeServers.push(server);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;

        const ac = new AbortController();
        const res = await fetch(`${base}/api/events`, { signal: ac.signal });
        assert.equal(res.status, 200);
        assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));

        const reader = res.body?.getReader();
        assert.ok(reader);
        const decoder = new TextDecoder();

        const first = await reader.read();
        assert.ok(decoder.decode(first.value).includes(': connected'));

        notifyLibraryUpdated();
        const second = await reader.read();
        assert.ok(decoder.decode(second.value).includes('event: library-updated'));

        ac.abort();
    });

    it('enforces PIN via in-page /api/auth cookie and Basic Auth', async () => {
        assert.equal(timingSafeMatch('1234', '1234'), true);
        assert.equal(timingSafeMatch('1234', '1235'), false);
        assert.equal(timingSafeMatch('1234', '12345678'), false);
        assert.equal(timingSafeMatch('', '1234'), false);
        assert.equal(timingSafeMatch('', ''), true);

        const root = await makeTmpDir();
        const { server } = createWebServer({
            outputDir: path.join(root, 'downloads'),
            statePath: path.join(root, '.nh_dl_web.json'),
            pin: '1234',
        });
        activeServers.push(server);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;

        // Public HTML/static assets load so browser can render in-page PIN form
        const indexRes = await fetch(`${base}/`);
        assert.equal(indexRes.status, 200);

        const unauth = await fetch(`${base}/api/galleries`);
        assert.equal(unauth.status, 401);

        const badPin = await fetch(`${base}/api/auth`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: '9999' }),
        });
        assert.equal(badPin.status, 401);

        const wrongLenPin = await fetch(`${base}/api/auth`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: '12345678' }),
        });
        assert.equal(wrongLenPin.status, 401);

        const goodPin = await fetch(`${base}/api/auth`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: '1234' }),
        });
        assert.equal(goodPin.status, 200);
        const cookie = goodPin.headers.get('set-cookie')?.split(';')[0] ?? '';
        assert.ok(cookie.startsWith('nh_dl_session='));

        const withCookie = await fetch(`${base}/api/galleries`, {
            headers: { Cookie: cookie },
        });
        assert.equal(withCookie.status, 200);

        const withBasic = await fetch(`${base}/api/galleries`, {
            headers: { Authorization: `Basic ${Buffer.from(':1234').toString('base64')}` },
        });
        assert.equal(withBasic.status, 200);
    });

    it('blocks mutating and filesystem endpoints for non-loopback LAN clients', async () => {
        assert.equal(isLoopbackAddress('127.0.0.1'), true);
        assert.equal(isLoopbackAddress('::1'), true);
        assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
        assert.equal(isLoopbackAddress('192.168.1.42'), false);
        assert.equal(isLoopbackAddress(undefined), false);

        const root = await makeTmpDir();
        const downloadsDir = path.join(root, 'downloads');
        await fs.mkdir(downloadsDir, { recursive: true });

        const { server } = createWebServer({
            outputDir: downloadsDir,
            statePath: path.join(root, '.nh_dl_web.json'),
            isLocalClient: () => false,
        });
        activeServers.push(server);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;

        // Read-only endpoints remain accessible
        const listRes = await fetch(`${base}/api/galleries`);
        assert.equal(listRes.status, 200);

        const stateRes = await fetch(`${base}/api/state`);
        assert.equal(stateRes.status, 200);

        // Mutating / filesystem endpoints are blocked
        const dirRes = await fetch(`${base}/api/library-dir`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: downloadsDir }),
        });
        assert.equal(dirRes.status, 403);

        const rescanRes = await fetch(`${base}/api/rescan`, { method: 'POST' });
        assert.equal(rescanRes.status, 403);

        const patchRes = await fetch(`${base}/api/state`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ toggle_bookmark: '101' }),
        });
        assert.equal(patchRes.status, 200);
        const updated = (await patchRes.json()) as { bookmarks: string[] };
        assert.deepEqual(updated.bookmarks, ['101']);
    });

    it('caches extracted PDF covers and CBZ pages until underlying files change', async () => {
        const root = await makeTmpDir();
        const tmpImgs = path.join(root, '_imgs');
        await fs.mkdir(tmpImgs);

        const buildPdfBytes = async (r: number, g: number) => {
            const rawPng = encodePng({
                width: 2,
                height: 2,
                channels: 3,
                data: new Uint8Array([r, g, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]),
            });
            const doc = await PDFDocument.create();
            const img = await doc.embedPng(rawPng);
            const page = doc.addPage([10, 10]);
            page.drawImage(img, { x: 0, y: 0, width: 10, height: 10 });
            return doc.save();
        };

        const pdfBytes1 = await buildPdfBytes(255, 0);
        const pdfBytes2 = await buildPdfBytes(0, 128);
        const paddedLen = Math.max(pdfBytes1.length, pdfBytes2.length) + 16;
        const padPdf = (buf: Uint8Array): Buffer => {
            const out = Buffer.alloc(paddedLen, 0x20);
            out.set(buf, 0);
            out[buf.length] = 0x0a;
            return out;
        };

        const pdfPath = path.join(root, '[446] Cached.pdf');
        await fs.writeFile(pdfPath, padPdf(pdfBytes1));

        const pageSrc = path.join(tmpImgs, '001.jpg');
        await fs.writeFile(pageSrc, 'cbz-page-1-v1');
        const cbzPath = path.join(root, '[778] Cached.cbz');
        await buildCbzFromImages([pageSrc], cbzPath);

        const pinnedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
        await fs.utimes(pdfPath, pinnedTime, pinnedTime);
        await fs.utimes(cbzPath, pinnedTime, pinnedTime);

        const { server } = createWebServer({
            outputDir: root,
            statePath: path.join(root, '.nh_dl_web.json'),
        });
        activeServers.push(server);

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;

        const coverUrl = `/media/446/${encodeURIComponent('[446] Cached.cover.img')}`;
        const cbzPageUrl = '/media/778/001.jpg';

        // Warm caches
        const cover1 = Buffer.from(await (await fetch(`${base}${coverUrl}`)).arrayBuffer());
        assert.equal(await (await fetch(`${base}${cbzPageUrl}`)).text(), 'cbz-page-1-v1');

        // Overwrite both files with equal-length content while preserving mtime -> served from cache
        await fs.writeFile(pdfPath, padPdf(pdfBytes2));
        await fs.utimes(pdfPath, pinnedTime, pinnedTime);

        await fs.writeFile(pageSrc, 'cbz-page-1-v2');
        await buildCbzFromImages([pageSrc], cbzPath);
        await fs.utimes(cbzPath, pinnedTime, pinnedTime);

        const coverCached = Buffer.from(await (await fetch(`${base}${coverUrl}`)).arrayBuffer());
        assert.deepEqual(coverCached, cover1);
        assert.equal(await (await fetch(`${base}${cbzPageUrl}`)).text(), 'cbz-page-1-v1');

        // Advance mtime -> caches invalidate and return updated contents
        const newer = new Date(pinnedTime.getTime() + 5000);
        await fs.utimes(pdfPath, newer, newer);
        await fs.utimes(cbzPath, newer, newer);

        const coverUpdated = Buffer.from(await (await fetch(`${base}${coverUrl}`)).arrayBuffer());
        assert.notDeepEqual(coverUpdated, cover1);
        assert.equal(await (await fetch(`${base}${cbzPageUrl}`)).text(), 'cbz-page-1-v2');
    });
});
