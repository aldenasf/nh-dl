import path from 'node:path';
import chalk from 'chalk';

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
  console.log(`${chalk.cyan('ℹ')} ${text}`);
}

export function printSuccess(text: string): void {
  console.log(`${chalk.green('✔')} ${text}`);
}

export function printWarning(text: string): void {
  console.log(`${chalk.yellow('⚠')} ${text}`);
}

export function printError(text: string): void {
  console.error(`${chalk.bold.red('✖')} ${text}`);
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

    if (entry.kind === 'skip') {
      const plainPrefix = `↷ [${entry.index}/${entry.total}] ${entry.code} `;
      const avail = Math.max(8, maxWidth - plainPrefix.length);
      const detail = BatchLogBuffer.truncate(entry.detail, avail);
      return `${chalk.dim(`↷ [${entry.index}/${entry.total}]`)} ${chalk.cyan(String(entry.code))} ${chalk.dim(detail)}`;
    }

    if (entry.kind === 'error') {
      const plainPrefix = `✖ [${entry.index}/${entry.total}] [${entry.code}] `;
      const avail = Math.max(8, maxWidth - plainPrefix.length);
      const detail = BatchLogBuffer.truncate(entry.detail, avail);
      return `${chalk.bold.red('✖')} ${chalk.dim(`[${entry.index}/${entry.total}]`)} ${chalk.red(`[${entry.code}]`)} ${detail}`;
    }

    const plainPrefix = `✔ [${entry.index}/${entry.total}] ${entry.code} `;
    const avail = Math.max(8, maxWidth - plainPrefix.length);
    const detail = BatchLogBuffer.truncate(entry.detail, avail);
    return `${chalk.green('✔')} ${chalk.dim(`[${entry.index}/${entry.total}]`)} ${chalk.cyan(String(entry.code))} ${detail}`;
  }

  renderToAnsi(cols: number): string {
    const lines: string[] = [];
    lines.push(chalk.cyan('┌──────────────────────────────────────┐'));
    lines.push(`${chalk.cyan('│')}  ${chalk.bold.magentaBright('nh-dl')}`);
    lines.push(chalk.cyan('└──────────────────────────────────────┘'));
    lines.push(`${chalk.cyan('ℹ')} Queued ${chalk.bold(String(this.total))} codes for download.`);
    lines.push(`${chalk.cyan('ℹ')} Output folder: ${chalk.dim(path.resolve(this.outputDir))}`);
    lines.push(chalk.dim('─'.repeat(Math.min(Math.max(40, cols), 80))));
    for (const entry of this.entries) {
      lines.push(this.formatEntry(entry, cols));
    }
    return `${lines.join('\n')}\n`;
  }
}

export interface ProgressTaskState {
  label: string;
  done: number;
  total: number;
  speed?: string;
}

export class ResizeAwareProgress {
  private lastCols = getTerminalWidth();
  private pendingCols: number | null = null;
  private lastResizeAt = 0;
  private redrawing = false;
  private activeLines = 0;
  private batchTask: ProgressTaskState | null = null;
  private galleryTask: ProgressTaskState | null = null;
  private spinnerIdx = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly isTty: boolean;

  constructor(
    private readonly logBuffer?: BatchLogBuffer,
    private readonly debounceMs = 150,
    isTtyOverride?: boolean,
  ) {
    this.isTty = isTtyOverride ?? Boolean(process.stdout.isTTY);
  }

  shouldRedrawOnResize(cols: number, now = Date.now()): boolean {
    if (!this.logBuffer || this.redrawing) return false;
    if (cols === this.lastCols) {
      this.pendingCols = null;
      return false;
    }
    if (this.pendingCols !== cols) {
      this.pendingCols = cols;
      this.lastResizeAt = now;
      return false;
    }
    if (now - this.lastResizeAt < this.debounceMs) {
      return false;
    }
    this.lastCols = cols;
    this.pendingCols = null;
    return true;
  }

  start(): void {
    if (!this.isTty) return;
    this.timer = setInterval(() => {
      this.spinnerIdx = (this.spinnerIdx + 1) % 4;
      this.renderLive();
    }, 120);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.isTty) {
      this.clearLiveBlock();
    }
  }

  setBatchProgress(done: number, total: number): void {
    this.batchTask = { label: chalk.bold.magenta('Batch'), done, total };
    this.renderLive();
  }

  setGalleryProgress(label: string, done: number, total: number, speed: string): void {
    this.galleryTask = { label, done, total, speed };
    this.renderLive();
  }

  clearGalleryProgress(): void {
    this.galleryTask = null;
    this.renderLive();
  }

  logLine(line: string): void {
    if (!this.isTty) {
      console.log(line);
      return;
    }
    this.clearLiveBlock();
    process.stdout.write(`${line}\n`);
    this.renderLive();
  }

  private clearLiveBlock(): void {
    if (!this.isTty || this.activeLines === 0) return;
    process.stdout.write(`\x1b[${this.activeLines}A\x1b[0J`);
    this.activeLines = 0;
  }

  private renderTaskLine(task: ProgressTaskState, cols: number): string {
    const spinnerFrames = ['⠋', '⠙', '⠹', '⠸'];
    const spin = chalk.cyan(spinnerFrames[this.spinnerIdx % spinnerFrames.length]);
    const pct = task.total > 0 ? Math.min(100, Math.round((task.done / task.total) * 100)) : 0;
    const countStr = `${task.done}/${task.total}`;
    const speedStr = task.speed ? chalk.dim(` ${task.speed}`) : '';
    const descWidth = Math.max(10, Math.min(34, Math.floor(cols / 3), cols - 44));
    const barWidth = Math.max(8, Math.min(30, cols - (36 + descWidth)));
    const filled = task.total > 0 ? Math.round((task.done / task.total) * barWidth) : 0;
    const bar =
      chalk.cyan('━'.repeat(filled)) + chalk.dim('─'.repeat(Math.max(0, barWidth - filled)));

    return `${spin} ${task.label} ${bar} ${countStr} ${pct}%${speedStr}`;
  }

  private renderLive(): void {
    if (!this.isTty) return;
    const cols = getTerminalWidth();

    if (this.shouldRedrawOnResize(cols) && this.logBuffer) {
      this.redrawing = true;
      try {
        const rendered = this.logBuffer.renderToAnsi(cols);
        process.stdout.write(`\x1b[2J\x1b[3J\x1b[H${rendered}`);
        this.activeLines = 0;
      } finally {
        this.redrawing = false;
      }
    }

    const lines: string[] = [];
    if (this.batchTask) lines.push(this.renderTaskLine(this.batchTask, cols));
    if (this.galleryTask) lines.push(this.renderTaskLine(this.galleryTask, cols));

    this.clearLiveBlock();
    if (lines.length > 0) {
      process.stdout.write(`${lines.join('\n')}\n`);
      this.activeLines = lines.length;
    }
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
      console.log(`${chalk.cyan('ℹ')} ${this.text}`);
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
