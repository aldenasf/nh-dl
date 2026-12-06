import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { encode as encodePng } from 'fast-png';
import { NHentaiClient, NotFoundError, UnauthorizedError } from '../src/api.js';
import { parseCodes, parseCodesText } from '../src/cli.js';
import { clearDohCache, isNhentaiHost, resolveDoh, setDohCacheEntry } from '../src/dns.js';
import { ConcurrencyLimiter, downloadFile } from '../src/downloader.js';
import { formatSummaryCard } from '../src/interactive.js';
import { buildPdfFromImages, resetPdfEngineCache, resolvePdfEngine } from '../src/pdf.js';
import { loadState, saveState } from '../src/state.js';
import { getFolderName, sanitizeFilename, scanCompletedIds } from '../src/storage.js';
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

    await assert.rejects(() => parseCodes(path.join(dir, 'missing.txt')), /File not found/);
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

    // Gallery 200: 1/2 pages only
    const g200 = path.join(dir, '[200] Incomplete');
    await fs.mkdir(g200);
    await fs.writeFile(path.join(g200, 'info.json'), JSON.stringify({ id: 200, pages: 2 }));
    await fs.writeFile(path.join(g200, '001.jpg'), 'img1');

    // Flat PDF 300
    await fs.writeFile(path.join(dir, '[300] Flat.pdf'), '%PDF-1.4');

    assert.deepEqual([...scanCompletedIds(dir, 'image', false)], [100]);
    assert.deepEqual([...scanCompletedIds(dir, 'both', false)], [100]);
    assert.deepEqual([...scanCompletedIds(dir, 'pdf', false)], [100]);
    assert.deepEqual([...scanCompletedIds(dir, 'pdf', true)], [300]);
  });
});

describe('State persistence', () => {
  it('loads defaults on corrupt file and saves atomically', async () => {
    const dir = await makeTmpDir();
    const statePath = path.join(dir, '.nh_dl.json');
    await fs.writeFile(statePath, '{broken json', 'utf8');
    assert.equal(loadState(statePath).concurrency, 5);

    await saveState({ input: '177013', format: 'pdf', flat: true, concurrency: 8 }, statePath);
    const loaded = loadState(statePath);
    assert.equal(loaded.input, '177013');
    assert.equal(loaded.format, 'pdf');
    assert.equal(loaded.flat, true);
    assert.equal(loaded.concurrency, 8);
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
            body: Buffer.from(JSON.stringify({ result: [{ id: 1 }, { id: 2 }], num_pages: 2 })),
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
    await assert.rejects(() => resolvePdfEngine('native'), /--setup-fast-pdf/);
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
      format: 'pdf',
      flat: true,
      concurrency: 5,
      saveInfo: true,
      token: 'super-secret-token',
      apiKey: 'super-secret-key',
    });
    assert.ok(!card.includes('super-secret-token'));
    assert.ok(!card.includes('super-secret-key'));
    assert.ok(card.includes('pdf (flat)'));
  });
});
