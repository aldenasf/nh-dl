import path from 'node:path';
import type {
    ConfirmOptions,
    MultiSelectOptions,
    PasswordOptions,
    SelectOptions,
    TextOptions,
} from '@clack/prompts';
import * as clack from '@clack/prompts';
import {
    type CliState,
    DEFAULT_WASM_PDF_WARNING,
    type FolderNamingScheme,
    getUserConfigPath,
    isFastPdfAvailable,
    loadState,
    loadUserConfig,
    type OutputFormat,
    parseCodes,
    resolveCredentials,
    type SearchSort,
    saveUserConfig,
    setupFastPdf,
} from '@nh-dl/core';
import chalk from 'chalk';
import {
    DEFAULT_WEB_PORT,
    getLanAddresses,
    type RunningWebServer,
    startWebServer,
    type WebServerLogger,
} from '../web/server.js';
import { MAX_CONCURRENCY, parseStrictInt } from './parse.js';
import type { CliConfig, DownloadJob } from './types.js';
import {
    type KeypressInputStream,
    printInfo,
    printSuccess,
    printWarning,
    TerminalKeyListener,
} from './ui.js';
import { CLI_VERSION } from './version.js';

const cliWebLogger: WebServerLogger = {
    info: (msg) => printInfo(msg),
    warn: (msg) => printWarning(msg),
    success: (msg) => printSuccess(msg),
};

const ACCENT = chalk.hex('#ed2553');
const BADGE = chalk.bgHex('#ed2553').white.bold(' nh-dl ');

export class BackToMenuError extends Error {
    constructor() {
        super('Return to menu');
        this.name = 'BackToMenuError';
    }
}

export class ExitRequestedError extends Error {
    constructor() {
        super('Exit requested');
        this.name = 'ExitRequestedError';
    }
}

function guardCancel<T>(value: T): Exclude<T, symbol> {
    if (clack.isCancel(value)) {
        throw new BackToMenuError();
    }
    return value as Exclude<T, symbol>;
}

export interface PromptAdapter {
    text(options: TextOptions): Promise<string>;
    password(options: PasswordOptions): Promise<string>;
    confirm(options: ConfirmOptions): Promise<boolean>;
    select<Value>(options: SelectOptions<Value>): Promise<Value>;
    multiselect<Value>(options: MultiSelectOptions<Value>): Promise<Value[]>;
}

export function createDefaultPromptAdapter(): PromptAdapter {
    return {
        text: async (options) => guardCancel(await clack.text(options)),
        password: async (options) => guardCancel(await clack.password(options)),
        confirm: async (options) => guardCancel(await clack.confirm(options)),
        select: async <Value>(options: SelectOptions<Value>) =>
            guardCancel(await clack.select(options)) as Value,
        multiselect: async <Value>(options: MultiSelectOptions<Value>) =>
            guardCancel(await clack.multiselect(options)) as Value[],
    };
}

function stripQuotes(val: string): string {
    return val.trim().replace(/^['"]|['"]$/g, '');
}

async function promptPdfSetupIfNeeded(
    formats: OutputFormat[],
    prompts: PromptAdapter = createDefaultPromptAdapter(),
): Promise<void> {
    if (!formats.includes('pdf')) return;
    if (await isFastPdfAvailable()) return;

    clack.log.warn(DEFAULT_WASM_PDF_WARNING);
    const installNow = await prompts.confirm({
        message: 'Install fast native sharp PDF engine now (~30 MB into ~/.nh-dl/native)?',
        initialValue: false,
    });

    if (installNow) {
        const spin = clack.spinner();
        spin.start('Installing sharp for fast PDF generation...');
        try {
            const dir = await setupFastPdf();
            spin.stop(`Fast native PDF engine installed at ${chalk.dim(dir)}`);
        } catch (err) {
            spin.stop(chalk.red(`Failed to install sharp: ${(err as Error).message}`));
            throw err;
        }
    }
}

export interface WebReaderPromptConfig {
    serve: boolean;
    port: number;
    expose: boolean;
    pin?: string;
}

export async function promptWebEndpointOptions(
    prompts: PromptAdapter = createDefaultPromptAdapter(),
    defaults: { port?: number; expose?: boolean } = {},
): Promise<{ port: number; expose: boolean; pin?: string }> {
    const defaultPort = defaults.port ?? DEFAULT_WEB_PORT;
    const portStr = (
        await prompts.text({
            message: 'Web reader port',
            defaultValue: String(defaultPort),
            placeholder: String(defaultPort),
            validate: (value) => {
                const n = parseStrictInt((value ?? '').trim() || String(defaultPort));
                if (n === undefined || n < 1 || n > 65535) {
                    return 'Enter a port between 1 and 65535';
                }
                return undefined;
            },
        })
    ).trim();

    const expose = await prompts.confirm({
        message: 'Expose web reader to local network (LAN)?',
        initialValue: defaults.expose ?? false,
    });

    let pin: string | undefined;
    if (expose) {
        const rawPin = stripQuotes(
            await prompts.password({
                message: 'Optional PIN/password to protect LAN access (leave blank for none)',
            }),
        );
        if (rawPin) pin = rawPin;
    }

    return {
        port: parseStrictInt(portStr || String(defaultPort)) ?? defaultPort,
        expose,
        pin,
    };
}

export async function promptWebReaderOptions(
    prompts: PromptAdapter = createDefaultPromptAdapter(),
    message = 'Launch local web reader while downloading?',
): Promise<WebReaderPromptConfig> {
    const serve = await prompts.confirm({
        message,
        initialValue: false,
    });

    if (!serve) {
        return { serve: false, port: DEFAULT_WEB_PORT, expose: false };
    }

    const endpoint = await promptWebEndpointOptions(prompts);
    return {
        serve: true,
        ...endpoint,
    };
}

type CredentialChoice = 'saved' | 'token' | 'apiKey';

async function promptFavoritesCredentials(
    prompts: PromptAdapter,
    savedCreds: { token?: string; apiKey?: string },
): Promise<{ token?: string; apiKey?: string }> {
    const hasSaved = Boolean(savedCreds.token || savedCreds.apiKey);
    const choice = await prompts.select<CredentialChoice>({
        message: 'Authentication for favorites',
        initialValue: hasSaved ? 'saved' : 'token',
        options: [
            {
                value: 'saved',
                label: 'Use saved/environment credentials',
                hint: hasSaved ? 'available' : 'none found',
            },
            { value: 'token', label: 'Enter nhentai access token' },
            { value: 'apiKey', label: 'Enter nhentai API key' },
        ],
    });

    if (choice === 'saved') {
        return { token: savedCreds.token, apiKey: savedCreds.apiKey };
    }

    if (choice === 'token') {
        const token = stripQuotes(
            await prompts.password({
                message: 'nhentai access_token',
            }),
        );
        if (token) return { token };
        return { token: savedCreds.token, apiKey: savedCreds.apiKey };
    }

    const apiKey = stripQuotes(
        await prompts.password({
            message: 'nhentai API key',
        }),
    );
    if (apiKey) return { apiKey };
    return { token: savedCreds.token, apiKey: savedCreds.apiKey };
}

async function promptDownloadTargetOptions(
    state: CliState,
    prompts: PromptAdapter,
): Promise<{
    output: string;
    folderName: FolderNamingScheme;
    formats: OutputFormat[];
    flat: boolean;
    concurrency: number;
}> {
    const outStr = stripQuotes(
        await prompts.text({
            message: 'Output directory',
            defaultValue: state.output,
            placeholder: state.output,
        }),
    );

    const folderName = await prompts.select<FolderNamingScheme>({
        message: 'Folder naming strategy',
        initialValue: state.folderName,
        options: [
            { value: 'both', label: 'both', hint: '[code] title' },
            { value: 'title', label: 'title', hint: 'sanitized title only' },
            { value: 'code', label: 'code', hint: 'numeric gallery ID only' },
        ],
    });

    const formats = await prompts.multiselect<OutputFormat>({
        message: 'Output formats (Space to toggle, Enter to confirm)',
        initialValues: state.formats,
        required: true,
        options: [
            { value: 'image', label: 'image', hint: 'folder of page images' },
            { value: 'pdf', label: 'pdf', hint: 'single PDF per gallery' },
            { value: 'cbz', label: 'cbz', hint: 'comic archive (.cbz)' },
        ],
    });
    await promptPdfSetupIfNeeded(formats, prompts);

    const flat =
        formats.includes('pdf') || formats.includes('cbz')
            ? await prompts.confirm({
                  message: 'Flat archive output (no subfolders)?',
                  initialValue: state.flat,
              })
            : false;

    const concStr = (
        await prompts.text({
            message: 'Concurrent page downloads',
            defaultValue: String(state.concurrency),
            placeholder: String(state.concurrency),
            validate: (value) => {
                const n = parseStrictInt((value ?? '').trim() || String(state.concurrency));
                if (n === undefined || n <= 0 || n > MAX_CONCURRENCY) {
                    return `Enter a whole number from 1 to ${MAX_CONCURRENCY}`;
                }
                return undefined;
            },
        })
    ).trim();

    return {
        output: outStr || state.output,
        folderName,
        formats,
        flat,
        concurrency: parseStrictInt(concStr || String(state.concurrency)) ?? state.concurrency,
    };
}

export async function promptFavoritesConfig(
    state: CliState,
    savedCreds: { token?: string; apiKey?: string },
    prompts: PromptAdapter = createDefaultPromptAdapter(),
): Promise<CliConfig> {
    const creds = await promptFavoritesCredentials(prompts, savedCreds);
    const target = await promptDownloadTargetOptions(state, prompts);

    const fullSync = await prompts.confirm({
        message: 'Fetch all favorite pages, even when already-downloaded pages are encountered?',
        initialValue: false,
    });

    const web = await promptWebReaderOptions(
        prompts,
        'Launch local web reader while downloading favorites?',
    );

    return {
        mode: 'download_favorites',
        interactive: true,
        token: creds.token,
        apiKey: creds.apiKey,
        ...target,
        fullSync,
        serve: web.serve,
        port: web.port,
        expose: web.expose,
        pin: web.pin,
        saveInfo: true,
    };
}

function appendWebReaderSummary(
    row: (label: string, value: string) => void,
    config: CliConfig,
    showDisabled: boolean,
): void {
    if (!config.serve) {
        if (showDisabled) row('Web Reader', 'Disabled');
        return;
    }

    row('Web Reader', `http://127.0.0.1:${config.port ?? DEFAULT_WEB_PORT}`);
    row('LAN Expose', config.expose ? chalk.yellow('Yes (0.0.0.0)') : 'No (127.0.0.1)');
    if (config.pin) row('PIN', chalk.green('Protected'));
}

export function formatSummaryCard(config: CliConfig): string {
    const lines: string[] = [];
    const row = (label: string, value: string) => {
        lines.push(`${chalk.dim(label.padEnd(13))} ${value}`);
    };

    if (config.mode === 'setup') {
        row('Mode', ACCENT('Setup & Defaults'));
        if (config.apiKey) row('API Key', chalk.green('Set'));
        if (config.token) row('Token', chalk.green('Set'));
        if (config.setupFastPdf) row('Fast PDF', 'Install sharp');
        return lines.join('\n');
    }

    if (config.mode === 'serve') {
        row('Mode', ACCENT('Local Web Reader'));
        row('Library', config.output);
        row('Port', String(config.port ?? DEFAULT_WEB_PORT));
        row('LAN Expose', config.expose ? chalk.yellow('Yes (0.0.0.0)') : 'No (127.0.0.1)');
        if (config.pin) row('PIN', chalk.green('Protected'));
        return lines.join('\n');
    }

    if (config.mode === 'export_favorites') {
        row('Mode', ACCENT('Export Favorites'));
        row('Output File', config.exportFile ?? 'favorites.txt');
        row(
            'Credentials',
            config.token || config.apiKey ? chalk.green('Provided') : chalk.red('Missing'),
        );
        return lines.join('\n');
    }

    const fmtStr = config.formats.join(' + ');

    if (config.mode === 'download_favorites') {
        row('Mode', ACCENT('Download Favorites'));
        row('Output', config.output);
        row('Naming', config.folderName);
        row('Format', config.flat ? `${fmtStr} (flat)` : fmtStr);
        row('Concurrency', String(config.concurrency));
        row('Full Sync', config.fullSync ? chalk.green('Enabled') : 'Disabled');
        appendWebReaderSummary(row, config, true);
        row(
            'Credentials',
            config.token || config.apiKey ? chalk.green('Provided') : chalk.red('Missing'),
        );
        return lines.join('\n');
    }

    if (config.mode === 'download_search') {
        row('Mode', ACCENT('Search & Download'));
        row('Query', config.searchQuery ?? '');
        row('Sort', config.searchSort ?? 'date');
        if (config.searchLimit) row('Limit', String(config.searchLimit));
        row('Output', config.output);
        row('Format', config.flat ? `${fmtStr} (flat)` : fmtStr);
        row('Concurrency', String(config.concurrency));
        appendWebReaderSummary(row, config, false);
        return lines.join('\n');
    }

    row('Mode', ACCENT('Download Galleries'));
    row('Input', config.input ?? '');
    row('Output', config.output);
    row('Naming', config.folderName);
    row('Format', config.flat ? `${fmtStr} (flat)` : fmtStr);
    row('Concurrency', String(config.concurrency));
    appendWebReaderSummary(row, config, false);
    return lines.join('\n');
}

async function confirmSummaryAndStart(
    config: CliConfig,
    prompts: PromptAdapter = createDefaultPromptAdapter(),
): Promise<CliConfig> {
    clack.note(formatSummaryCard(config), ACCENT('Run Summary'));
    const proceed = await prompts.confirm({
        message: 'Proceed?',
        initialValue: true,
    });
    if (!proceed) {
        throw new BackToMenuError();
    }
    clack.outro(ACCENT('Starting…'));
    return config;
}

export async function promptSetupInteractive(): Promise<void> {
    const existing = loadUserConfig();
    clack.intro(`${BADGE} ${chalk.dim('setup')}`);

    const rawKey = stripQuotes(
        guardCancel(
            await clack.password({
                message: existing.apiKey
                    ? 'Default nhentai API key (leave blank to keep current)'
                    : 'Default nhentai API key (optional, press Enter to skip)',
            }),
        ),
    );

    const rawToken = stripQuotes(
        guardCancel(
            await clack.password({
                message: existing.token
                    ? 'Default nhentai access_token (leave blank to keep current)'
                    : 'Default nhentai access_token (optional, press Enter to skip)',
            }),
        ),
    );

    if (rawKey || rawToken) {
        await saveUserConfig({
            ...(rawKey ? { apiKey: rawKey } : {}),
            ...(rawToken ? { token: rawToken } : {}),
        });
        clack.log.success(`Saved default credentials to ${chalk.dim(getUserConfigPath())}`);
    } else {
        clack.log.info('No credential changes saved.');
    }

    if (await isFastPdfAvailable()) {
        clack.log.success('Fast native PDF engine (sharp) is already installed.');
    } else {
        const installFast = guardCancel(
            await clack.confirm({
                message:
                    'Install optional fast native PDF engine (sharp, ~30 MB into ~/.nh-dl/native)?',
                initialValue: false,
            }),
        );
        if (installFast) {
            const spin = clack.spinner();
            spin.start('Installing sharp for fast PDF generation...');
            try {
                const dir = await setupFastPdf();
                spin.stop(`Fast native PDF engine installed at ${chalk.dim(dir)}`);
            } catch (err) {
                spin.stop(chalk.red(`Failed to install sharp: ${(err as Error).message}`));
                throw err;
            }
        }
    }

    clack.outro(ACCENT('Setup complete.'));
}

export async function promptInteractive(): Promise<CliConfig> {
    const state = loadState();
    const prompts = createDefaultPromptAdapter();
    clack.intro(`${BADGE} ${chalk.dim(`v${CLI_VERSION}`)}`);

    type MenuChoice =
        | 'repeat_last'
        | 'download_file'
        | 'download_search'
        | 'download_favorites'
        | 'export_favorites'
        | 'serve'
        | 'setup';

    const options: Array<{ value: MenuChoice; label: string; hint?: string }> = [];
    if (state.input.trim()) {
        options.push({
            value: 'repeat_last',
            label: 'Repeat last download',
            hint: `${state.input} • ${state.formats.join('+')} • ${state.output}`,
        });
    }
    options.push(
        { value: 'download_file', label: 'Download from codes file or list' },
        { value: 'download_search', label: 'Search nhentai and download' },
        { value: 'download_favorites', label: 'Download all user favorites directly' },
        { value: 'export_favorites', label: 'Export user favorites to a .txt file' },
        { value: 'serve', label: 'Launch local web reader', hint: `port ${DEFAULT_WEB_PORT}` },
        { value: 'setup', label: 'Setup default API key & fast PDF engine' },
    );

    let mode: MenuChoice;
    try {
        mode = await prompts.select<MenuChoice>({ message: 'Select mode', options });
    } catch (err) {
        if (err instanceof BackToMenuError) {
            clack.outro(chalk.dim('Cancelled.'));
            throw new ExitRequestedError();
        }
        throw err;
    }
    return promptInteractiveForMode(mode, state, prompts);
}

export interface InteractiveSession {
    activeDownload: DownloadJob | null;
    webServer: RunningWebServer | null;
    webConfig: {
        outputDir: string;
        port: number;
        host?: string;
        expose: boolean;
        pin?: string;
    };
    lastCompletedNotice: string | null;
}

export interface SessionDependencies {
    startDownloadJob: (
        config: CliConfig,
        getWebServer: () => RunningWebServer | null,
        onFinished?: (job: DownloadJob) => void,
    ) => DownloadJob;
    runExportFavorites: (config: CliConfig) => Promise<void>;
    prompts?: PromptAdapter;
    stdin?: KeypressInputStream;
    startWeb?: typeof startWebServer;
}

type SessionMenuChoice =
    | 'view_download'
    | 'cancel_download'
    | 'view_serve'
    | 'stop_serve'
    | 'repeat_last'
    | 'download_file'
    | 'download_search'
    | 'download_favorites'
    | 'export_favorites'
    | 'serve'
    | 'setup'
    | 'exit';

async function ensureWebServer(
    session: InteractiveSession,
    opts: {
        outputDir: string;
        port?: number;
        host?: string;
        expose?: boolean;
        pin?: string;
        useSavedLibraryDir?: boolean;
    },
    startWebFn: typeof startWebServer = startWebServer,
): Promise<RunningWebServer | null> {
    if (session.webServer) {
        const sameDir =
            path.resolve(session.webServer.library.outputDir) === path.resolve(opts.outputDir);
        if (sameDir) {
            return session.webServer;
        }
        await stopSessionWebServer(session).catch(() => {});
    }

    const server = await startWebFn({
        outputDir: opts.outputDir,
        port: opts.port ?? session.webConfig.port,
        host: opts.host ?? session.webConfig.host,
        expose: opts.expose ?? session.webConfig.expose,
        pin: opts.pin ?? session.webConfig.pin,
        useSavedLibraryDir: opts.useSavedLibraryDir ?? false,
        logger: cliWebLogger,
    });
    session.webServer = server;
    session.webConfig = {
        outputDir: opts.outputDir,
        port: opts.port ?? session.webConfig.port,
        host: opts.host ?? session.webConfig.host,
        expose: opts.expose ?? session.webConfig.expose,
        pin: opts.pin ?? session.webConfig.pin,
    };
    return server;
}

async function stopSessionWebServer(session: InteractiveSession): Promise<void> {
    if (!session.webServer) return;
    const srv = session.webServer;
    session.webServer = null;
    await srv.close();
}

export async function watchDownloadView(
    session: InteractiveSession,
    job: DownloadJob,
    stdin?: KeypressInputStream,
    startWebFn: typeof startWebServer = startWebServer,
): Promise<'menu' | 'finished'> {
    job.progress.attach();
    printInfo(
        chalk.dim(
            'Controls: [m / Esc] Menu (keep downloading) • [w] Toggle Web UI • [Ctrl+C] Abort',
        ),
    );

    let togglingWeb = false;
    let resolveMenu!: () => void;
    const menuPromise = new Promise<'menu'>((resolve) => {
        resolveMenu = () => resolve('menu');
    });

    const listener = new TerminalKeyListener((key) => {
        if (key.ctrl && key.name === 'c') {
            if (job.abortController.signal.aborted) {
                process.exit(130);
            }
            job.abortController.abort();
            job.progress.logLine(chalk.yellow('! Aborting download and cleaning up...'));
            return;
        }

        if (key.name === 'escape' || (!key.ctrl && !key.meta && key.name === 'm')) {
            job.progress.detach();
            resolveMenu();
            return;
        }

        if (!key.ctrl && !key.meta && key.name === 'w') {
            if (togglingWeb) return;
            togglingWeb = true;
            void (async () => {
                try {
                    if (session.webServer) {
                        await stopSessionWebServer(session);
                        job.progress.logLine(`${chalk.yellow('!')} Web reader stopped.`);
                    } else {
                        await ensureWebServer(
                            session,
                            {
                                outputDir: job.config.output,
                                port: job.config.port ?? session.webConfig.port,
                                host: job.config.host ?? session.webConfig.host,
                                expose: job.config.expose ?? session.webConfig.expose,
                                pin: job.config.pin ?? session.webConfig.pin,
                            },
                            startWebFn,
                        );
                        job.progress.logLine(
                            `${chalk.green('✓')} Web reader started on port ${session.webConfig.port}.`,
                        );
                    }
                } catch (err) {
                    job.progress.logLine(
                        `${chalk.red('×')} Web reader error: ${(err as Error).message}`,
                    );
                } finally {
                    togglingWeb = false;
                }
            })();
        }
    }, stdin);

    listener.start();
    try {
        const outcome = await Promise.race([
            job.promise.then(() => 'finished' as const),
            menuPromise,
        ]);
        return outcome;
    } finally {
        listener.stop();
    }
}

export async function watchServeView(
    session: InteractiveSession,
    stdin?: KeypressInputStream,
    showStatus = true,
): Promise<void> {
    if (showStatus && session.webServer) {
        const { port, expose, host, pin } = session.webConfig;
        const resolvedDir = path.resolve(session.webServer.library.outputDir);
        const count = session.webServer.library.entries.size;
        const isLocalOnly =
            !expose && (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1');
        const statusLines = [
            `${chalk.dim('Local URL  ')} ${chalk.bold.underline(`http://127.0.0.1:${port}`)}`,
        ];
        if (!isLocalOnly) {
            for (const ip of getLanAddresses()) {
                statusLines.push(
                    `${chalk.dim('LAN URL    ')} ${chalk.bold.underline(`http://${ip}:${port}`)}`,
                );
            }
        }
        statusLines.push(
            `${chalk.dim('Library    ')} ${resolvedDir} ${chalk.dim(`(${count} galleries)`)}`,
        );
        statusLines.push(
            `${chalk.dim('LAN Expose ')} ${expose ? chalk.yellow('Yes (0.0.0.0)') : 'No (127.0.0.1)'}`,
        );
        if (pin) {
            statusLines.push(`${chalk.dim('PIN        ')} ${chalk.green('Protected')}`);
        }
        clack.note(statusLines.join('\n'), ACCENT('Web UI Status'));
    }

    printInfo(
        chalk.dim(
            'Controls: [m / Esc] Menu (keep server running) • [q / Ctrl+C] Stop server & menu',
        ),
    );

    await new Promise<void>((resolve) => {
        let closing = false;
        const listener = new TerminalKeyListener((key) => {
            if (closing) return;
            if (key.name === 'escape' || (!key.ctrl && !key.meta && key.name === 'm')) {
                listener.stop();
                resolve();
                return;
            }
            if ((key.ctrl && key.name === 'c') || (!key.ctrl && !key.meta && key.name === 'q')) {
                closing = true;
                listener.stop();
                void stopSessionWebServer(session)
                    .then(() => {
                        printWarning('Web reader stopped.');
                    })
                    .catch((err: unknown) => {
                        printWarning(
                            `Web reader stopped with error: ${(err as Error).message || String(err)}`,
                        );
                    })
                    .finally(() => {
                        resolve();
                    });
            }
        }, stdin);
        listener.start();
    });
}

export async function runInteractiveSession(
    deps: SessionDependencies,
    initialConfig?: CliConfig,
): Promise<void> {
    const prompts = deps.prompts ?? createDefaultPromptAdapter();
    const startWebFn = deps.startWeb ?? startWebServer;
    const state = loadState();

    const session: InteractiveSession = {
        activeDownload: null,
        webServer: null,
        webConfig: {
            outputDir: state.output,
            port: DEFAULT_WEB_PORT,
            expose: false,
        },
        lastCompletedNotice: null,
    };

    const handleConfig = async (config: CliConfig): Promise<void> => {
        if (config.mode === 'setup') {
            await promptSetupInteractive();
            return;
        }

        if (config.mode === 'export_favorites') {
            await deps.runExportFavorites(config);
            return;
        }

        if (config.mode === 'serve') {
            await ensureWebServer(
                session,
                {
                    outputDir: config.output,
                    port: config.port,
                    host: config.host,
                    expose: config.expose,
                    pin: config.pin,
                    useSavedLibraryDir: !config.outputExplicit,
                },
                startWebFn,
            );
            await watchServeView(session, deps.stdin, false);
            return;
        }

        if (config.serve) {
            await ensureWebServer(
                session,
                {
                    outputDir: config.output,
                    port: config.port,
                    host: config.host,
                    expose: config.expose,
                    pin: config.pin,
                },
                startWebFn,
            );
        }

        const job = deps.startDownloadJob(
            config,
            () => session.webServer,
            (finishedJob) => {
                if (session.activeDownload === finishedJob) {
                    session.activeDownload = null;
                }
                if (!finishedJob.progress.attached) {
                    if (finishedJob.errorMessage) {
                        session.lastCompletedNotice = chalk.red(
                            `Background download failed: ${finishedJob.errorMessage}`,
                        );
                    } else if (finishedJob.interrupted) {
                        const detail =
                            finishedJob.notAttempted.length > 0
                                ? ` (${finishedJob.succeeded}/${finishedJob.total} succeeded, ${finishedJob.notAttempted.length} not attempted)`
                                : '';
                        session.lastCompletedNotice = chalk.yellow(
                            `Background download was aborted${detail}.`,
                        );
                    } else {
                        session.lastCompletedNotice = chalk.green(
                            `Background download finished (${finishedJob.succeeded}/${finishedJob.total} succeeded, ${finishedJob.failed.length} failed).`,
                        );
                    }
                }
            },
        );
        session.activeDownload = job;
        await watchDownloadView(session, job, deps.stdin, startWebFn);
    };

    if (initialConfig) {
        try {
            await handleConfig(initialConfig);
        } catch (err) {
            if (!(err instanceof BackToMenuError)) {
                clack.log.error((err as Error).message || String(err));
            }
        }
    }

    while (true) {
        const currentState = loadState();
        clack.intro(`${BADGE} ${chalk.dim(`v${CLI_VERSION}`)}`);

        if (session.lastCompletedNotice) {
            clack.log.info(session.lastCompletedNotice);
            session.lastCompletedNotice = null;
        }

        const formatActiveDownloadLabel = (job: DownloadJob): string => {
            if (job.phase === 'finished') {
                return job.interrupted
                    ? 'Active download [aborted]'
                    : `Active download [finished ${job.succeeded}/${job.total}]`;
            }
            if (job.phase === 'fetching') {
                return 'View active download [fetching…]';
            }
            return `View active download [${job.done}/${job.total}]`;
        };

        const trackedJob = session.activeDownload;
        const viewDownloadOption: {
            value: SessionMenuChoice;
            label: string;
            hint?: string;
        } | null = trackedJob
            ? {
                  value: 'view_download',
                  label: formatActiveDownloadLabel(trackedJob),
              }
            : null;

        const options: Array<{ value: SessionMenuChoice; label: string; hint?: string }> = [];
        if (viewDownloadOption) {
            options.push(viewDownloadOption, {
                value: 'cancel_download',
                label: 'Cancel active download',
            });
        }
        if (session.webServer) {
            options.push(
                {
                    value: 'view_serve',
                    label: `View Web UI status [:${session.webConfig.port}]`,
                },
                { value: 'stop_serve', label: 'Stop Web UI server' },
            );
        }

        if (!trackedJob) {
            if (currentState.input.trim()) {
                options.push({
                    value: 'repeat_last',
                    label: 'Repeat last download',
                    hint: `${currentState.input} • ${currentState.formats.join('+')} • ${currentState.output}`,
                });
            }

            options.push(
                { value: 'download_file', label: 'Download from codes file or list' },
                { value: 'download_search', label: 'Search nhentai and download' },
                { value: 'download_favorites', label: 'Download all user favorites directly' },
            );
        }

        options.push(
            { value: 'export_favorites', label: 'Export user favorites to a .txt file' },
            {
                value: 'serve',
                label: session.webServer
                    ? 'Reconfigure Web UI'
                    : `Launch local web reader [:${session.webConfig.port}]`,
            },
            { value: 'setup', label: 'Setup default API key & fast PDF engine' },
            { value: 'exit', label: 'Exit' },
        );

        let liveRefreshTimer: ReturnType<typeof setInterval> | null = null;
        if (trackedJob && viewDownloadOption) {
            liveRefreshTimer = setInterval(() => {
                const nextLabel = formatActiveDownloadLabel(trackedJob);
                if (nextLabel !== viewDownloadOption.label) {
                    viewDownloadOption.label = nextLabel;
                    if (process.stdout.isTTY) {
                        process.stdout.emit('resize');
                    }
                }
            }, 250);
        }

        let choice: SessionMenuChoice;
        try {
            choice = await prompts.select<SessionMenuChoice>({
                message: 'Select mode',
                options,
            });
        } catch (err) {
            if (err instanceof BackToMenuError) {
                choice = 'exit';
            } else {
                throw err;
            }
        } finally {
            if (liveRefreshTimer) {
                clearInterval(liveRefreshTimer);
            }
        }

        if (choice === 'exit') {
            if (session.activeDownload) {
                let confirmExit = false;
                try {
                    confirmExit = await prompts.confirm({
                        message: 'A download is still running in the background. Abort and exit?',
                        initialValue: false,
                    });
                } catch (err) {
                    if (err instanceof BackToMenuError) {
                        continue;
                    }
                    throw err;
                }
                if (!confirmExit) {
                    continue;
                }
                session.activeDownload.abortController.abort();
                await session.activeDownload.promise;
            }
            await stopSessionWebServer(session).catch(() => {});
            clack.outro(ACCENT('Goodbye.'));
            return;
        }

        if (choice === 'view_download' && session.activeDownload) {
            await watchDownloadView(session, session.activeDownload, deps.stdin, startWebFn);
            continue;
        }

        if (choice === 'cancel_download' && session.activeDownload) {
            session.activeDownload.abortController.abort();
            await session.activeDownload.promise;
            clack.log.warn('Active download cancelled.');
            continue;
        }

        if (choice === 'view_serve' && session.webServer) {
            await watchServeView(session, deps.stdin, true);
            continue;
        }

        if (choice === 'stop_serve') {
            try {
                await stopSessionWebServer(session);
                clack.log.info('Web UI server stopped.');
            } catch (err) {
                clack.log.warn(
                    `Web UI server stopped with error: ${(err as Error).message || String(err)}`,
                );
            }
            continue;
        }

        if (choice === 'view_download' || choice === 'cancel_download' || choice === 'view_serve') {
            continue;
        }

        const isDownloadChoice =
            choice === 'repeat_last' ||
            choice === 'download_file' ||
            choice === 'download_search' ||
            choice === 'download_favorites';
        if (isDownloadChoice && session.activeDownload) {
            clack.log.warn(
                'A download is already running in the background. View or cancel it first.',
            );
            continue;
        }

        try {
            const promptState =
                choice === 'serve' && session.activeDownload
                    ? { ...currentState, output: session.activeDownload.config.output }
                    : currentState;
            const config = await promptInteractiveForMode(
                choice,
                promptState,
                prompts,
                session.webConfig,
            );
            await handleConfig(config);
        } catch (err) {
            if (err instanceof BackToMenuError) {
                continue;
            }
            clack.log.error((err as Error).message || String(err));
        }
    }
}

async function promptInteractiveForMode(
    mode:
        | 'repeat_last'
        | 'download_file'
        | 'download_search'
        | 'download_favorites'
        | 'export_favorites'
        | 'serve'
        | 'setup',
    state: CliState,
    prompts: PromptAdapter,
    webDefaults: { port?: number; expose?: boolean } = {},
): Promise<CliConfig> {
    const savedCreds = resolveCredentials();

    if (mode === 'repeat_last') {
        await promptPdfSetupIfNeeded(state.formats, prompts);
        return confirmSummaryAndStart(
            {
                mode: 'download_file',
                interactive: true,
                input: state.input,
                output: state.output,
                folderName: state.folderName,
                formats: state.formats,
                flat: state.flat,
                concurrency: state.concurrency,
                saveInfo: true,
                token: savedCreds.token,
                apiKey: savedCreds.apiKey,
            },
            prompts,
        );
    }

    if (mode === 'setup') {
        clack.outro(ACCENT('Opening setup…'));
        return {
            mode: 'setup',
            interactive: true,
            output: state.output,
            folderName: state.folderName,
            formats: state.formats,
            flat: state.flat,
            concurrency: state.concurrency,
            saveInfo: true,
        };
    }

    if (mode === 'serve') {
        const outStr = stripQuotes(
            await prompts.text({
                message: 'Downloads directory',
                defaultValue: state.output,
                placeholder: state.output,
            }),
        );
        const endpoint = await promptWebEndpointOptions(prompts, webDefaults);

        return confirmSummaryAndStart(
            {
                mode: 'serve',
                interactive: true,
                output: outStr || state.output,
                outputExplicit: true,
                folderName: state.folderName,
                formats: state.formats,
                flat: state.flat,
                concurrency: state.concurrency,
                saveInfo: true,
                ...endpoint,
            },
            prompts,
        );
    }

    if (mode === 'download_favorites') {
        return confirmSummaryAndStart(
            await promptFavoritesConfig(state, savedCreds, prompts),
            prompts,
        );
    }

    if (mode === 'export_favorites') {
        const hasSaved = Boolean(savedCreds.token || savedCreds.apiKey);
        const rawToken = stripQuotes(
            await prompts.password({
                message: hasSaved
                    ? 'nhentai access_token (leave blank to use saved/env credentials)'
                    : 'nhentai access_token',
            }),
        );
        const token = rawToken || savedCreds.token;
        const apiKey = rawToken ? undefined : savedCreds.apiKey;
        const outTxt = stripQuotes(
            await prompts.text({
                message: 'Save favorites to',
                defaultValue: 'favorites.txt',
                placeholder: 'favorites.txt',
            }),
        );
        return confirmSummaryAndStart(
            {
                mode: 'export_favorites',
                interactive: true,
                token,
                apiKey,
                exportFile: outTxt || 'favorites.txt',
                output: state.output,
                folderName: state.folderName,
                formats: state.formats,
                flat: state.flat,
                concurrency: state.concurrency,
                saveInfo: true,
            },
            prompts,
        );
    }

    let searchQuery = '';
    let searchSort: SearchSort = 'date';
    let searchLimit: number | undefined;
    let codesInput = '';

    if (mode === 'download_search') {
        while (true) {
            const rawQuery = (
                await prompts.text({
                    message: 'Search query (e.g. language:english tag:vanilla)',
                    placeholder: 'language:english',
                })
            ).trim();
            if (!rawQuery) {
                clack.log.error('Search query cannot be empty.');
                continue;
            }
            searchQuery = rawQuery;
            break;
        }
        searchSort = await prompts.select<SearchSort>({
            message: 'Sort results by',
            initialValue: 'date',
            options: [
                { value: 'date', label: 'Recent (date)' },
                { value: 'popular', label: 'Popular (all time)' },
                { value: 'popular-week', label: 'Popular (this week)' },
                { value: 'popular-today', label: 'Popular (today)' },
            ],
        });
        const rawLimit = (
            await prompts.text({
                message: 'Max galleries to download (blank for all)',
                placeholder: '25',
                validate: (val) => {
                    const t = (val ?? '').trim();
                    const n = parseStrictInt(t);
                    if (n === undefined || n <= 0) {
                        return 'Enter a positive integer';
                    }
                    return undefined;
                },
            })
        ).trim();
        if (rawLimit) {
            searchLimit = parseStrictInt(rawLimit);
        }
    } else {
        while (true) {
            const raw = stripQuotes(
                await prompts.text({
                    message: 'Codes file or comma-separated codes/URLs',
                    defaultValue: state.input || undefined,
                    placeholder: state.input || 'codes.txt or 177013, 228922',
                }),
            );
            if (!raw) {
                clack.log.error('Input cannot be empty.');
                continue;
            }
            try {
                const codes = await parseCodes(raw);
                if (codes.length === 0) {
                    clack.log.error('No valid codes found in input.');
                    continue;
                }
                codesInput = raw;
                break;
            } catch (err) {
                clack.log.error((err as Error).message);
            }
        }
    }

    const target = await promptDownloadTargetOptions(state, prompts);
    const web = await promptWebReaderOptions(prompts, 'Launch local web reader while downloading?');

    const baseConfig: CliConfig =
        mode === 'download_search'
            ? {
                  mode: 'download_search',
                  interactive: true,
                  searchQuery,
                  searchSort,
                  searchLimit,
                  ...target,
                  saveInfo: true,
                  token: savedCreds.token,
                  apiKey: savedCreds.apiKey,
                  serve: web.serve,
                  port: web.port,
                  expose: web.expose,
                  pin: web.pin,
              }
            : {
                  mode: 'download_file',
                  interactive: true,
                  input: codesInput,
                  ...target,
                  saveInfo: true,
                  token: savedCreds.token,
                  apiKey: savedCreds.apiKey,
                  serve: web.serve,
                  port: web.port,
                  expose: web.expose,
                  pin: web.pin,
              };

    return confirmSummaryAndStart(baseConfig, prompts);
}
