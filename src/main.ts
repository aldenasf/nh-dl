import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { exportFavoritesToFile, NHentaiClient } from './api.js';
import { getArgs, parseCodesSources } from './cli.js';
import { downloadGallery } from './downloader.js';
import { promptSetupInteractive } from './interactive.js';
import { DEFAULT_WASM_PDF_WARNING, isFastPdfAvailable, setupFastPdf } from './pdf.js';
import { getUserConfigPath, saveState, saveUserConfig } from './state.js';
import { scanCompletedIds } from './storage.js';
import type { CliConfig } from './types.js';
import {
    BatchLogBuffer,
    printBanner,
    printBatchSummary,
    printError,
    printInfo,
    printRule,
    printSuccess,
    printWarning,
    ResizeAwareProgress,
    SpinnerStatus,
} from './ui.js';
import { type RunningWebServer, serveWebUi, startWebServer } from './web/server.js';

async function warnIfWasmPdf(config: CliConfig): Promise<void> {
    if (config.interactive) return;
    if (!config.formats.includes('pdf')) return;
    if (config.pdfEngine === 'native') return;
    if (config.pdfEngine === 'wasm' || !(await isFastPdfAvailable())) {
        printWarning(DEFAULT_WASM_PDF_WARNING);
    }
}

export async function downloadCodesList(
    codes: number[],
    config: CliConfig,
    precomputedCompleted?: Set<number>,
): Promise<void> {
    await warnIfWasmPdf(config);

    let runningWeb: RunningWebServer | null = null;
    if (config.serve) {
        runningWeb = await startWebServer({
            outputDir: config.output,
            port: config.port,
            host: config.host,
            expose: config.expose,
            pin: config.pin,
            useSavedLibraryDir: false,
        });
    }

    const total = codes.length;
    const outputDir = config.output;
    const outputFormats = config.formats;
    const flat = config.flat;
    const completedIds = precomputedCompleted ?? scanCompletedIds(outputDir, outputFormats, flat);

    printInfo(`Queued ${chalk.bold(String(total))} codes for download.`);
    printInfo(`Output folder: ${chalk.dim(path.resolve(outputDir))}`);
    printRule();

    const logBuffer = new BatchLogBuffer(total, outputDir);
    const progress = new ResizeAwareProgress(logBuffer);
    const apiClient = new NHentaiClient({ token: config.token, apiKey: config.apiKey });

    let succeeded = 0;
    let skipped = 0;
    const failed: number[] = [];
    const abortController = new AbortController();
    let interrupted = false;

    const onSigInt = () => {
        if (interrupted) {
            process.exit(130);
        }
        interrupted = true;
        abortController.abort();
    };
    process.on('SIGINT', onSigInt);

    progress.start();
    progress.setBatchProgress(0, total);

    try {
        for (let i = 0; i < total; i += 1) {
            if (abortController.signal.aborted) {
                failed.push(codes[i]);
                continue;
            }
            const index = i + 1;
            const code = codes[i];

            if (completedIds.has(code)) {
                const entry = logBuffer.add(
                    'skip',
                    index,
                    total,
                    code,
                    'already completed locally, skipping.',
                );
                progress.logLine(logBuffer.formatEntry(entry));
                succeeded += 1;
                skipped += 1;
                progress.setBatchProgress(index, total);
                continue;
            }

            const { ok, message } = await downloadGallery({
                galleryId: code,
                outputDir,
                namingScheme: config.folderName,
                concurrency: config.concurrency,
                saveInfo: config.saveInfo,
                outputFormats,
                flat,
                pdfEngine: config.pdfEngine,
                client: apiClient,
                progress,
                signal: abortController.signal,
            });

            if (ok) {
                const entry = logBuffer.add('success', index, total, code, message);
                progress.logLine(logBuffer.formatEntry(entry));
                succeeded += 1;
                if (runningWeb) {
                    runningWeb.library.rescan();
                    runningWeb.notifyLibraryUpdated();
                }
            } else {
                const entry = logBuffer.add('error', index, total, code, message);
                progress.logLine(logBuffer.formatEntry(entry));
                failed.push(code);
            }

            progress.setBatchProgress(index, total);
        }
    } finally {
        process.removeListener('SIGINT', onSigInt);
        progress.stop();
    }

    let failedFile: string | undefined;
    if (failed.length > 0) {
        failedFile = 'failed_codes.txt';
        await fs.writeFile(failedFile, `${failed.join('\n')}\n`, 'utf8');
    }

    if (interrupted) {
        printWarning('Download interrupted. Cleaned up in-flight temporary files.');
    }

    printBatchSummary({
        total,
        succeeded,
        skipped,
        failed,
        outputDir,
        failedFile,
    });

    if (runningWeb && !interrupted) {
        printInfo('Batch finished. Web reader is still running (Press Ctrl+C to stop).');
        await new Promise<void>((resolve) => {
            const shutdown = () => {
                void runningWeb?.close().then(resolve);
            };
            process.once('SIGINT', shutdown);
            process.once('SIGTERM', shutdown);
        });
    } else if (runningWeb) {
        await runningWeb.close();
    }
}

async function createAuthenticatedUser(config: CliConfig): Promise<{
    client: NHentaiClient;
    username: string;
    id: number;
}> {
    if (!config.token && !config.apiKey) {
        throw new Error(
            'Missing credentials. Provide via --token, --api-key, or .env (NHENTAI_TOKEN / NHENTAI_API_KEY).',
        );
    }
    const spinner = new SpinnerStatus('Connecting to nhentai...');
    try {
        const client = new NHentaiClient({ token: config.token, apiKey: config.apiKey });
        const me = await client.getMe();
        spinner.stop();
        printInfo(
            `Authenticated as ${chalk.bold.green(me.username)} ${chalk.dim(`(ID: ${me.id})`)}`,
        );
        return { client, username: me.username, id: me.id };
    } catch (err) {
        spinner.stop();
        throw err;
    }
}

async function handleExportFavorites(config: CliConfig): Promise<void> {
    const { client } = await createAuthenticatedUser(config);
    const allIds: number[] = [];
    const spinner = new SpinnerStatus('Fetching favorite galleries...');

    try {
        let pageNum = 0;
        for await (const batch of client.fetchAllFavoriteIds()) {
            pageNum += 1;
            allIds.push(...batch);
            spinner.update(`Fetching favorites... Page ${pageNum} (${allIds.length} total)`);
        }
        spinner.stop();
        printInfo(`Retrieved ${chalk.bold(String(allIds.length))} favorite galleries.`);
    } catch (err) {
        spinner.stop();
        throw err;
    }

    const exportPath = config.exportFile ?? 'favorites.txt';
    await exportFavoritesToFile(allIds, exportPath);
    printSuccess(`Exported ${allIds.length} favorites to ${chalk.dim(path.resolve(exportPath))}`);
}

async function handleDownloadFavorites(config: CliConfig): Promise<void> {
    const { client } = await createAuthenticatedUser(config);
    const completedIds = scanCompletedIds(config.output, config.formats, config.flat);
    const fullSync = Boolean(config.fullSync);
    const allIds: number[] = [];

    const spinner = new SpinnerStatus('Fetching favorite galleries...');
    try {
        let pageNum = 0;
        for await (const batch of client.fetchAllFavoriteIds()) {
            pageNum += 1;
            allIds.push(...batch);
            spinner.update(`Fetching favorites... Page ${pageNum} (${allIds.length} total)`);

            if (!fullSync && batch.length > 0 && batch.every((gid) => completedIds.has(gid))) {
                spinner.stop();
                printInfo(
                    'All favorites on this page are already downloaded locally. Stopping sync (use --full-sync to check all pages).',
                );
                break;
            }
        }
        spinner.stop();
    } catch (err) {
        spinner.stop();
        throw err;
    }

    if (allIds.length === 0) {
        printWarning('No favorites found on your account.');
        return;
    }

    await downloadCodesList(allIds, config, completedIds);
}

async function handleDownloadSearch(config: CliConfig): Promise<void> {
    const query = (config.searchQuery ?? '').trim();
    if (!query) {
        printWarning('Search query cannot be empty.');
        return;
    }

    const client = new NHentaiClient({ token: config.token, apiKey: config.apiKey });
    const allIds: number[] = [];
    const spinner = new SpinnerStatus(`Searching "${query}"...`);

    try {
        let pageNum = 0;
        for await (const batch of client.fetchSearchIds(query, {
            sort: config.searchSort,
            limit: config.searchLimit,
        })) {
            pageNum += 1;
            allIds.push(...batch);
            spinner.update(`Searching "${query}"... Page ${pageNum} (${allIds.length} found)`);
        }
        spinner.stop();
    } catch (err) {
        spinner.stop();
        throw err;
    }

    if (allIds.length === 0) {
        printWarning(`No galleries found for "${query}".`);
        return;
    }

    printInfo(`Found ${chalk.bold(String(allIds.length))} galleries for ${chalk.cyan(query)}.`);
    await downloadCodesList(allIds, config);
}

export async function runApp(config: CliConfig): Promise<void> {
    if (!config.interactive) {
        printBanner();
    }

    if (config.mode === 'setup') {
        if (config.interactive) {
            await promptSetupInteractive();
            return;
        }
        if (config.apiKey || config.token) {
            await saveUserConfig({
                ...(config.apiKey ? { apiKey: config.apiKey } : {}),
                ...(config.token ? { token: config.token } : {}),
            });
            printSuccess(`Saved default credentials to ${chalk.dim(getUserConfigPath())}`);
        }
        if (config.setupFastPdf) {
            printInfo('Installing sharp for fast native PDF conversion...');
            const dir = await setupFastPdf();
            printSuccess(`Fast native PDF engine installed at ${chalk.dim(dir)}`);
        }
        return;
    }

    if (config.mode === 'export_favorites') {
        await handleExportFavorites(config);
        return;
    }

    if (config.mode === 'serve') {
        await serveWebUi({
            outputDir: config.output,
            port: config.port,
            host: config.host,
            expose: config.expose,
            pin: config.pin,
            useSavedLibraryDir: !config.outputExplicit,
        });
        return;
    }

    if (config.mode === 'download_favorites') {
        await saveState({
            output: config.output,
            folderName: config.folderName,
            formats: config.formats,
            flat: config.flat,
            concurrency: config.concurrency,
        });
        await handleDownloadFavorites(config);
        return;
    }

    if (config.mode === 'download_search') {
        await saveState({
            output: config.output,
            folderName: config.folderName,
            formats: config.formats,
            flat: config.flat,
            concurrency: config.concurrency,
        });
        await handleDownloadSearch(config);
        return;
    }

    const sources = config.inputSources ?? (config.input ? [config.input] : []);
    const codes = await parseCodesSources(sources);
    if (codes.length === 0) {
        printInfo('No codes found in input.');
        return;
    }

    await saveState({
        input: config.input,
        output: config.output,
        folderName: config.folderName,
        formats: config.formats,
        flat: config.flat,
        concurrency: config.concurrency,
    });

    await downloadCodesList(codes, config);
}

export async function main(): Promise<void> {
    try {
        const config = await getArgs();
        await runApp(config);
    } catch (err) {
        printError((err as Error).message || String(err));
        process.exit(1);
    }
}
