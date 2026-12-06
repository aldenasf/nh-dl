import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { confirm, input, password, select } from '@inquirer/prompts';
import { Command } from 'commander';
import dotenv from 'dotenv';
import { DEFAULT_WASM_PDF_WARNING, isFastPdfAvailable, setupFastPdf } from './pdf.js';
import { DEFAULT_STATE, loadState } from './state.js';
import type { CliConfig, FolderNamingScheme, OutputFormat, PdfEngineChoice } from './types.js';
import { printBanner, printError, printInfo, printSuccess, printWarning } from './ui.js';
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

function stripQuotes(val: string): string {
  return val.trim().replace(/^['"]|['"]$/g, '');
}

async function promptPdfSetupIfNeeded(fmt: OutputFormat): Promise<void> {
  if (fmt !== 'pdf' && fmt !== 'both') return;
  if (await isFastPdfAvailable()) return;

  printWarning(DEFAULT_WASM_PDF_WARNING);
  const installNow = await confirm({
    message: 'Install the fast native sharp PDF engine now (~30 MB into ~/.nh-dl/native)?',
    default: false,
  });
  if (installNow) {
    printInfo('Installing sharp for fast PDF generation...');
    const dir = await setupFastPdf();
    printSuccess(`Fast native PDF engine installed at ${dir}`);
  }
}

export async function promptInteractive(): Promise<CliConfig> {
  const state = loadState();
  printBanner('Interactive Mode');

  const mode = await select<
    'download_file' | 'download_favorites' | 'export_favorites' | 'serve' | 'setup_fast_pdf'
  >({
    message: 'Select mode:',
    choices: [
      { name: 'Download from codes file or list', value: 'download_file' },
      { name: 'Download all user favorites directly', value: 'download_favorites' },
      { name: 'Export user favorites to a .txt file', value: 'export_favorites' },
      { name: 'Launch local web reader', value: 'serve' },
      { name: 'Setup fast native PDF engine (sharp)', value: 'setup_fast_pdf' },
    ],
  });

  if (mode === 'setup_fast_pdf') {
    return {
      mode: 'setup_fast_pdf',
      interactive: true,
      output: state.output,
      folderName: state.folderName,
      format: state.format,
      flat: state.flat,
      concurrency: state.concurrency,
      saveInfo: true,
    };
  }

  if (mode === 'serve') {
    const outStr = stripQuotes(
      await input({
        message: 'Downloads directory:',
        default: state.output,
      }),
    );
    const portStr = (
      await input({
        message: 'Port:',
        default: String(DEFAULT_WEB_PORT),
        validate: (val) => {
          const n = Number(val.trim());
          return (
            (Number.isInteger(n) && n >= 1 && n <= 65535) || 'Enter a port between 1 and 65535'
          );
        },
      })
    ).trim();
    const expose = await confirm({
      message: 'Expose web reader to local network (LAN)?',
      default: false,
    });
    return {
      mode: 'serve',
      interactive: true,
      output: outStr || state.output,
      outputExplicit: true,
      folderName: state.folderName,
      format: state.format,
      flat: state.flat,
      concurrency: state.concurrency,
      saveInfo: true,
      port: Number.parseInt(portStr, 10),
      expose,
    };
  }

  if (mode === 'download_favorites' || mode === 'export_favorites') {
    const envToken = process.env.NHENTAI_TOKEN || process.env.NHENTAI_SESSION_ID || '';
    const envKey = process.env.NHENTAI_API_KEY || '';
    const hasEnv = Boolean(envToken || envKey);

    const rawToken = stripQuotes(
      await password({
        message: hasEnv
          ? 'Enter nhentai access_token (leave blank to use .env):'
          : 'Enter nhentai access_token:',
        mask: '*',
      }),
    );
    const token = rawToken || envToken || undefined;
    const apiKey = rawToken ? undefined : envKey || undefined;

    if (mode === 'download_favorites') {
      const outStr = stripQuotes(
        await input({
          message: 'Output directory:',
          default: state.output,
        }),
      );
      const fmt = await select<OutputFormat>({
        message: 'Output format:',
        choices: [
          { name: 'image', value: 'image' },
          { name: 'pdf', value: 'pdf' },
          { name: 'both', value: 'both' },
        ],
        default: state.format,
      });
      await promptPdfSetupIfNeeded(fmt);
      const flat =
        fmt === 'pdf' || fmt === 'both'
          ? await confirm({ message: 'Flat PDF output (no subfolders)?', default: state.flat })
          : false;

      return {
        mode: 'download_favorites',
        interactive: true,
        token,
        apiKey,
        output: outStr || state.output,
        folderName: state.folderName,
        format: fmt,
        flat,
        concurrency: state.concurrency,
        saveInfo: true,
      };
    }

    const outTxt = stripQuotes(
      await input({
        message: 'Save favorites to:',
        default: 'favorites.txt',
      }),
    );
    return {
      mode: 'export_favorites',
      interactive: true,
      token,
      apiKey,
      exportFile: outTxt || 'favorites.txt',
      output: state.output,
      folderName: state.folderName,
      format: state.format,
      flat: state.flat,
      concurrency: state.concurrency,
      saveInfo: true,
    };
  }

  let codesInput = '';
  while (true) {
    const raw = stripQuotes(
      await input({
        message: 'Codes file or comma-separated codes/URLs:',
        default: state.input,
      }),
    );
    if (!raw) {
      printError('Input cannot be empty.');
      continue;
    }
    try {
      const codes = await parseCodes(raw);
      if (codes.length === 0) {
        printError('No valid codes found in input.');
        continue;
      }
      codesInput = raw;
      break;
    } catch (err) {
      printError((err as Error).message);
    }
  }

  const outStr = stripQuotes(
    await input({
      message: 'Output directory:',
      default: state.output,
    }),
  );
  const folderName = await select<FolderNamingScheme>({
    message: 'Folder naming strategy:',
    choices: [
      { name: 'both ([code] title)', value: 'both' },
      { name: 'title', value: 'title' },
      { name: 'code', value: 'code' },
    ],
    default: state.folderName,
  });
  const format = await select<OutputFormat>({
    message: 'Output format:',
    choices: [
      { name: 'image', value: 'image' },
      { name: 'pdf', value: 'pdf' },
      { name: 'both', value: 'both' },
    ],
    default: state.format,
  });
  await promptPdfSetupIfNeeded(format);

  const flat =
    format === 'pdf' || format === 'both'
      ? await confirm({ message: 'Flat PDF output (no subfolders)?', default: state.flat })
      : false;

  const concStr = (
    await input({
      message: 'Concurrent page downloads:',
      default: String(state.concurrency),
      validate: (val) => {
        const n = Number(val.trim());
        return (Number.isInteger(n) && n > 0) || 'Enter a positive integer';
      },
    })
  ).trim();

  return {
    mode: 'download_file',
    interactive: true,
    input: codesInput,
    output: outStr || state.output,
    folderName,
    format,
    flat,
    concurrency: Number.parseInt(concStr, 10),
    saveInfo: true,
  };
}

interface RawCliOpts {
  input?: string;
  codes?: string;
  output?: string;
  last?: boolean;
  folderName?: FolderNamingScheme;
  format?: OutputFormat;
  flat?: boolean;
  concurrency?: string;
  info?: boolean;
  exportFavorites?: string;
  downloadFavorites?: boolean;
  fullSync?: boolean;
  token?: string;
  apiKey?: string;
  pdfEngine?: PdfEngineChoice;
  setupFastPdf?: boolean;
  serve?: boolean;
  port?: string;
  host?: string;
  expose?: boolean;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('nh-dl')
    .description('Batch download nhentai galleries as images or PDFs, with an offline web reader.')
    .version('1.0.0')
    .option('-i, --input <source>', 'path to codes file or comma-separated codes/URLs')
    .option('-c, --codes <source>', 'alias for --input')
    .option('-o, --output <dir>', 'output directory (default: ./downloads)')
    .option('--last', 'reuse last saved settings from .nh_dl.json')
    .option('-n, --folder-name <scheme>', 'folder naming strategy: both, title, code')
    .option('-f, --format <fmt>', 'output format: image, pdf, both')
    .option('--flat', 'save PDF directly in output directory without subfolders')
    .option('-j, --concurrency <num>', 'number of concurrent page downloads (default: 5)')
    .option('--no-info', 'skip saving info.json')
    .option('--export-favorites <file>', 'fetch favorites and export codes to a .txt file')
    .option('--download-favorites', 'fetch favorites and immediately download all of them')
    .option(
      '--full-sync',
      'fetch all favorite pages instead of stopping at already-downloaded ones',
    )
    .option('--token <token>', 'nhentai access_token (or NHENTAI_TOKEN)')
    .option('--api-key <key>', 'nhentai API key (or NHENTAI_API_KEY)')
    .option('--pdf-engine <engine>', 'PDF image engine: auto, wasm, native (default: auto)')
    .option('--setup-fast-pdf', 'install optional native sharp engine into ~/.nh-dl/native')
    .option('--serve', 'launch local offline web reader for downloaded galleries')
    .option('--port <port>', `port for local web reader (default: ${DEFAULT_WEB_PORT})`)
    .option('--host <addr>', 'bind address for web reader (default: 127.0.0.1)')
    .option('--expose', 'expose web reader to local network (binds 0.0.0.0)')
    .addHelpText(
      'after',
      `
Examples:
  $ npx nh-dl                          # interactive mode
  $ npx nh-dl -i codes.txt -f pdf      # batch export to PDF
  $ npx nh-dl -i 177013,228922 -j 8    # inline codes with 8 workers
  $ npx nh-dl --download-favorites     # sync account favorites
  $ npx nh-dl --serve --expose         # offline web reader exposed on LAN`,
    );
  return program;
}

export async function getArgs(argv: string[] = process.argv): Promise<CliConfig> {
  const program = buildProgram();
  program.parse(argv);
  const opts = program.opts<RawCliOpts>();

  const port = opts.port !== undefined ? Number.parseInt(opts.port, 10) : DEFAULT_WEB_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port must be between 1 and 65535.');
  }

  const base = opts.last ? loadState() : { ...DEFAULT_STATE };
  const output = opts.output ?? base.output;

  const folderName = opts.folderName ?? base.folderName;
  if (!['both', 'title', 'code'].includes(folderName)) {
    throw new Error(`Invalid --folder-name "${folderName}". Choose both, title, or code.`);
  }

  const format = opts.format ?? base.format;
  if (!['image', 'pdf', 'both'].includes(format)) {
    throw new Error(`Invalid --format "${format}". Choose image, pdf, or both.`);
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

  const flat = opts.flat ?? base.flat;
  const saveInfo = opts.info !== false;

  if (opts.setupFastPdf) {
    return {
      mode: 'setup_fast_pdf',
      output,
      folderName,
      format,
      flat,
      concurrency,
      saveInfo,
    };
  }

  if (opts.serve) {
    return {
      mode: 'serve',
      output,
      outputExplicit: opts.output !== undefined,
      folderName,
      format,
      flat,
      concurrency,
      saveInfo,
      port,
      host: opts.host,
      expose: Boolean(opts.expose),
    };
  }

  const token = opts.token ?? process.env.NHENTAI_TOKEN ?? process.env.NHENTAI_SESSION_ID;
  const apiKey = opts.apiKey ?? process.env.NHENTAI_API_KEY;

  if (opts.exportFavorites) {
    return {
      mode: 'export_favorites',
      output,
      folderName,
      format,
      flat,
      concurrency,
      saveInfo,
      token,
      apiKey,
      exportFile: path.normalize(opts.exportFavorites),
    };
  }

  if (opts.downloadFavorites) {
    return {
      mode: 'download_favorites',
      output,
      folderName,
      format,
      flat,
      concurrency,
      saveInfo,
      fullSync: Boolean(opts.fullSync),
      token,
      apiKey,
      pdfEngine,
    };
  }

  const rawInput = opts.input ?? opts.codes ?? (opts.last ? base.input : undefined);
  if (!rawInput) {
    if (opts.last) {
      throw new Error('No saved input found in .nh_dl.json. Pass -i/--input at least once.');
    }
    return promptInteractive();
  }

  return {
    mode: 'download_file',
    input: rawInput,
    output,
    folderName,
    format,
    flat,
    concurrency,
    saveInfo,
    pdfEngine,
  };
}
