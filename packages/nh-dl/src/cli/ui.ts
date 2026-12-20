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

export interface SpinnerOptions {
    isAttached?: () => boolean;
    isTty?: boolean;
    stream?: { write: (chunk: string) => unknown };
}

export class SpinnerStatus {
    private timer: ReturnType<typeof setInterval> | null = null;
    private text: string;
    private idx = 0;
    private hasWritten = false;
    private readonly isTty: boolean;
    private readonly isAttached: () => boolean;
    private readonly stream?: { write: (chunk: string) => unknown };

    constructor(initialText: string, options: SpinnerOptions = {}) {
        this.text = initialText;
        this.isTty = options.isTty ?? Boolean(process.stdout.isTTY);
        this.isAttached = options.isAttached ?? (() => true);
        this.stream = options.stream;
        if (this.isTty) {
            const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'];
            this.timer = setInterval(() => {
                if (!this.isAttached()) return;
                const frame = frames[this.idx % frames.length];
                this.idx += 1;
                this.hasWritten = true;
                (this.stream ?? process.stdout).write(`\r\x1b[2K${chalk.cyan(frame)} ${this.text}`);
            }, 90);
        } else if (this.isAttached()) {
            this.hasWritten = true;
            const line = `${chalk.cyan('›')} ${this.text}`;
            if (this.stream) {
                this.stream.write(`${line}\n`);
            } else {
                console.log(line);
            }
        }
    }

    update(nextText: string): void {
        this.text = nextText;
    }

    clearLine(): void {
        if (this.isTty && this.hasWritten) {
            (this.stream ?? process.stdout).write('\r\x1b[2K');
            this.hasWritten = false;
        }
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.isAttached()) {
            this.clearLine();
        }
    }
}

export function printBatchSummary(params: {
    total: number;
    succeeded: number;
    skipped: number;
    failed: number[];
    notAttempted?: number[];
    outputDir: string;
    failedFile?: string;
    notAttemptedFile?: string;
}): void {
    const {
        total,
        succeeded,
        skipped,
        failed,
        notAttempted = [],
        outputDir,
        failedFile,
        notAttemptedFile,
    } = params;
    const downloaded = succeeded - skipped;

    printRule('Summary');
    console.log(`  ${chalk.dim('Total queued     ')} ${chalk.bold(String(total))}`);
    console.log(`  ${chalk.dim('Downloaded       ')} ${chalk.green.bold(String(downloaded))}`);
    console.log(`  ${chalk.dim('Skipped (local)  ')} ${chalk.cyan.bold(String(skipped))}`);
    if (failed.length > 0) {
        console.log(`  ${chalk.dim('Failed           ')} ${chalk.bold.red(String(failed.length))}`);
    }
    if (notAttempted.length > 0) {
        console.log(
            `  ${chalk.dim('Not attempted    ')} ${chalk.yellow.bold(String(notAttempted.length))}`,
        );
    }
    console.log(`  ${chalk.dim('Output           ')} ${path.resolve(outputDir)}`);
    if (failedFile) {
        console.log('');
        printWarning(`Failed codes saved to ${chalk.bold(failedFile)}`);
    }
    if (notAttemptedFile) {
        if (!failedFile) console.log('');
        printWarning(`Unattempted codes saved to ${chalk.bold(notAttemptedFile)}`);
    }
}

export interface ProgressSink {
    start(): void;
    stop(): void;
    setBatchProgress(done: number, total: number): void;
    setGalleryProgress(label: string, done: number, total: number, speed: string): void;
    clearGalleryProgress(): void;
    logLine(line: string): void;
}

const MAX_BUFFERED_LOGS = 200;

export class AttachableProgress implements ProgressSink {
    public attached = true;
    public readonly bufferedLogs: string[] = [];
    private started = false;
    private activeSpinner: SpinnerStatus | null = null;
    private lastBatchDone = 0;
    private lastBatchTotal = 0;
    private lastGallery: { label: string; done: number; total: number; speed: string } | null =
        null;

    constructor(private readonly inner: ProgressSink) {}

    setActiveSpinner(spinner: SpinnerStatus | null): void {
        this.activeSpinner = spinner;
    }

    start(): void {
        this.started = true;
        if (this.attached) {
            this.inner.start();
        }
    }

    stop(): void {
        this.started = false;
        this.inner.stop();
    }

    detach(): void {
        if (!this.attached) return;
        this.attached = false;
        this.activeSpinner?.clearLine();
        this.inner.stop();
    }

    attach(replayCount = 10): void {
        if (this.attached) return;
        this.attached = true;
        if (this.started) {
            this.inner.start();
        }
        if (replayCount > 0 && this.bufferedLogs.length > 0) {
            const recent = this.bufferedLogs.slice(-replayCount);
            for (const line of recent) {
                this.inner.logLine(line);
            }
        }
        this.bufferedLogs.length = 0;
        if (this.lastBatchTotal > 0) {
            this.inner.setBatchProgress(this.lastBatchDone, this.lastBatchTotal);
        }
        if (this.lastGallery) {
            const { label, done, total, speed } = this.lastGallery;
            this.inner.setGalleryProgress(label, done, total, speed);
        }
    }

    setBatchProgress(done: number, total: number): void {
        this.lastBatchDone = done;
        this.lastBatchTotal = total;
        if (this.attached) {
            this.inner.setBatchProgress(done, total);
        }
    }

    setGalleryProgress(label: string, done: number, total: number, speed: string): void {
        this.lastGallery = { label, done, total, speed };
        if (this.attached) {
            this.inner.setGalleryProgress(label, done, total, speed);
        }
    }

    clearGalleryProgress(): void {
        this.lastGallery = null;
        if (this.attached) {
            this.inner.clearGalleryProgress();
        }
    }

    logLine(line: string): void {
        if (this.attached) {
            this.inner.logLine(line);
            return;
        }
        this.bufferedLogs.push(line);
        if (this.bufferedLogs.length > MAX_BUFFERED_LOGS) {
            this.bufferedLogs.shift();
        }
    }
}

export interface KeypressEvent {
    name?: string;
    ctrl?: boolean;
    meta?: boolean;
    shift?: boolean;
    sequence?: string;
}

export interface KeypressInputStream extends NodeJS.ReadableStream {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
}

export class TerminalKeyListener {
    private active = false;
    private prevRawMode = false;
    private escapeTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly handler: (chunk: Buffer | string) => void;

    constructor(
        private readonly onKey: (key: KeypressEvent) => void,
        private readonly stdin: KeypressInputStream = process.stdin,
        private readonly escapeTimeoutMs = 50,
    ) {
        this.handler = (chunk: Buffer | string) => {
            if (!this.active) return;
            const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            if (!str) return;

            if (this.escapeTimer) {
                clearTimeout(this.escapeTimer);
                this.escapeTimer = null;
                // A multi-byte escape sequence (e.g. arrow key \x1b[A) arrived; ignore the sequence.
                return;
            }

            if (str === '\x1b') {
                this.escapeTimer = setTimeout(() => {
                    this.escapeTimer = null;
                    if (this.active) {
                        this.onKey({ name: 'escape', sequence: '\x1b' });
                    }
                }, this.escapeTimeoutMs);
                return;
            }

            // If chunk starts with \x1b followed by other chars, it's an ANSI escape sequence (e.g. arrows)
            if (str.startsWith('\x1b') && str.length > 1) {
                return;
            }

            for (const ch of str) {
                if (!this.active) break;
                if (ch === '\x03') {
                    this.onKey({ ctrl: true, name: 'c', sequence: '\x03' });
                } else {
                    const lower = ch.toLowerCase();
                    if (lower === 'm' || lower === 'w' || lower === 'q') {
                        this.onKey({ name: lower, sequence: ch });
                    }
                }
            }
        };
    }

    start(): void {
        if (this.active) return;
        this.active = true;
        if (this.stdin.isTTY && typeof this.stdin.setRawMode === 'function') {
            this.prevRawMode = Boolean(this.stdin.isRaw);
            this.stdin.setRawMode(true);
        }
        this.stdin.resume?.();
        this.stdin.on('data', this.handler);
    }

    stop(): void {
        if (!this.active) return;
        this.active = false;
        if (this.escapeTimer) {
            clearTimeout(this.escapeTimer);
            this.escapeTimer = null;
        }
        this.stdin.removeListener('data', this.handler);
        if (this.stdin.isTTY && typeof this.stdin.setRawMode === 'function') {
            this.stdin.setRawMode(this.prevRawMode);
        }
        if (this.stdin === process.stdin) {
            this.stdin.pause?.();
        }
    }
}
