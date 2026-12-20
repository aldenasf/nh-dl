import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const WEB_STATE_FILE = '.nh_dl_web.json';

const VALID_MODES = new Set(['vertical', 'single']);
const VALID_FITS = new Set(['width', 'height', 'original']);
const VALID_PAGE_TURNING = new Set(['right', 'left', 'entire']);
const VALID_JUMP_ON_TURN = new Set(['image', 'controls', 'none']);
const VALID_CENSOR_MODES = new Set(['show', 'hover', 'full']);
const MAX_UNSTARRED_HISTORY = 15;

export interface SearchHistoryEntry {
    query: string;
    starred: boolean;
    updated_at: string;
}

export interface WebReaderState {
    library_dir: string | null;
    bookmarks: string[];
    progress: Record<string, { page: number; updated_at: string }>;
    reader_prefs: {
        mode: string;
        fit: string;
        page_turning: string;
        zoom: number;
        jump_on_turn: string;
        scroll_speed: number;
    };
    censor_mode: string;
    search_history: SearchHistoryEntry[];
}

export function defaultWebState(): WebReaderState {
    return {
        library_dir: null,
        bookmarks: [],
        progress: {},
        reader_prefs: {
            mode: 'vertical',
            fit: 'width',
            page_turning: 'right',
            zoom: 100,
            jump_on_turn: 'image',
            scroll_speed: 4,
        },
        censor_mode: 'show',
        search_history: [],
    };
}

function normalizeSearchHistory(rawHistory: unknown): SearchHistoryEntry[] {
    if (!Array.isArray(rawHistory)) return [];
    const seen = new Set<string>();
    const cleaned: SearchHistoryEntry[] = [];

    for (const item of rawHistory) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const query = String(obj.query ?? '').trim();
        if (!query || seen.has(query)) continue;
        seen.add(query);
        const starred = Boolean(obj.starred);
        const updated_at = String(obj.updated_at ?? '').trim() || new Date().toISOString();
        cleaned.push({ query, starred, updated_at });
    }

    const result: SearchHistoryEntry[] = [];
    let unstarredCount = 0;
    for (const entry of cleaned) {
        if (entry.starred) {
            result.push(entry);
        } else if (unstarredCount < MAX_UNSTARRED_HISTORY) {
            result.push(entry);
            unstarredCount += 1;
        }
    }
    return result;
}

export function normalizeWebState(raw: unknown): WebReaderState {
    const state = defaultWebState();
    if (!raw || typeof raw !== 'object') return state;
    const obj = raw as Record<string, unknown>;

    if (typeof obj.library_dir === 'string' && obj.library_dir.trim()) {
        state.library_dir = obj.library_dir.trim();
    }

    if (Array.isArray(obj.bookmarks)) {
        const seen = new Set<string>();
        for (const item of obj.bookmarks) {
            const key = String(item ?? '').trim();
            if (key && !seen.has(key)) {
                seen.add(key);
                state.bookmarks.push(key);
            }
        }
    }

    if (obj.progress && typeof obj.progress === 'object' && !Array.isArray(obj.progress)) {
        for (const [rawKey, rawVal] of Object.entries(obj.progress as Record<string, unknown>)) {
            const key = rawKey.trim();
            if (!key || !rawVal || typeof rawVal !== 'object') continue;
            const val = rawVal as Record<string, unknown>;
            if (typeof val.page === 'number' && Number.isInteger(val.page) && val.page >= 1) {
                state.progress[key] = {
                    page: val.page,
                    updated_at: String(val.updated_at ?? '').trim() || new Date().toISOString(),
                };
            }
        }
    }

    if (obj.reader_prefs && typeof obj.reader_prefs === 'object') {
        const prefs = obj.reader_prefs as Record<string, unknown>;
        if (typeof prefs.mode === 'string' && VALID_MODES.has(prefs.mode)) {
            state.reader_prefs.mode = prefs.mode;
        }
        if (typeof prefs.fit === 'string' && VALID_FITS.has(prefs.fit)) {
            state.reader_prefs.fit = prefs.fit;
        }
        if (typeof prefs.page_turning === 'string' && VALID_PAGE_TURNING.has(prefs.page_turning)) {
            state.reader_prefs.page_turning = prefs.page_turning;
        }
        if (
            typeof prefs.zoom === 'number' &&
            Number.isInteger(prefs.zoom) &&
            prefs.zoom >= 100 &&
            prefs.zoom <= 300
        ) {
            state.reader_prefs.zoom = prefs.zoom;
        }
        if (typeof prefs.jump_on_turn === 'string' && VALID_JUMP_ON_TURN.has(prefs.jump_on_turn)) {
            state.reader_prefs.jump_on_turn = prefs.jump_on_turn;
        }
        if (
            typeof prefs.scroll_speed === 'number' &&
            Number.isInteger(prefs.scroll_speed) &&
            prefs.scroll_speed >= 1 &&
            prefs.scroll_speed <= 10
        ) {
            state.reader_prefs.scroll_speed = prefs.scroll_speed;
        }
    }

    if (typeof obj.censor_mode === 'string' && VALID_CENSOR_MODES.has(obj.censor_mode)) {
        state.censor_mode = obj.censor_mode;
    }

    state.search_history = normalizeSearchHistory(obj.search_history);
    return state;
}

export function loadWebState(statePath: string = WEB_STATE_FILE): WebReaderState {
    if (!fsSync.existsSync(statePath)) {
        return defaultWebState();
    }
    try {
        const raw = JSON.parse(fsSync.readFileSync(statePath, 'utf8'));
        return normalizeWebState(raw);
    } catch {
        return defaultWebState();
    }
}

export async function saveWebState(
    state: WebReaderState,
    statePath: string = WEB_STATE_FILE,
): Promise<WebReaderState> {
    const normalized = normalizeWebState(state);
    const resolved = path.resolve(statePath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const tmpPath = `${resolved}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(normalized, null, 2), 'utf8');
    await fs.rename(tmpPath, resolved);
    return normalized;
}

export async function updateWebState(
    patch: Record<string, unknown>,
    statePath: string = WEB_STATE_FILE,
): Promise<WebReaderState> {
    const current = loadWebState(statePath);

    if ('library_dir' in patch) {
        const rawDir = patch.library_dir;
        if (rawDir === null || (typeof rawDir === 'string' && !rawDir.trim())) {
            current.library_dir = null;
        } else if (typeof rawDir === 'string') {
            current.library_dir = rawDir.trim();
        }
    }

    if (typeof patch.toggle_bookmark === 'string' || typeof patch.toggle_bookmark === 'number') {
        const key = String(patch.toggle_bookmark).trim();
        if (key) {
            if (current.bookmarks.includes(key)) {
                current.bookmarks = current.bookmarks.filter((b) => b !== key);
            } else {
                current.bookmarks.push(key);
            }
        }
    }

    if (Array.isArray(patch.bookmarks)) {
        current.bookmarks = patch.bookmarks.map((b) => String(b));
    }

    if (patch.progress && typeof patch.progress === 'object' && !Array.isArray(patch.progress)) {
        for (const [rawKey, rawVal] of Object.entries(patch.progress as Record<string, unknown>)) {
            const key = rawKey.trim();
            if (!key) continue;
            if (rawVal === null) {
                delete current.progress[key];
            } else if (rawVal && typeof rawVal === 'object') {
                const val = rawVal as Record<string, unknown>;
                if (typeof val.page === 'number' && Number.isInteger(val.page) && val.page >= 1) {
                    current.progress[key] = {
                        page: val.page,
                        updated_at: new Date().toISOString(),
                    };
                }
            }
        }
    }

    if (patch.reader_prefs && typeof patch.reader_prefs === 'object') {
        const prefs = patch.reader_prefs as Record<string, unknown>;
        if (typeof prefs.mode === 'string' && VALID_MODES.has(prefs.mode)) {
            current.reader_prefs.mode = prefs.mode;
        }
        if (typeof prefs.fit === 'string' && VALID_FITS.has(prefs.fit)) {
            current.reader_prefs.fit = prefs.fit;
        }
        if (typeof prefs.page_turning === 'string' && VALID_PAGE_TURNING.has(prefs.page_turning)) {
            current.reader_prefs.page_turning = prefs.page_turning;
        }
        if (
            typeof prefs.zoom === 'number' &&
            Number.isInteger(prefs.zoom) &&
            prefs.zoom >= 100 &&
            prefs.zoom <= 300
        ) {
            current.reader_prefs.zoom = prefs.zoom;
        }
        if (typeof prefs.jump_on_turn === 'string' && VALID_JUMP_ON_TURN.has(prefs.jump_on_turn)) {
            current.reader_prefs.jump_on_turn = prefs.jump_on_turn;
        }
        if (
            typeof prefs.scroll_speed === 'number' &&
            Number.isInteger(prefs.scroll_speed) &&
            prefs.scroll_speed >= 1 &&
            prefs.scroll_speed <= 10
        ) {
            current.reader_prefs.scroll_speed = prefs.scroll_speed;
        }
    }

    if (typeof patch.censor_mode === 'string' && VALID_CENSOR_MODES.has(patch.censor_mode)) {
        current.censor_mode = patch.censor_mode;
    }

    const nowIso = new Date().toISOString();
    let history = [...current.search_history];

    if (typeof patch.add_search === 'string') {
        const q = patch.add_search.trim();
        if (q) {
            const existing = history.find((item) => item.query === q);
            const starred = existing ? existing.starred : false;
            history = history.filter((item) => item.query !== q);
            history.unshift({ query: q, starred, updated_at: nowIso });
        }
    }

    if (typeof patch.toggle_star_search === 'string') {
        const q = patch.toggle_star_search.trim();
        if (q) {
            const existing = history.find((item) => item.query === q);
            if (existing) {
                existing.starred = !existing.starred;
                existing.updated_at = nowIso;
            } else {
                history.unshift({ query: q, starred: true, updated_at: nowIso });
            }
        }
    }

    if (typeof patch.remove_search === 'string') {
        const q = patch.remove_search.trim();
        if (q) {
            history = history.filter((item) => item.query !== q);
        }
    }

    current.search_history = history;
    return saveWebState(current, statePath);
}
