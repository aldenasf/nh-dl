import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '@nh-dl/core';
import * as exporters from '@nh-dl/core/exporters';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coreDir = path.join(root, 'packages', 'core');
const coreDist = path.join(coreDir, 'dist');

// 1. Check declaration outputs exist
await fs.access(path.join(coreDist, 'index.d.ts'));
await fs.access(path.join(coreDist, 'exporters.d.ts'));

// 2. Check package.json dependencies exclude UI/CLI/sharp packages
const corePkg = JSON.parse(await fs.readFile(path.join(coreDir, 'package.json'), 'utf8'));
const forbiddenDeps = ['commander', '@clack/prompts', 'chalk', 'cli-progress', 'dotenv', 'sharp'];
for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = corePkg[section] ?? {};
    for (const forbidden of forbiddenDeps) {
        assert.equal(
            forbidden in deps,
            false,
            `@nh-dl/core ${section} must not include ${forbidden}`,
        );
    }
}

// 3. Verify compiled JS files do not import node:http or UI/CLI packages at runtime
const distEntries = await fs.readdir(coreDist);
for (const file of distEntries) {
    if (!file.endsWith('.js')) continue;
    const code = await fs.readFile(path.join(coreDist, file), 'utf8');
    for (const forbidden of ['node:http', 'http', ...forbiddenDeps]) {
        const re = new RegExp(`(?:from|import\\()\\s*['"]${forbidden}(?:/|['"])`);
        assert.equal(
            re.test(code),
            false,
            `dist/${file} must not import "${forbidden}" at runtime`,
        );
    }
}

// 4. Verify runtime exports on "." and "./exporters"
const coreExports = {
    NHentaiClient: core.NHentaiClient,
    NHentaiApiError: core.NHentaiApiError,
    NotFoundError: core.NotFoundError,
    UnauthorizedError: core.UnauthorizedError,
    exportFavoritesToFile: core.exportFavoritesToFile,
    isNhentaiHost: core.isNhentaiHost,
    resolveDoh: core.resolveDoh,
    httpsGetBuffer: core.httpsGetBuffer,
    httpsDownloadToFile: core.httpsDownloadToFile,
    ConcurrencyLimiter: core.ConcurrencyLimiter,
    downloadFile: core.downloadFile,
    downloadGallery: core.downloadGallery,
    sanitizeFilename: core.sanitizeFilename,
    getFolderName: core.getFolderName,
    scanCompletedIds: core.scanCompletedIds,
    buildPdfFromImages: core.buildPdfFromImages,
    buildCbzFromImages: core.buildCbzFromImages,
    loadState: core.loadState,
    saveState: core.saveState,
    loadUserConfig: core.loadUserConfig,
    saveUserConfig: core.saveUserConfig,
    resolveCredentials: core.resolveCredentials,
    parseCodeToken: core.parseCodeToken,
    parseCodesText: core.parseCodesText,
    parseCodes: core.parseCodes,
    parseCodesSources: core.parseCodesSources,
};
for (const [name, value] of Object.entries(coreExports)) {
    assert.equal(
        typeof value,
        'function',
        `Expected @nh-dl/core to export function/class "${name}"`,
    );
}

const exporterFns = {
    buildPdfFromImages: exporters.buildPdfFromImages,
    buildCbzFromImages: exporters.buildCbzFromImages,
    resolvePdfEngine: exporters.resolvePdfEngine,
};
for (const [name, value] of Object.entries(exporterFns)) {
    assert.equal(typeof value, 'function', `Expected @nh-dl/core/exporters to export "${name}"`);
}

// 5. Functional smoke test in isolated temp directory (offline)
const client = new core.NHentaiClient({ apiKey: 'dummy' });
assert.ok(client instanceof core.NHentaiClient);
assert.equal(core.sanitizeFilename('a:b/c'), 'a_b_c');
assert.equal(core.getFolderName(177013, 'Test Title', 'both'), '[177013] Test Title');
assert.deepEqual(
    core.parseCodesText('177013, https://nhentai.net/g/228922/\n# comment\n'),
    [177013, 228922],
);

const limiter = new core.ConcurrencyLimiter(2);
assert.equal(await limiter.run(async () => 42), 42);

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-core-smoke-'));
try {
    const imgPath = path.join(tmpDir, '001.jpg');
    const cbzPath = path.join(tmpDir, 'out.cbz');
    await fs.writeFile(imgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await exporters.buildCbzFromImages([imgPath], cbzPath);
    const stat = await fs.stat(cbzPath);
    assert.ok(stat.size > 0);
} finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
}

console.log('✓ @nh-dl/core consumer smoke check passed');
