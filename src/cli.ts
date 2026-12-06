import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { Command, type Help } from 'commander';
import dotenv from 'dotenv';
import { promptInteractive } from './interactive.js';
import {
    DEFAULT_STATE,
    getUserConfigPath,
    loadState,
    normalizeFormats,
    resolveCredentials,
} from './state.js';
import type {
    CliConfig,
    FolderNamingScheme,
    OutputFormat,
    PdfEngineChoice,
    SearchSort,
} from './types.js';
import { DEFAULT_WEB_PORT } from './web/server.js';

dotenv.config({ quiet: true });

export function parseCodeToken(token: string): number | null {
    const trimmed = token.trim();
    if (!trimmed) return null;
    const match = trimmed.match(/(\d+)/);
    if (!match) return null;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parseCodesText(text: string): number[] {
    const codes: number[] = [];
    const seen = new Set<number>();

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.split('#', 1)[0].trim();
        if (!line) continue;
        for (const token of line.split(',')) {
            const code = parseCodeToken(token);
            if (code !== null && !seen.has(code)) {
                seen.add(code);
                codes.push(code);
            }
        }
    }
    return codes;
}

export async function parseCodes(rawInput: string): Promise<number[]> {
    const cleaned = rawInput.trim().replace(/^['"]|['"]$/g, '');
    if (!cleaned) return [];

    try {
        const stat = fsSync.statSync(cleaned);
        if (stat.isFile()) {
            const text = await fs.readFile(cleaned, 'utf8');
            return parseCodesText(text);
        }
    } catch {
        // Not an existing file on disk
    }

    const isInlineList = cleaned.includes(',') || cleaned.includes('\n');
    const isUrl = /^https?:\/\//i.test(cleaned);
    if (
        !isInlineList &&
        !isUrl &&
        (cleaned.toLowerCase().endsWith('.txt') || cleaned.includes('/') || cleaned.includes('\\'))
    ) {
        throw new Error(`File not found: ${cleaned}`);
    }

    return parseCodesText(cleaned);
}

export async function parseCodesSources(sources: string[]): Promise<number[]> {
    const seen = new Set<number>();
    const combined: number[] = [];
    for (const src of sources) {
        const codes = await parseCodes(src);
        for (const code of codes) {
            if (!seen.has(code)) {
                seen.add(code);
                combined.push(code);
            }
        }
    }
    return combined;
}
function readCliVersion(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i += 1) {
        const candidate = path.join(dir, 'package.json');
        if (fsSync.existsSync(candidate)) {
            try {
                const pkg = JSON.parse(fsSync.readFileSync(candidate, 'utf8')) as {
                    name?: string;
                    version?: string;
                };
                if (pkg.name === 'nh-dl' && typeof pkg.version === 'string' && pkg.version) {
                    return pkg.version;
                }
            } catch {
                // Continue searching parent directories
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return '0.0.0';
}

const CLI_VERSION = readCliVersion();

function formatCliHelp(cmd: Command, helper: Help, rootName = 'nh-dl'): string {
    const isRoot = !cmd.parent;
    const badge = chalk.bgHex('#ed2553').white.bold(` ${rootName} `);
    const version = chalk.green(`v${cmd.version() ?? CLI_VERSION}`);
    const tagline = isRoot
        ? 'Download nhentai galleries & read offline.'
        : helper.commandDescription(cmd);

    const lines: string[] = [];
    lines.push('');
    lines.push(`   ${badge} ${isRoot ? `${version} ` : ''}${chalk.dim(tagline)}`);
    lines.push('');

    const usage = isRoot ? `${rootName} [command] [...flags]` : helper.commandUsage(cmd);
    lines.push(`    ${chalk.bold(usage)}`);
    lines.push('');

    const visibleCmds = helper.visibleCommands(cmd).filter((sub) => sub.name() !== 'help');
    const visibleOpts = helper.visibleOptions(cmd);

    const termWidths = [
        ...visibleCmds.map((sub) => sub.name().length),
        ...visibleOpts.map((opt) => helper.optionTerm(opt).length),
    ];
    const colWidth = Math.max(16, ...termWidths) + 2;

    if (visibleCmds.length > 0) {
        lines.push(`   ${chalk.bgWhite.black(' Commands ')}`);
        for (const sub of visibleCmds) {
            const padded = sub.name().padEnd(colWidth);
            const desc = helper.subcommandDescription(sub);
            lines.push(`    ${chalk.bold(padded)}  ${chalk.dim(desc)}`);
        }
        lines.push('');
        lines.push(
            `    ${chalk.dim('Run')} ${chalk.cyan(`${rootName} <command> --help`)} ${chalk.dim('to view all flags for a command.')}`,
        );
        lines.push('');
    }

    if (visibleOpts.length > 0) {
        const title = isRoot ? ' Global Flags ' : ' Flags ';
        lines.push(`   ${chalk.bgWhite.black(title)}`);
        for (const opt of visibleOpts) {
            const term = helper.optionTerm(opt);
            const padded = term.padEnd(colWidth);
            const desc = helper.optionDescription(opt);
            lines.push(`    ${chalk.cyan(padded)}  ${chalk.dim(desc)}`);
        }
        lines.push('');
    }

    if (isRoot) {
        lines.push(`   ${chalk.bgWhite.black(' Examples ')}`);
        const examples: Array<[string, string]> = [
            ['nh-dl', 'interactive mode'],
            ['nh-dl 177013', 'quick download shorthand'],
            ['nh-dl codes.txt -f pdf,cbz', 'download from file to PDF + CBZ'],
            ['nh-dl search "language:english" --limit 10', 'search & download'],
            ['nh-dl favorites --serve --expose', 'sync favorites & read over LAN'],
            ['nh-dl serve --expose', 'standalone offline web reader'],
            ['nh-dl setup', 'configure default API key / sharp PDF'],
        ];
        for (const [cmdText, comment] of examples) {
            lines.push(`    ${chalk.cyan(cmdText.padEnd(42))} ${chalk.dim(`# ${comment}`)}`);
        }
        lines.push('');
    }

    return `${lines.join('\n')}\n`;
}

interface SharedDownloadOpts {
    output?: string;
    last?: boolean;
    folderName?: FolderNamingScheme;
    format?: string;
    flat?: boolean;
    concurrency?: string;
    info?: boolean;
    pdfEngine?: PdfEngineChoice;
    token?: string;
    apiKey?: string;
    serve?: boolean;
    port?: string;
    host?: string;
    expose?: boolean;
    pin?: string;
    auth?: string;
}

function addDownloadOptions(cmd: Command): Command {
    return cmd
        .option('-o, --output <dir>', 'output directory (default: ./downloads)')
        .option('--last', 'reuse last saved settings from .nh_dl.json')
        .option('-n, --folder-name <scheme>', 'folder naming strategy: both, title, code')
        .option('-f, --format <formats>', 'comma-separated output formats: image, pdf, cbz')
        .option('--flat', 'save PDF/CBZ directly in output directory without subfolders')
        .option('-j, --concurrency <num>', 'number of concurrent page downloads (default: 5)')
        .option('--no-info', 'skip saving info.json')
        .option('--pdf-engine <engine>', 'PDF image engine: auto, wasm, native (default: auto)')
        .option('--token <token>', 'nhentai access_token (or NHENTAI_TOKEN / setup default)')
        .option('--api-key <key>', 'nhentai API key (or NHENTAI_API_KEY / setup default)');
}

function addWebOptions(cmd: Command, includeServeFlag: boolean): Command {
    if (includeServeFlag) {
        cmd.option('--serve', 'open local offline web reader while downloading');
    }
    return cmd
        .option('--port <port>', `port for local web reader (default: ${DEFAULT_WEB_PORT})`)
        .option('--host <addr>', 'bind address for web reader (default: 127.0.0.1)')
        .option('--expose', 'expose web reader to local network (binds 0.0.0.0)')
        .option('--pin <pin>', 'require a PIN/password to access the web reader')
        .option('--auth <pin>', 'alias for --pin');
}

function parsePort(rawPort?: string): number {
    const port = rawPort !== undefined ? Number.parseInt(rawPort, 10) : DEFAULT_WEB_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Port must be between 1 and 65535.');
    }
    return port;
}

function resolveDownloadBase(
    opts: SharedDownloadOpts,
    userConfigPath: string,
): {
    output: string;
    folderName: FolderNamingScheme;
    formats: OutputFormat[];
    flat: boolean;
    concurrency: number;
    saveInfo: boolean;
    pdfEngine: PdfEngineChoice;
    port: number;
    host?: string;
    expose: boolean;
    pin?: string;
    serve: boolean;
    token?: string;
    apiKey?: string;
    savedInput: string;
} {
    const base = opts.last
        ? loadState()
        : { ...DEFAULT_STATE, formats: [...DEFAULT_STATE.formats] };
    const output = opts.output ?? base.output;

    const folderName = opts.folderName ?? base.folderName;
    if (!['both', 'title', 'code'].includes(folderName)) {
        throw new Error(`Invalid --folder-name "${folderName}". Choose both, title, or code.`);
    }

    const formats = opts.format ? normalizeFormats(opts.format) : base.formats;
    if (formats.length === 0) {
        throw new Error('At least one output format must be specified (image, pdf, cbz).');
    }

    const pdfEngine = opts.pdfEngine ?? 'auto';
    if (!['auto', 'wasm', 'native'].includes(pdfEngine)) {
        throw new Error(`Invalid --pdf-engine "${pdfEngine}". Choose auto, wasm, or native.`);
    }

    const concurrency =
        opts.concurrency !== undefined ? Number.parseInt(opts.concurrency, 10) : base.concurrency;
    if (!Number.isInteger(concurrency) || concurrency <= 0) {
        throw new Error('Concurrency (-j) must be a positive integer.');
    }

    const creds = resolveCredentials({ token: opts.token, apiKey: opts.apiKey }, userConfigPath);

    return {
        output,
        folderName,
        formats,
        flat: opts.flat ?? base.flat,
        concurrency,
        saveInfo: opts.info !== false,
        pdfEngine,
        port: parsePort(opts.port),
        host: opts.host,
        expose: Boolean(opts.expose),
        pin: opts.pin ?? opts.auth,
        serve: Boolean(opts.serve),
        token: creds.token,
        apiKey: creds.apiKey,
        savedInput: base.input,
    };
}

export interface GetArgsOptions {
    interactiveHandler?: () => Promise<CliConfig>;
    exitOverride?: boolean;
    userConfigPath?: string;
}

export async function getArgs(
    argv: string[] = process.argv,
    options: GetArgsOptions = {},
): Promise<CliConfig> {
    const interactiveHandler = options.interactiveHandler ?? promptInteractive;
    const userConfigPath = options.userConfigPath ?? getUserConfigPath();
    let resolvedConfig: CliConfig | null = null;

    const program = new Command();
    if (options.exitOverride) {
        program.exitOverride();
    }

    program
        .name('nh-dl')
        .description('Download nhentai galleries & read offline.')
        .version(CLI_VERSION, '-V, --version', 'Show the version number and exit.')
        .helpOption('-h, --help', 'Show this help message.')
        .configureHelp({
            formatHelp: (cmd, helper) => formatCliHelp(cmd, helper),
        });

    const downloadCmd = program
        .command('download [source...]', { isDefault: true })
        .alias('dl')
        .description('Download galleries from codes, URLs, or a text file (default command)')
        .option('-i, --input <source>', 'path to codes file or comma-separated codes/URLs')
        .option('-c, --codes <source>', 'alias for --input');
    addDownloadOptions(downloadCmd);
    addWebOptions(downloadCmd, true);
    downloadCmd.action(
        async (
            sources: string[],
            opts: SharedDownloadOpts & { input?: string; codes?: string },
        ) => {
            const resolved = resolveDownloadBase(opts, userConfigPath);
            const explicitFlag = opts.input ?? opts.codes;
            const inputSources = explicitFlag
                ? [explicitFlag, ...sources]
                : sources.length > 0
                  ? sources
                  : opts.last && resolved.savedInput
                    ? [resolved.savedInput]
                    : [];

            if (inputSources.length === 0) {
                if (opts.last) {
                    throw new Error(
                        'No saved input found in .nh_dl.json. Pass a code or file at least once.',
                    );
                }
                resolvedConfig = await interactiveHandler();
                return;
            }

            resolvedConfig = {
                mode: 'download_file',
                input: inputSources.join(', '),
                inputSources,
                output: resolved.output,
                folderName: resolved.folderName,
                formats: resolved.formats,
                flat: resolved.flat,
                concurrency: resolved.concurrency,
                saveInfo: resolved.saveInfo,
                pdfEngine: resolved.pdfEngine,
                token: resolved.token,
                apiKey: resolved.apiKey,
                serve: resolved.serve,
                port: resolved.port,
                host: resolved.host,
                expose: resolved.expose,
                pin: resolved.pin,
            };
        },
    );

    const serveCmd = program
        .command('serve')
        .description('Launch the local offline web reader for downloaded galleries')
        .option('-o, --output <dir>', 'library directory (default: ./downloads)');
    addWebOptions(serveCmd, false);
    serveCmd.action((opts: SharedDownloadOpts) => {
        const base = loadState();
        resolvedConfig = {
            mode: 'serve',
            output: opts.output ?? base.output,
            outputExplicit: opts.output !== undefined,
            folderName: base.folderName,
            formats: base.formats,
            flat: base.flat,
            concurrency: base.concurrency,
            saveInfo: true,
            port: parsePort(opts.port),
            host: opts.host,
            expose: Boolean(opts.expose),
            pin: opts.pin ?? opts.auth,
        };
    });

    const searchCmd = program
        .command('search <query>')
        .description('Search nhentai galleries and download matching results')
        .option('--sort <order>', 'search sort: date, popular, popular-today, popular-week')
        .option('--limit <num>', 'max galleries to download from search results');
    addDownloadOptions(searchCmd);
    addWebOptions(searchCmd, true);
    searchCmd.action(
        (query: string, opts: SharedDownloadOpts & { sort?: SearchSort; limit?: string }) => {
            const resolved = resolveDownloadBase(opts, userConfigPath);
            const searchSort = opts.sort ?? 'date';
            if (!['date', 'popular', 'popular-today', 'popular-week'].includes(searchSort)) {
                throw new Error(
                    `Invalid --sort "${searchSort}". Choose date, popular, popular-today, or popular-week.`,
                );
            }
            const searchLimit =
                opts.limit !== undefined ? Number.parseInt(opts.limit, 10) : undefined;
            if (searchLimit !== undefined && (!Number.isInteger(searchLimit) || searchLimit <= 0)) {
                throw new Error('Limit (--limit) must be a positive integer.');
            }

            resolvedConfig = {
                mode: 'download_search',
                searchQuery: query,
                searchSort,
                searchLimit,
                output: resolved.output,
                folderName: resolved.folderName,
                formats: resolved.formats,
                flat: resolved.flat,
                concurrency: resolved.concurrency,
                saveInfo: resolved.saveInfo,
                pdfEngine: resolved.pdfEngine,
                token: resolved.token,
                apiKey: resolved.apiKey,
                serve: resolved.serve,
                port: resolved.port,
                host: resolved.host,
                expose: resolved.expose,
                pin: resolved.pin,
            };
        },
    );

    const favCmd = program
        .command('favorites')
        .alias('fav')
        .description('Download or export your authenticated nhentai favorites')
        .option('--export <file>', 'export favorite IDs to a .txt file instead of downloading')
        .option(
            '--full-sync',
            'fetch all favorite pages instead of stopping at already-downloaded ones',
        );
    addDownloadOptions(favCmd);
    addWebOptions(favCmd, true);
    favCmd.action((opts: SharedDownloadOpts & { export?: string; fullSync?: boolean }) => {
        const resolved = resolveDownloadBase(opts, userConfigPath);
        if (opts.export) {
            resolvedConfig = {
                mode: 'export_favorites',
                output: resolved.output,
                folderName: resolved.folderName,
                formats: resolved.formats,
                flat: resolved.flat,
                concurrency: resolved.concurrency,
                saveInfo: resolved.saveInfo,
                token: resolved.token,
                apiKey: resolved.apiKey,
                exportFile: path.normalize(opts.export),
            };
            return;
        }

        resolvedConfig = {
            mode: 'download_favorites',
            output: resolved.output,
            folderName: resolved.folderName,
            formats: resolved.formats,
            flat: resolved.flat,
            concurrency: resolved.concurrency,
            saveInfo: resolved.saveInfo,
            fullSync: Boolean(opts.fullSync),
            token: resolved.token,
            apiKey: resolved.apiKey,
            pdfEngine: resolved.pdfEngine,
            serve: resolved.serve,
            port: resolved.port,
            host: resolved.host,
            expose: resolved.expose,
            pin: resolved.pin,
        };
    });

    const setupCmd = program
        .command('setup')
        .alias('setup-fast-pdf')
        .description(
            'Configure default API key / token and optional fast native PDF engine (sharp)',
        )
        .option('--api-key <key>', 'save default nhentai API key to ~/.nh-dl/config.json')
        .option('--token <token>', 'save default nhentai access_token to ~/.nh-dl/config.json')
        .option('--fast-pdf', 'install optional native sharp engine into ~/.nh-dl/native');
    setupCmd.action(
        (opts: { apiKey?: string; token?: string; fastPdf?: boolean }, cmd: Command) => {
            const state = loadState();
            const calledAsFastPdfAlias =
                cmd.name() === 'setup-fast-pdf' || argv.slice(2).includes('setup-fast-pdf');
            const hasExplicitFlag = Boolean(
                opts.apiKey || opts.token || opts.fastPdf || calledAsFastPdfAlias,
            );

            resolvedConfig = {
                mode: 'setup',
                interactive: !hasExplicitFlag,
                apiKey: opts.apiKey,
                token: opts.token,
                setupFastPdf: Boolean(opts.fastPdf || calledAsFastPdfAlias),
                output: state.output,
                folderName: state.folderName,
                formats: state.formats,
                flat: state.flat,
                concurrency: state.concurrency,
                saveInfo: true,
            };
        },
    );

    await program.parseAsync(argv);
    if (!resolvedConfig) {
        return interactiveHandler();
    }
    return resolvedConfig;
}
