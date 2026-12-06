import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CliState, FolderNamingScheme, OutputFormat, UserConfig } from './types.js';

export const STATE_FILE = '.nh_dl.json';

export const DEFAULT_STATE: CliState = {
    input: '',
    output: './downloads',
    folderName: 'both',
    formats: ['image'],
    flat: false,
    concurrency: 5,
};

function isFolderNaming(val: unknown): val is FolderNamingScheme {
    return val === 'both' || val === 'title' || val === 'code';
}

function isSingleFormat(val: unknown): val is OutputFormat {
    return val === 'image' || val === 'pdf' || val === 'cbz';
}

export function normalizeFormats(input: unknown): OutputFormat[] {
    const tokens: string[] = [];
    if (Array.isArray(input)) {
        for (const item of input) {
            if (typeof item === 'string') {
                tokens.push(...item.split(','));
            }
        }
    } else if (typeof input === 'string') {
        tokens.push(...input.split(','));
    }

    const out: OutputFormat[] = [];
    const seen = new Set<OutputFormat>();
    const add = (fmt: OutputFormat) => {
        if (!seen.has(fmt)) {
            seen.add(fmt);
            out.push(fmt);
        }
    };

    for (const raw of tokens) {
        const t = raw.trim().toLowerCase();
        if (!t) continue;
        if (t === 'both') {
            add('image');
            add('pdf');
        } else if (isSingleFormat(t)) {
            add(t);
        } else {
            throw new Error(`Invalid format "${raw.trim()}". Choose image, pdf, or cbz.`);
        }
    }

    return out;
}

export function loadState(statePath: string = STATE_FILE): CliState {
    const state: CliState = { ...DEFAULT_STATE, formats: [...DEFAULT_STATE.formats] };
    if (!fsSync.existsSync(statePath)) {
        return state;
    }

    try {
        const raw = JSON.parse(fsSync.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
        if (!raw || typeof raw !== 'object') return state;

        if (typeof raw.input === 'string') state.input = raw.input;
        if (typeof raw.output === 'string' && raw.output.trim()) state.output = raw.output;
        if (isFolderNaming(raw.folderName)) state.folderName = raw.folderName;
        if (Array.isArray(raw.formats)) {
            try {
                const parsed = normalizeFormats(raw.formats);
                if (parsed.length > 0) state.formats = parsed;
            } catch {
                // Ignore invalid persisted formats
            }
        } else if (typeof raw.format === 'string') {
            try {
                const parsed = normalizeFormats(raw.format);
                if (parsed.length > 0) state.formats = parsed;
            } catch {
                // Ignore invalid legacy format
            }
        }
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
    if (Array.isArray(patch.formats) && patch.formats.length > 0) {
        current.formats = normalizeFormats(patch.formats);
    }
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

export function getUserConfigPath(): string {
    return path.join(os.homedir(), '.nh-dl', 'config.json');
}

export function loadUserConfig(configPath: string = getUserConfigPath()): UserConfig {
    if (!fsSync.existsSync(configPath)) {
        return {};
    }
    try {
        const raw = JSON.parse(fsSync.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        if (!raw || typeof raw !== 'object') return {};
        const out: UserConfig = {};
        if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) out.apiKey = raw.apiKey.trim();
        if (typeof raw.token === 'string' && raw.token.trim()) out.token = raw.token.trim();
        return out;
    } catch {
        return {};
    }
}

export async function saveUserConfig(
    patch: Partial<UserConfig>,
    configPath: string = getUserConfigPath(),
): Promise<UserConfig> {
    const current = loadUserConfig(configPath);
    if ('apiKey' in patch) {
        if (patch.apiKey?.trim()) {
            current.apiKey = patch.apiKey.trim();
        } else {
            delete current.apiKey;
        }
    }
    if ('token' in patch) {
        if (patch.token?.trim()) {
            current.token = patch.token.trim();
        } else {
            delete current.token;
        }
    }

    const resolved = path.resolve(configPath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const tmpPath = `${resolved}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(current, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
    });
    await fs.rename(tmpPath, resolved);
    return current;
}

export function resolveCredentials(
    explicit?: { token?: string; apiKey?: string },
    configPath: string = getUserConfigPath(),
): { token?: string; apiKey?: string } {
    const saved = loadUserConfig(configPath);
    const apiKey = explicit?.apiKey?.trim() || process.env.NHENTAI_API_KEY?.trim() || saved.apiKey;
    const token =
        explicit?.token?.trim() ||
        process.env.NHENTAI_TOKEN?.trim() ||
        process.env.NHENTAI_SESSION_ID?.trim() ||
        saved.token;
    return { token, apiKey };
}
