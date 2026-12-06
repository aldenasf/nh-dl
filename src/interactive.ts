import * as clack from '@clack/prompts';
import chalk from 'chalk';
import { parseCodes } from './cli.js';
import { DEFAULT_WASM_PDF_WARNING, isFastPdfAvailable, setupFastPdf } from './pdf.js';
import {
    getUserConfigPath,
    loadState,
    loadUserConfig,
    resolveCredentials,
    saveUserConfig,
} from './state.js';
import type { CliConfig, FolderNamingScheme, OutputFormat, SearchSort } from './types.js';
import { DEFAULT_WEB_PORT } from './web/server.js';

const ACCENT = chalk.hex('#ed2553');
const BADGE = chalk.bgHex('#ed2553').white.bold(' nh-dl ');

function guardCancel<T>(value: T): Exclude<T, symbol> {
    if (clack.isCancel(value)) {
        clack.cancel('Aborted.');
        process.exit(0);
    }
    return value as Exclude<T, symbol>;
}

function stripQuotes(val: string): string {
    return val.trim().replace(/^['"]|['"]$/g, '');
}

async function promptPdfSetupIfNeeded(formats: OutputFormat[]): Promise<void> {
    if (!formats.includes('pdf')) return;
    if (await isFastPdfAvailable()) return;

    clack.log.warn(DEFAULT_WASM_PDF_WARNING);
    const installNow = guardCancel(
        await clack.confirm({
            message: 'Install fast native sharp PDF engine now (~30 MB into ~/.nh-dl/native)?',
            initialValue: false,
        }),
    );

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
        row('Format', config.flat ? `${fmtStr} (flat)` : fmtStr);
        row('Concurrency', String(config.concurrency));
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
        if (config.serve) row('Web Reader', `http://127.0.0.1:${config.port ?? DEFAULT_WEB_PORT}`);
        return lines.join('\n');
    }

    row('Mode', ACCENT('Download Galleries'));
    row('Input', config.input ?? '');
    row('Output', config.output);
    row('Naming', config.folderName);
    row('Format', config.flat ? `${fmtStr} (flat)` : fmtStr);
    row('Concurrency', String(config.concurrency));
    return lines.join('\n');
}

async function confirmSummaryAndStart(config: CliConfig): Promise<CliConfig> {
    clack.note(formatSummaryCard(config), ACCENT('Run Summary'));
    const proceed = guardCancel(
        await clack.confirm({
            message: 'Proceed?',
            initialValue: true,
        }),
    );
    if (!proceed) {
        clack.cancel('Aborted.');
        process.exit(0);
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
    clack.intro(`${BADGE} ${chalk.dim('interactive')}`);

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

    const mode = guardCancel(
        await clack.select<MenuChoice>({
            message: 'Select mode',
            options,
        }),
    );

    const savedCreds = resolveCredentials();

    if (mode === 'repeat_last') {
        await promptPdfSetupIfNeeded(state.formats);
        return confirmSummaryAndStart({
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
        });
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
            guardCancel(
                await clack.text({
                    message: 'Downloads directory',
                    defaultValue: state.output,
                    placeholder: state.output,
                }),
            ),
        );
        const portStr = guardCancel(
            await clack.text({
                message: 'Port',
                defaultValue: String(DEFAULT_WEB_PORT),
                placeholder: String(DEFAULT_WEB_PORT),
                validate: (val) => {
                    const trimmed = (val ?? '').trim();
                    const n = Number(trimmed || DEFAULT_WEB_PORT);
                    if (!Number.isInteger(n) || n < 1 || n > 65535) {
                        return 'Enter a port between 1 and 65535';
                    }
                    return undefined;
                },
            }),
        ).trim();
        const expose = guardCancel(
            await clack.confirm({
                message: 'Expose web reader to local network (LAN)?',
                initialValue: false,
            }),
        );
        let pin: string | undefined;
        if (expose) {
            const rawPin = stripQuotes(
                guardCancel(
                    await clack.password({
                        message:
                            'Optional PIN/password to protect LAN access (leave blank for none)',
                    }),
                ),
            );
            if (rawPin) pin = rawPin;
        }

        return confirmSummaryAndStart({
            mode: 'serve',
            interactive: true,
            output: outStr || state.output,
            outputExplicit: true,
            folderName: state.folderName,
            formats: state.formats,
            flat: state.flat,
            concurrency: state.concurrency,
            saveInfo: true,
            port: Number.parseInt(portStr || String(DEFAULT_WEB_PORT), 10),
            expose,
            pin,
        });
    }

    if (mode === 'download_favorites' || mode === 'export_favorites') {
        const hasSaved = Boolean(savedCreds.token || savedCreds.apiKey);

        const rawToken = stripQuotes(
            guardCancel(
                await clack.password({
                    message: hasSaved
                        ? 'nhentai access_token (leave blank to use saved/env credentials)'
                        : 'nhentai access_token',
                }),
            ),
        );
        const token = rawToken || savedCreds.token;
        const apiKey = rawToken ? undefined : savedCreds.apiKey;

        if (mode === 'download_favorites') {
            const outStr = stripQuotes(
                guardCancel(
                    await clack.text({
                        message: 'Output directory',
                        defaultValue: state.output,
                        placeholder: state.output,
                    }),
                ),
            );
            const formats = guardCancel(
                await clack.multiselect<OutputFormat>({
                    message: 'Output formats (Space to toggle, Enter to confirm)',
                    initialValues: state.formats,
                    required: true,
                    options: [
                        { value: 'image', label: 'image', hint: 'folder of page images' },
                        { value: 'pdf', label: 'pdf', hint: 'single PDF per gallery' },
                        { value: 'cbz', label: 'cbz', hint: 'comic archive (.cbz)' },
                    ],
                }),
            );
            await promptPdfSetupIfNeeded(formats);
            const flat =
                formats.includes('pdf') || formats.includes('cbz')
                    ? guardCancel(
                          await clack.confirm({
                              message: 'Flat archive output (no subfolders)?',
                              initialValue: state.flat,
                          }),
                      )
                    : false;

            return confirmSummaryAndStart({
                mode: 'download_favorites',
                interactive: true,
                token,
                apiKey,
                output: outStr || state.output,
                folderName: state.folderName,
                formats,
                flat,
                concurrency: state.concurrency,
                saveInfo: true,
            });
        }

        const outTxt = stripQuotes(
            guardCancel(
                await clack.text({
                    message: 'Save favorites to',
                    defaultValue: 'favorites.txt',
                    placeholder: 'favorites.txt',
                }),
            ),
        );
        return confirmSummaryAndStart({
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
        });
    }

    let searchQuery = '';
    let searchSort: SearchSort = 'date';
    let searchLimit: number | undefined;
    let codesInput = '';

    if (mode === 'download_search') {
        while (true) {
            const rawQuery = guardCancel(
                await clack.text({
                    message: 'Search query (e.g. language:english tag:vanilla)',
                    placeholder: 'language:english',
                }),
            ).trim();
            if (!rawQuery) {
                clack.log.error('Search query cannot be empty.');
                continue;
            }
            searchQuery = rawQuery;
            break;
        }
        searchSort = guardCancel(
            await clack.select<SearchSort>({
                message: 'Sort results by',
                initialValue: 'date',
                options: [
                    { value: 'date', label: 'Recent (date)' },
                    { value: 'popular', label: 'Popular (all time)' },
                    { value: 'popular-week', label: 'Popular (this week)' },
                    { value: 'popular-today', label: 'Popular (today)' },
                ],
            }),
        );
        const rawLimit = guardCancel(
            await clack.text({
                message: 'Max galleries to download (blank for all)',
                placeholder: '25',
                validate: (val) => {
                    const t = (val ?? '').trim();
                    if (!t) return undefined;
                    const n = Number(t);
                    if (!Number.isInteger(n) || n <= 0) {
                        return 'Enter a positive integer';
                    }
                    return undefined;
                },
            }),
        ).trim();
        if (rawLimit) {
            searchLimit = Number.parseInt(rawLimit, 10);
        }
    } else {
        while (true) {
            const raw = stripQuotes(
                guardCancel(
                    await clack.text({
                        message: 'Codes file or comma-separated codes/URLs',
                        defaultValue: state.input || undefined,
                        placeholder: state.input || 'codes.txt or 177013, 228922',
                    }),
                ),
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

    const outStr = stripQuotes(
        guardCancel(
            await clack.text({
                message: 'Output directory',
                defaultValue: state.output,
                placeholder: state.output,
            }),
        ),
    );
    const folderName = guardCancel(
        await clack.select<FolderNamingScheme>({
            message: 'Folder naming strategy',
            initialValue: state.folderName,
            options: [
                { value: 'both', label: 'both', hint: '[code] title' },
                { value: 'title', label: 'title', hint: 'sanitized title only' },
                { value: 'code', label: 'code', hint: 'numeric ID only' },
            ],
        }),
    );
    const formats = guardCancel(
        await clack.multiselect<OutputFormat>({
            message: 'Output formats (Space to toggle, Enter to confirm)',
            initialValues: state.formats,
            required: true,
            options: [
                { value: 'image', label: 'image', hint: 'folder of page images' },
                { value: 'pdf', label: 'pdf', hint: 'single PDF per gallery' },
                { value: 'cbz', label: 'cbz', hint: 'comic archive (.cbz)' },
            ],
        }),
    );
    await promptPdfSetupIfNeeded(formats);

    const flat =
        formats.includes('pdf') || formats.includes('cbz')
            ? guardCancel(
                  await clack.confirm({
                      message: 'Flat archive output (no subfolders)?',
                      initialValue: state.flat,
                  }),
              )
            : false;

    const concStr = guardCancel(
        await clack.text({
            message: 'Concurrent page downloads',
            defaultValue: String(state.concurrency),
            placeholder: String(state.concurrency),
            validate: (val) => {
                const trimmed = (val ?? '').trim();
                const n = Number(trimmed || state.concurrency);
                if (!Number.isInteger(n) || n <= 0) {
                    return 'Enter a positive integer';
                }
                return undefined;
            },
        }),
    ).trim();

    const serve = guardCancel(
        await clack.confirm({
            message: 'Launch local web reader while downloading?',
            initialValue: false,
        }),
    );

    if (mode === 'download_search') {
        return confirmSummaryAndStart({
            mode: 'download_search',
            interactive: true,
            searchQuery,
            searchSort,
            searchLimit,
            output: outStr || state.output,
            folderName,
            formats,
            flat,
            concurrency: Number.parseInt(concStr || String(state.concurrency), 10),
            saveInfo: true,
            token: savedCreds.token,
            apiKey: savedCreds.apiKey,
            serve,
            port: DEFAULT_WEB_PORT,
        });
    }

    return confirmSummaryAndStart({
        mode: 'download_file',
        interactive: true,
        input: codesInput,
        output: outStr || state.output,
        folderName,
        formats,
        flat,
        concurrency: Number.parseInt(concStr || String(state.concurrency), 10),
        saveInfo: true,
        token: savedCreds.token,
        apiKey: savedCreds.apiKey,
        serve,
        port: DEFAULT_WEB_PORT,
    });
}
