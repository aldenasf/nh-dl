import fs from 'node:fs/promises';
import path from 'node:path';
import {
    DEFAULT_WASM_PDF_WARNING,
    downloadGallery,
    exportFavoritesToFile,
    getUserConfigPath,
    isAbortError,
    isFastPdfAvailable,
    NHentaiClient,
    parseCodesSources,
    parseCodesText,
    saveState,
    saveUserConfig,
    scanCompletedIds,
    setupFastPdf,
} from '@nh-dl/core';
import chalk from 'chalk';
import {
    type RunningWebServer,
    serveWebUi,
    startWebServer,
    type WebServerLogger,
} from '../web/server.js';
import { promptSetupInteractive } from './interactive.js';
import type { CliConfig, DownloadJob, DownloadRuntimeOptions } from './types.js';
import {
    AttachableProgress,
    BatchLogBuffer,
    type ProgressSink,
    printBanner,
    printBatchSummary,
    printInfo,
    printRule,
    printSuccess,
    printWarning,
    ResizeAwareProgress,
    SpinnerStatus,
} from './ui.js';

export type { DownloadJob, DownloadRuntimeOptions } from './types.js';

export const cliWebLogger: WebServerLogger = {
    info: (msg) => printInfo(msg),
    warn: (msg) => printWarning(msg),
    success: (msg) => printSuccess(msg),
};

async function warnIfWasmPdf(config: CliConfig): Promise<void> {
    if (config.interactive) return;
    if (!config.formats.includes('pdf')) return;
    if (config.pdfEngine === 'native') return;
    if (config.pdfEngine === 'wasm' || !(await isFastPdfAvailable())) {
        printWarning(DEFAULT_WASM_PDF_WARNING);
    }
}

function createLibraryRescanCoalescer(
    resolveWebServer: () => RunningWebServer | null,
    intervalMs = 2500,
): { trigger: () => void; flush: () => void; dispose: () => void } {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pending = false;
    let lastRunAt = 0;

    const runNow = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        pending = false;
        const activeWeb = resolveWebServer();
        if (!activeWeb) return;
        lastRunAt = Date.now();
        activeWeb.library.rescan();
        activeWeb.notifyLibraryUpdated();
    };

    const trigger = () => {
        if (!resolveWebServer()) return;
        pending = true;
        const elapsed = Date.now() - lastRunAt;
        if (intervalMs <= 0 || elapsed >= intervalMs) {
            runNow();
            return;
        }
        if (timer === null) {
            timer = setTimeout(() => {
                timer = null;
                if (pending) {
                    runNow();
                }
            }, intervalMs - elapsed);
            timer.unref?.();
        }
    };

    const flush = () => {
        if (pending) {
            runNow();
        } else if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    const dispose = () => {
        pending = false;
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    return { trigger, flush, dispose };
}

export async function mergeFailedCodes(
    outputDir: string,
    newFailed: number[],
    resolvedCodes: Iterable<number> = [],
): Promise<string | undefined> {
    const failedFile = path.join(outputDir, 'failed_codes.txt');
    let existing: number[] = [];
    let fileExisted = false;

    try {
        const raw = await fs.readFile(failedFile, 'utf8');
        existing = parseCodesText(raw);
        fileExisted = true;
    } catch {
        // No existing failed_codes.txt
    }

    const resolvedSet = new Set(resolvedCodes);
    const merged: number[] = [];
    const seen = new Set<number>();

    for (const code of existing) {
        if (!resolvedSet.has(code) && !seen.has(code)) {
            seen.add(code);
            merged.push(code);
        }
    }
    for (const code of newFailed) {
        if (!seen.has(code)) {
            seen.add(code);
            merged.push(code);
        }
    }

    if (merged.length > 0) {
        await fs.mkdir(outputDir, { recursive: true });
        const tmpPath = `${failedFile}.tmp`;
        await fs.writeFile(tmpPath, `${merged.join('\n')}\n`, 'utf8');
        await fs.rename(tmpPath, failedFile);
        return failedFile;
    }

    if (fileExisted) {
        await fs.rm(failedFile, { force: true });
    }
    return undefined;
}

export async function mergeNotAttemptedCodes(
    outputDir: string,
    notAttempted: number[],
    resolvedCodes: Iterable<number> = [],
): Promise<string | undefined> {
    const notAttemptedFile = path.join(outputDir, 'not_attempted.txt');
    let existing: number[] = [];
    let fileExisted = false;

    try {
        const raw = await fs.readFile(notAttemptedFile, 'utf8');
        existing = parseCodesText(raw);
        fileExisted = true;
    } catch {
        // No existing not_attempted.txt
    }

    const resolvedSet = new Set(resolvedCodes);
    const merged: number[] = [];
    const seen = new Set<number>();

    for (const code of existing) {
        if (!resolvedSet.has(code) && !seen.has(code)) {
            seen.add(code);
            merged.push(code);
        }
    }
    for (const code of notAttempted) {
        if (!seen.has(code)) {
            seen.add(code);
            merged.push(code);
        }
    }

    if (merged.length > 0) {
        await fs.mkdir(outputDir, { recursive: true });
        const tmpPath = `${notAttemptedFile}.tmp`;
        await fs.writeFile(tmpPath, `${merged.join('\n')}\n`, 'utf8');
        await fs.rename(tmpPath, notAttemptedFile);
        return notAttemptedFile;
    }

    if (fileExisted) {
        await fs.rm(notAttemptedFile, { force: true });
    }
    return undefined;
}

export async function downloadCodesList(
    codes: number[],
    config: CliConfig,
    precomputedCompleted?: Set<number>,
    runtimeOpts: DownloadRuntimeOptions = {},
): Promise<{
    total: number;
    succeeded: number;
    skipped: number;
    failed: number[];
    notAttempted: number[];
    interrupted: boolean;
    failedFile?: string;
    notAttemptedFile?: string;
}> {
    await warnIfWasmPdf(config);

    const manageWebServer = runtimeOpts.manageWebServer ?? true;
    const manageSigInt = runtimeOpts.manageSigInt ?? true;

    let ownedWeb: RunningWebServer | null = null;
    if (manageWebServer && config.serve) {
        ownedWeb = await startWebServer({
            outputDir: config.output,
            port: config.port,
            host: config.host,
            expose: config.expose,
            pin: config.pin,
            useSavedLibraryDir: false,
            logger: cliWebLogger,
        });
    }
    const resolveWebServer = (): RunningWebServer | null =>
        runtimeOpts.getWebServer ? runtimeOpts.getWebServer() : ownedWeb;

    const total = codes.length;
    const outputDir = config.output;
    const outputFormats = config.formats;
    const flat = config.flat;
    const completedIds = precomputedCompleted ?? scanCompletedIds(outputDir, outputFormats, flat);

    const logBuffer = new BatchLogBuffer(total, outputDir);
    const progress: ProgressSink = runtimeOpts.progress ?? new ResizeAwareProgress(logBuffer);
    const apiClient =
        runtimeOpts.client ?? new NHentaiClient({ token: config.token, apiKey: config.apiKey });

    if (progress instanceof AttachableProgress ? progress.attached : true) {
        printInfo(`Queued ${chalk.bold(String(total))} codes for download.`);
        printInfo(`Output folder: ${chalk.dim(path.resolve(outputDir))}`);
        printRule();
    }

    let succeeded = 0;
    let skipped = 0;
    const failed: number[] = [];
    const notAttempted: number[] = [];
    const resolvedIds = new Set<number>();
    const internalAbort = new AbortController();
    const signal = runtimeOpts.signal ?? internalAbort.signal;

    const onSigInt = () => {
        if (internalAbort.signal.aborted) {
            process.exit(130);
        }
        internalAbort.abort();
    };
    if (manageSigInt) {
        process.on('SIGINT', onSigInt);
    }

    const rescanCoalescer = createLibraryRescanCoalescer(
        resolveWebServer,
        runtimeOpts.rescanIntervalMs,
    );

    progress.start();
    progress.setBatchProgress(0, total);
    let keepWebOpen = false;

    try {
        for (let i = 0; i < total; i += 1) {
            if (signal.aborted) {
                notAttempted.push(codes[i]);
                continue;
            }
            const index = i + 1;
            const code = codes[i];

            try {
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
                    resolvedIds.add(code);
                    progress.setBatchProgress(index, total);
                    runtimeOpts.onProgressUpdate?.({
                        done: index,
                        total,
                        succeeded,
                        skipped,
                        failed,
                        notAttempted,
                    });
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
                    formatLabel: (id, shortTitle) =>
                        shortTitle
                            ? `${chalk.cyan(`[${id}]`)} ${shortTitle}`
                            : chalk.cyan(`[${id}]`),
                    signal,
                });

                if (ok) {
                    const entry = logBuffer.add('success', index, total, code, message);
                    progress.logLine(logBuffer.formatEntry(entry));
                    succeeded += 1;
                    resolvedIds.add(code);
                    rescanCoalescer.trigger();
                } else {
                    const entry = logBuffer.add('error', index, total, code, message);
                    progress.logLine(logBuffer.formatEntry(entry));
                    failed.push(code);
                }
            } catch (err) {
                const msg = (err as Error).message || String(err);
                const entry = logBuffer.add('error', index, total, code, msg);
                progress.logLine(logBuffer.formatEntry(entry));
                failed.push(code);
            }

            progress.setBatchProgress(index, total);
            runtimeOpts.onProgressUpdate?.({
                done: index,
                total,
                succeeded,
                skipped,
                failed,
                notAttempted,
            });
        }

        rescanCoalescer.flush();
        progress.stop();

        const interrupted = signal.aborted;
        const suppressSummary =
            typeof runtimeOpts.suppressSummary === 'function'
                ? runtimeOpts.suppressSummary()
                : Boolean(runtimeOpts.suppressSummary);

        let failedFile: string | undefined;
        let notAttemptedFile: string | undefined;
        try {
            failedFile = await mergeFailedCodes(outputDir, failed, resolvedIds);
            notAttemptedFile = await mergeNotAttemptedCodes(outputDir, notAttempted, resolvedIds);
        } catch (err) {
            if (!suppressSummary) {
                printWarning(`Could not write retry lists: ${(err as Error).message}`);
            }
        }

        if (!suppressSummary) {
            if (interrupted) {
                printWarning('Download interrupted. Cleaned up in-flight temporary files.');
            }

            printBatchSummary({
                total,
                succeeded,
                skipped,
                failed,
                notAttempted,
                outputDir,
                failedFile,
                notAttemptedFile,
            });
        }

        if (manageWebServer && ownedWeb && !interrupted) {
            keepWebOpen = true;
            printInfo('Batch finished. Web reader is still running (Press Ctrl+C to stop).');
            await new Promise<void>((resolve) => {
                const shutdown = () => {
                    void ownedWeb?.close().then(resolve);
                };
                process.once('SIGINT', shutdown);
                process.once('SIGTERM', shutdown);
            });
        }

        return {
            total,
            succeeded,
            skipped,
            failed,
            notAttempted,
            interrupted,
            failedFile,
            notAttemptedFile,
        };
    } finally {
        rescanCoalescer.dispose();
        if (manageSigInt) {
            process.removeListener('SIGINT', onSigInt);
        }
        progress.stop();
        if (manageWebServer && ownedWeb && !keepWebOpen) {
            await ownedWeb.close().catch(() => {});
        }
    }
}

async function createAuthenticatedUser(
    config: CliConfig,
    signal?: AbortSignal,
    progress?: AttachableProgress,
): Promise<{
    client: NHentaiClient;
    username: string;
    id: number;
}> {
    if (!config.token && !config.apiKey) {
        throw new Error(
            'Missing credentials. Provide via --token, --api-key, or .env (NHENTAI_TOKEN / NHENTAI_API_KEY).',
        );
    }
    const spinner = new SpinnerStatus('Connecting to nhentai...', {
        isAttached: progress ? () => progress.attached : undefined,
    });
    progress?.setActiveSpinner(spinner);
    try {
        const client = new NHentaiClient({ token: config.token, apiKey: config.apiKey });
        const me = await client.getMe({ signal });
        spinner.stop();
        const authLine = `${chalk.cyan('›')} Authenticated as ${chalk.bold.green(me.username)} ${chalk.dim(`(ID: ${me.id})`)}`;
        if (progress) {
            progress.logLine(authLine);
        } else {
            console.log(authLine);
        }
        return { client, username: me.username, id: me.id };
    } catch (err) {
        spinner.stop();
        throw err;
    } finally {
        progress?.setActiveSpinner(null);
    }
}

export async function handleExportFavorites(config: CliConfig): Promise<void> {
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

async function persistDownloadState(config: CliConfig, includeInput = false): Promise<void> {
    await saveState({
        ...(includeInput && config.input ? { input: config.input } : {}),
        output: config.output,
        folderName: config.folderName,
        formats: config.formats,
        flat: config.flat,
        concurrency: config.concurrency,
    });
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
            logger: cliWebLogger,
        });
        return;
    }

    if (config.mode === 'download_favorites') {
        await persistDownloadState(config);
        await handleDownloadFavorites(config);
        return;
    }

    if (config.mode === 'download_search') {
        await persistDownloadState(config);
        await handleDownloadSearch(config);
        return;
    }

    const sources = config.inputSources ?? (config.input ? [config.input] : []);
    const codes = await parseCodesSources(sources);
    if (codes.length === 0) {
        printInfo('No codes found in input.');
        return;
    }

    await persistDownloadState(config, true);

    await downloadCodesList(codes, config);
}

export function startDownloadJob(
    config: CliConfig,
    getWebServer: () => RunningWebServer | null,
    onFinished?: (job: DownloadJob) => void,
): DownloadJob {
    const progress = new AttachableProgress(new ResizeAwareProgress());
    const abortController = new AbortController();

    const job: DownloadJob = {
        config,
        progress,
        abortController,
        phase: 'downloading',
        done: 0,
        total: 0,
        succeeded: 0,
        skipped: 0,
        failed: [],
        notAttempted: [],
        interrupted: false,
        promise: Promise.resolve(),
    };

    const run = async () => {
        try {
            let codes: number[] = [];
            let precomputedCompleted: Set<number> | undefined;

            if (config.mode === 'download_favorites') {
                job.phase = 'fetching';
                await persistDownloadState(config);
                const { client } = await createAuthenticatedUser(
                    config,
                    abortController.signal,
                    progress,
                );
                precomputedCompleted = scanCompletedIds(config.output, config.formats, config.flat);
                const fullSync = Boolean(config.fullSync);
                const spinner = new SpinnerStatus('Fetching favorite galleries...', {
                    isAttached: () => progress.attached,
                });
                progress.setActiveSpinner(spinner);
                try {
                    let pageNum = 0;
                    for await (const batch of client.fetchAllFavoriteIds({
                        signal: abortController.signal,
                    })) {
                        if (abortController.signal.aborted) break;
                        pageNum += 1;
                        codes.push(...batch);
                        spinner.update(
                            `Fetching favorites... Page ${pageNum} (${codes.length} total)`,
                        );
                        if (
                            !fullSync &&
                            batch.length > 0 &&
                            batch.every((gid) => precomputedCompleted?.has(gid))
                        ) {
                            break;
                        }
                    }
                } finally {
                    spinner.stop();
                    progress.setActiveSpinner(null);
                }
            } else if (config.mode === 'download_search') {
                job.phase = 'fetching';
                await persistDownloadState(config);
                const query = (config.searchQuery ?? '').trim();
                const client = new NHentaiClient({ token: config.token, apiKey: config.apiKey });
                const spinner = new SpinnerStatus(`Searching "${query}"...`, {
                    isAttached: () => progress.attached,
                });
                progress.setActiveSpinner(spinner);
                try {
                    let pageNum = 0;
                    for await (const batch of client.fetchSearchIds(query, {
                        sort: config.searchSort,
                        limit: config.searchLimit,
                        signal: abortController.signal,
                    })) {
                        if (abortController.signal.aborted) break;
                        pageNum += 1;
                        codes.push(...batch);
                        spinner.update(
                            `Searching "${query}"... Page ${pageNum} (${codes.length} found)`,
                        );
                    }
                } finally {
                    spinner.stop();
                    progress.setActiveSpinner(null);
                }
            } else {
                const sources = config.inputSources ?? (config.input ? [config.input] : []);
                codes = await parseCodesSources(sources);
                await persistDownloadState(config, true);
            }

            if (abortController.signal.aborted) {
                job.interrupted = true;
                job.phase = 'finished';
                return;
            }

            if (codes.length === 0) {
                job.phase = 'finished';
                return;
            }

            job.phase = 'downloading';
            job.total = codes.length;
            const result = await downloadCodesList(codes, config, precomputedCompleted, {
                progress,
                signal: abortController.signal,
                getWebServer,
                manageWebServer: false,
                manageSigInt: false,
                suppressSummary: () => !progress.attached,
                onProgressUpdate: (stats) => {
                    job.done = stats.done;
                    job.total = stats.total;
                    job.succeeded = stats.succeeded;
                    job.skipped = stats.skipped;
                    job.failed = [...stats.failed];
                    job.notAttempted = [...stats.notAttempted];
                },
            });

            job.total = result.total;
            job.succeeded = result.succeeded;
            job.skipped = result.skipped;
            job.failed = result.failed;
            job.notAttempted = result.notAttempted;
            job.interrupted = result.interrupted;
            job.phase = 'finished';
        } catch (err) {
            if (abortController.signal.aborted || isAbortError(err)) {
                job.interrupted = true;
            } else {
                job.errorMessage = (err as Error).message || String(err);
            }
            job.phase = 'finished';
        } finally {
            onFinished?.(job);
        }
    };

    job.promise = run();
    return job;
}
