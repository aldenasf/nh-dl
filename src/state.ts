import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CliState, FolderNamingScheme, OutputFormat } from './types.js';

export const STATE_FILE = '.nh_dl.json';

export const DEFAULT_STATE: CliState = {
  input: '',
  output: './downloads',
  folderName: 'both',
  format: 'image',
  flat: false,
  concurrency: 5,
};

function isFolderNaming(val: unknown): val is FolderNamingScheme {
  return val === 'both' || val === 'title' || val === 'code';
}

function isOutputFormat(val: unknown): val is OutputFormat {
  return val === 'image' || val === 'pdf' || val === 'both';
}

export function loadState(statePath: string = STATE_FILE): CliState {
  const state: CliState = { ...DEFAULT_STATE };
  if (!fsSync.existsSync(statePath)) {
    return state;
  }

  try {
    const raw = JSON.parse(fsSync.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return state;

    if (typeof raw.input === 'string') state.input = raw.input;
    if (typeof raw.output === 'string' && raw.output.trim()) state.output = raw.output;
    if (isFolderNaming(raw.folderName)) state.folderName = raw.folderName;
    if (isOutputFormat(raw.format)) state.format = raw.format;
    if (typeof raw.flat === 'boolean') state.flat = raw.flat;
    if (
      typeof raw.concurrency === 'number' &&
      Number.isInteger(raw.concurrency) &&
      raw.concurrency > 0
    ) {
      state.concurrency = raw.concurrency;
    }
  } catch {
    // Return defaults if state file is corrupt
  }

  return state;
}

export async function saveState(
  patch: Partial<CliState>,
  statePath: string = STATE_FILE,
): Promise<void> {
  const current = loadState(statePath);
  if (patch.input !== undefined) current.input = String(patch.input);
  if (patch.output !== undefined) current.output = String(patch.output);
  if (isFolderNaming(patch.folderName)) current.folderName = patch.folderName;
  if (isOutputFormat(patch.format)) current.format = patch.format;
  if (typeof patch.flat === 'boolean') current.flat = patch.flat;
  if (
    typeof patch.concurrency === 'number' &&
    Number.isInteger(patch.concurrency) &&
    patch.concurrency > 0
  ) {
    current.concurrency = patch.concurrency;
  }

  try {
    const dir = path.dirname(path.resolve(statePath));
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${statePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(current, null, 2), 'utf8');
    await fs.rename(tmpPath, statePath);
  } catch {
    // Non-fatal state write failure
  }
}
