import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import cliProgress from 'cli-progress';

export type LogKind = 'success' | 'skip' | 'error';

export interface LogEntry {
    kind: LogKind;
    index: number;
    total: number;
    code: number;
    detail: string;
}

export function getTerminalWidth(): number {
    if (typeof process.stdout.columns === 'number' && process.stdout.columns > 0) {
        return process.stdout.columns;
    }
    if (typeof process.stderr.columns === 'number' && process.stderr.columns > 0) {
        return process.stderr.columns;
    }
    return 80;
}

export function printBanner(subtitle?: string): void {
    const title = subtitle
        ? `${chalk.bold.magentaBright('nh-dl')}  ${chalk.dim(`•  ${subtitle}`)}`
        : chalk.bold.magentaBright('nh-dl');
    console.log(chalk.cyan('┌──────────────────────────────────────┐'));
    console.log(`${chalk.cyan('│')}  ${title}`);
    console.log(chalk.cyan('└──────────────────────────────────────┘'));
}

export function printInfo(text: string): void {
    console.log(`${chalk.cyan('›')} ${text}`);
}

export function printSuccess(text: string): void {
    console.log(`${chalk.green('✓')} ${text}`);
}

export function printWarning(text: string): void {
    console.log(`${chalk.yellow('!')} ${text}`);
}

export function printError(text: string): void {
    console.error(`${chalk.bold.red('×')} ${text}`);
}

export function printRule(title = ''): void {
    const width = Math.max(40, getTerminalWidth());
    if (!title) {
        console.log(chalk.dim('─'.repeat(Math.min(width, 80))));
        return;
    }
    const label = ` ${title} `;
    const side = Math.max(2, Math.floor((Math.min(width, 80) - label.length) / 2));
    console.log(chalk.dim(`${'─'.repeat(side)}${label}${'─'.repeat(side)}`));
}

export class BatchLogBuffer {
    public readonly entries: LogEntry[] = [];

    constructor(
        public readonly total: number,
        public readonly outputDir: string,
    ) {}

    add(kind: LogKind, index: number, total: number, code: number, detail: string): LogEntry {
        const entry: LogEntry = { kind, index, total, code, detail };
        this.entries.push(entry);
        return entry;
    }

    static truncate(text: string, maxLen: number): string {
        const clean = text.replace(/\s+/g, ' ').trim();
        if (clean.length <= maxLen) return clean;
        return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
    }

    formatEntry(entry: LogEntry, cols?: number): string {
        const width = cols ?? getTerminalWidth();
        const maxWidth = Math.max(40, width) - 2;

        const cleanDetail = entry.detail.replace(`-> [${entry.code}] `, '-> ');

        if (entry.kind === 'skip') {
            const plainPrefix = `↷ [${entry.index}/${entry.total}] [${entry.code}] `;
            const avail = Math.max(8, maxWidth - plainPrefix.length);
            const detail = BatchLogBuffer.truncate(cleanDetail, avail);
            return `${chalk.dim(`↷ [${entry.index}/${entry.total}]`)} ${chalk.cyan(`[${entry.code}]`)} ${chalk.dim(detail)}`;
        }

        if (entry.kind === 'error') {
            const plainPrefix = `× [${entry.index}/${entry.total}] [${entry.code}] `;
            const avail = Math.max(8, maxWidth - plainPrefix.length);
            const detail = BatchLogBuffer.truncate(cleanDetail, avail);
            return `${chalk.bold.red('×')} ${chalk.dim(`[${entry.index}/${entry.total}]`)} ${chalk.red(`[${entry.code}]`)} ${detail}`;
        }

        const plainPrefix = `✓ [${entry.index}/${entry.total}] [${entry.code}] `;
        const avail = Math.max(8, maxWidth - plainPrefix.length);
        const detail = BatchLogBuffer.truncate(cleanDetail, avail);
        return `${chalk.green('✓')} ${chalk.dim(`[${entry.index}/${entry.total}]`)} ${chalk.cyan(`[${entry.code}]`)} ${detail}`;
    }
}

function renderSolidBar(progress: number, width: number): string {
    const clamped = Math.max(0, Math.min(1, progress));
    const filled = Math.round(clamped * width);
    return chalk.cyan('█'.repeat(filled)) + chalk.dim('░'.repeat(Math.max(0, width - filled)));
}

export class ResizeAwareProgress {
    private multiBar: cliProgress.MultiBar | null = null;
    private galleryBar: cliProgress.SingleBar | null = null;
    private batchPrefix = '';
    private readonly isTty: boolean;

    constructor(_logBuffer?: BatchLogBuffer, _debounceMs = 150, isTtyOverride?: boolean) {
        this.isTty = isTtyOverride ?? Boolean(process.stdout.isTTY);
    }

    start(): void {
        if (!this.isTty || this.multiBar) return;
        this.multiBar = new cliProgress.MultiBar({
            stream: process.stdout,
            hideCursor: true,
            clearOnComplete: true,
            stopOnComplete: false,
            linewrap: false,
            fps: 10,
            barsize: 24,
            format: (_options, params, payload: { label?: string; speed?: string }) => {
                const cols = getTerminalWidth();
                const pct = Math.min(100, Math.round(params.progress * 100));
                const pctStr = pct === 100 ? chalk.green(`${pct}%`) : chalk.cyan(`${pct}%`);
                const statsPlain = `${params.value}/${params.total} ${pct}%`;
                const statsStyled = `${params.value}/${params.total} ${pctStr}`;
                const speedPlain = payload?.speed ? ` ${payload.speed}` : '';
                const speed = payload?.speed ? ` ${chalk.dim(payload.speed)}` : '';
                const rawLabel = payload?.label ?? '';
                const plainLabel = stripVTControlCharacters(rawLabel);

                const MIN_LABEL = 10;
                const MAX_LABEL = 50;
                const MIN_BAR = 8;
                const rightPlain = `${statsPlain}${speedPlain}`;
                const rightStyled = `${statsStyled}${speed}`;
                const rightWidth = Math.max(22, rightPlain.length);
                const rightCol = rightStyled + ' '.repeat(rightWidth - rightPlain.length);

                const avail = cols - (rightWidth + 4);
                const maxLabel = Math.min(MAX_LABEL, Math.max(MIN_LABEL, avail - MIN_BAR));
                const visibleLabelLen = Math.min(plainLabel.length, maxLabel);
                const barSize = Math.max(MIN_BAR, avail - visibleLabelLen);

                let label: string;
                if (plainLabel.length > maxLabel) {
                    const clipped = `${plainLabel.slice(0, Math.max(1, maxLabel - 1)).trimEnd()}…`;
                    const prefixMatch = clipped.match(/^(\[\d+\/\d+\]\s+)(\[\d+\])(.*)$/);
                    if (prefixMatch) {
                        label = `${chalk.dim(prefixMatch[1])}${chalk.cyan(prefixMatch[2])}${prefixMatch[3]}`;
                    } else {
                        const codeMatch = clipped.match(/^(\[\d+\])(.*)$/);
                        label = codeMatch ? `${chalk.cyan(codeMatch[1])}${codeMatch[2]}` : clipped;
                    }
                } else {
                    label = rawLabel;
                }

                const bar = renderSolidBar(params.progress, barSize);
                return `${chalk.cyan('›')} ${label} ${bar} ${rightCol}`;
            },
        });
    }

    stop(): void {
        if (this.multiBar) {
            this.multiBar.stop();
            this.multiBar = null;
            this.galleryBar = null;
        }
    }

    setBatchProgress(done: number, total: number): void {
        const activeIndex = Math.min(total, done + 1);
        this.batchPrefix = total > 0 ? chalk.dim(`[${activeIndex}/${total}] `) : '';
    }

    setGalleryProgress(label: string, done: number, total: number, speed: string): void {
        if (!this.multiBar) return;
        const payload = { label: `${this.batchPrefix}${label}`, speed };
        if (!this.galleryBar) {
            this.galleryBar = this.multiBar.create(total, done, payload);
        } else {
            this.galleryBar.setTotal(total);
            this.galleryBar.update(done, payload);
        }
    }

    clearGalleryProgress(): void {
        if (!this.multiBar || !this.galleryBar) return;
        this.multiBar.remove(this.galleryBar);
        this.galleryBar = null;
    }

    logLine(line: string): void {
        if (!this.multiBar) {
            console.log(line);
            return;
        }
        this.multiBar.log(`${line}\n`);
    }
}

export class SpinnerStatus {
    private timer: ReturnType<typeof setInterval> | null = null;
    private text: string;
    private idx = 0;
    private readonly isTty: boolean;

    constructor(initialText: string) {
        this.text = initialText;
        this.isTty = Boolean(process.stdout.isTTY);
        if (this.isTty) {
            const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'];
            this.timer = setInterval(() => {
                const frame = frames[this.idx % frames.length];
                this.idx += 1;
                process.stdout.write(`\r\x1b[2K${chalk.cyan(frame)} ${this.text}`);
            }, 90);
        } else {
            console.log(`${chalk.cyan('›')} ${this.text}`);
        }
    }

    update(nextText: string): void {
        this.text = nextText;
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
            process.stdout.write('\r\x1b[2K');
        }
    }
}

export function printBatchSummary(params: {
    total: number;
    succeeded: number;
    skipped: number;
    failed: number[];
    outputDir: string;
    failedFile?: string;
}): void {
    const { total, succeeded, skipped, failed, outputDir, failedFile } = params;
    const downloaded = succeeded - skipped;

    printRule('Summary');
    console.log(`  ${chalk.dim('Total queued     ')} ${chalk.bold(String(total))}`);
    console.log(`  ${chalk.dim('Downloaded       ')} ${chalk.green.bold(String(downloaded))}`);
    console.log(`  ${chalk.dim('Skipped (local)  ')} ${chalk.cyan.bold(String(skipped))}`);
    if (failed.length > 0) {
        console.log(`  ${chalk.dim('Failed           ')} ${chalk.bold.red(String(failed.length))}`);
    }
    console.log(`  ${chalk.dim('Output           ')} ${path.resolve(outputDir)}`);
    if (failedFile) {
        console.log('');
        printWarning(`Failed codes saved to ${chalk.bold(failedFile)}`);
    }
}
