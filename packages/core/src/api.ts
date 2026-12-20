import fs from 'node:fs/promises';
import path from 'node:path';
import { type HttpResponseResult, httpsGetBuffer } from './dns.js';
import type { NormalizedGallery, NormalizedImage, SearchSort } from './types.js';

const BASE_URL = 'https://nhentai.net/api/v2';
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_RETRY_MAX_DELAY_MS = 15000;

export class NHentaiApiError extends Error {
    constructor(
        message: string,
        public readonly statusCode: number,
    ) {
        super(message);
        this.name = 'NHentaiApiError';
    }
}

export class UnauthorizedError extends NHentaiApiError {
    constructor(message = 'Authentication failed. Please check your session token or API key.') {
        super(message, 401);
        this.name = 'UnauthorizedError';
    }
}

export class NotFoundError extends NHentaiApiError {
    constructor(message = 'Gallery not found (404)') {
        super(message, 404);
        this.name = 'NotFoundError';
    }
}

interface RawImageShape {
    t?: string;
    w?: number;
    h?: number;
    path?: string;
    number?: number;
}

function normalizeImage(raw: unknown): NormalizedImage | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as RawImageShape;
    return {
        t: typeof obj.t === 'string' ? obj.t : '',
        w: typeof obj.w === 'number' ? obj.w : 0,
        h: typeof obj.h === 'number' ? obj.h : 0,
        path: typeof obj.path === 'string' ? obj.path : undefined,
        number: typeof obj.number === 'number' ? obj.number : undefined,
    };
}

export function normalizeGalleryPayload(raw: Record<string, unknown>): NormalizedGallery {
    const id = Number(raw.id);
    const mediaId = String(raw.media_id ?? '');

    const rawTitle = (raw.title && typeof raw.title === 'object' ? raw.title : {}) as Record<
        string,
        unknown
    >;
    const english = String(rawTitle.english ?? raw.english_title ?? '');
    const japanese = String(rawTitle.japanese ?? raw.japanese_title ?? '');
    const pretty = String(rawTitle.pretty ?? english);

    const legacyImages = (
        raw.images && typeof raw.images === 'object' ? raw.images : null
    ) as Record<string, unknown> | null;

    const rawCover =
        typeof raw.cover === 'string'
            ? { path: raw.cover }
            : (raw.cover ?? legacyImages?.cover ?? null);
    const rawPages = Array.isArray(raw.pages)
        ? raw.pages
        : legacyImages && Array.isArray(legacyImages.pages)
          ? legacyImages.pages
          : [];

    const pages = rawPages
        .map((p) => normalizeImage(p))
        .filter((p): p is NormalizedImage => p !== null);

    const tags = Array.isArray(raw.tags)
        ? raw.tags
              .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
              .map((t) => ({
                  name: String(t.name ?? ''),
                  type: String(t.type ?? ''),
              }))
        : [];

    const numPages =
        typeof raw.num_pages === 'number' && Number.isFinite(raw.num_pages)
            ? raw.num_pages
            : pages.length;

    return {
        id,
        mediaId,
        title: { english, japanese, pretty },
        tags,
        numPages,
        cover: normalizeImage(rawCover),
        pages,
    };
}

export interface UserProfile {
    id: number;
    username: string;
}

export interface FavoritesPage {
    ids: number[];
    hasNext: boolean;
}

export function createAbortError(): Error {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    return err;
}

export function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

export type HttpGetFn = (
    url: string,
    options?: { headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
) => Promise<HttpResponseResult>;

export interface NHentaiClientOptions {
    token?: string;
    apiKey?: string;
    baseUrl?: string;
    httpGet?: HttpGetFn;

    maxRetries?: number;
    retryBaseDelayMs?: number;
    retryMaxDelayMs?: number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(createAbortError());
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export function sleepWithSignal(
    ms: number,
    sleepFn: (ms: number, signal?: AbortSignal) => Promise<void> = defaultSleep,
    signal?: AbortSignal,
): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(createAbortError());
    }
    if (ms <= 0) {
        return Promise.resolve();
    }
    if (!signal) {
        return sleepFn(ms);
    }

    return new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) return;
            settled = true;
            reject(createAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });

        void sleepFn(ms, signal).then(
            () => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                resolve();
            },
            (err) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

export function calculateBackoffMs(
    attempt: number,
    baseDelayMs: number,
    maxDelayMs: number,
    random: () => number = Math.random,
): number {
    const exponential = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
    const jitter = exponential * 0.2;
    const jittered = exponential - jitter + random() * jitter * 2;
    return Math.max(0, Math.min(jittered, maxDelayMs));
}

export function parseRetryAfterMs(
    value: string | string[] | undefined,
    nowMs = Date.now(),
): number | null {
    const raw = Array.isArray(value) ? value[0] : value;
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    if (/^\d+$/.test(trimmed)) {
        const seconds = Number(trimmed);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return seconds * 1000;
        }
    }

    const dateMs = Date.parse(trimmed);
    if (!Number.isNaN(dateMs)) {
        return Math.max(0, dateMs - nowMs);
    }

    return null;
}

function getHeader(
    headers: Record<string, string | string[] | undefined>,
    name: string,
): string | string[] | undefined {
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === target) return value;
    }
    return undefined;
}

function isRetryableStatus(status: number): boolean {
    return status === 429 || (status >= 500 && status < 600);
}

function getErrorCode(error: unknown): string | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
}

export function isRetryableNetworkError(error: unknown): boolean {
    if (isAbortError(error)) return false;
    if (!(error instanceof Error)) return false;
    const message = error.message.toLowerCase();
    if (message.includes('timed out') || message.includes('timeout')) {
        return true;
    }

    const code = getErrorCode(error);
    if (!code) return false;
    return [
        'ETIMEDOUT',
        'ECONNRESET',
        'ECONNABORTED',
        'EPIPE',
        'ECONNREFUSED',
        'EHOSTUNREACH',
        'ENETUNREACH',
        'EAI_AGAIN',
    ].includes(code);
}

export class NHentaiClient {
    private readonly authHeader?: string;
    private readonly baseUrl: string;
    private readonly httpGet: HttpGetFn;
    private readonly maxRetries: number;
    private readonly retryBaseDelayMs: number;
    private readonly retryMaxDelayMs: number;
    private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

    constructor(options: NHentaiClientOptions = {}) {
        this.baseUrl = options.baseUrl ?? BASE_URL;
        this.httpGet = options.httpGet ?? httpsGetBuffer;
        this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
        this.retryBaseDelayMs = Math.max(
            0,
            options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
        );
        this.retryMaxDelayMs = Math.max(0, options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS);
        this.sleep = options.sleep ?? defaultSleep;

        let rawToken = (options.token ?? '').trim();
        let rawKey = (options.apiKey ?? '').trim();
        if (rawToken.startsWith('User ')) rawToken = rawToken.slice(5).trim();
        if (rawKey.startsWith('Key ')) rawKey = rawKey.slice(4).trim();

        if (rawKey) {
            this.authHeader = `Key ${rawKey}`;
        } else if (rawToken) {
            this.authHeader = `User ${rawToken}`;
        }
    }
    private async requestJson<T>(endpoint: string, signal?: AbortSignal): Promise<T> {
        if (signal?.aborted) {
            throw createAbortError();
        }

        const headers: Record<string, string> = {
            'User-Agent': 'nh-dl.js/1.0 (+https://www.npmjs.com/package/nh-dl)',
            Accept: 'application/json',
        };
        if (this.authHeader) {
            headers.Authorization = this.authHeader;
        }

        const url = `${this.baseUrl}${endpoint}`;
        const maxAttempts = this.maxRetries + 1;
        let lastError: unknown;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (signal?.aborted) {
                throw createAbortError();
            }

            const isLastAttempt = attempt === maxAttempts - 1;
            try {
                const res = await this.httpGet(url, {
                    headers,
                    timeoutMs: 30000,
                    signal,
                });

                if (res.status === 401 || res.status === 403) {
                    throw new UnauthorizedError();
                }
                if (res.status === 404) {
                    throw new NotFoundError();
                }

                if (res.status >= 200 && res.status < 300) {
                    try {
                        return JSON.parse(res.body.toString('utf8')) as T;
                    } catch {
                        throw new NHentaiApiError(
                            'Failed to parse JSON response from nhentai API',
                            res.status,
                        );
                    }
                }

                const error = new NHentaiApiError(
                    `HTTP ${res.status} from nhentai API`,
                    res.status,
                );
                if (!isRetryableStatus(res.status) || isLastAttempt) {
                    throw error;
                }

                const retryAfterMs = parseRetryAfterMs(getHeader(res.headers, 'retry-after'));
                const delayMs =
                    retryAfterMs !== null
                        ? Math.min(retryAfterMs, this.retryMaxDelayMs)
                        : calculateBackoffMs(attempt, this.retryBaseDelayMs, this.retryMaxDelayMs);
                await sleepWithSignal(delayMs, this.sleep, signal);
            } catch (error) {
                if (isAbortError(error) || signal?.aborted) {
                    throw isAbortError(error) ? error : createAbortError();
                }
                if (error instanceof UnauthorizedError || error instanceof NotFoundError) {
                    throw error;
                }
                if (error instanceof NHentaiApiError) {
                    throw error;
                }

                lastError = error;
                if (!isRetryableNetworkError(error) || isLastAttempt) {
                    throw error;
                }

                const delayMs = calculateBackoffMs(
                    attempt,
                    this.retryBaseDelayMs,
                    this.retryMaxDelayMs,
                );
                await sleepWithSignal(delayMs, this.sleep, signal);
            }
        }

        throw lastError instanceof Error
            ? lastError
            : new NHentaiApiError('nhentai API request failed after retries', 0);
    }

    async getGallery(
        galleryId: number | string,
        options: { signal?: AbortSignal } = {},
    ): Promise<NormalizedGallery> {
        const raw = await this.requestJson<Record<string, unknown>>(
            `/galleries/${encodeURIComponent(String(galleryId))}`,
            options.signal,
        );
        return normalizeGalleryPayload(raw);
    }

    async getMe(options: { signal?: AbortSignal } = {}): Promise<UserProfile> {
        const raw = await this.requestJson<Record<string, unknown>>('/user', options.signal);
        return {
            id: Number(raw.id ?? 0),
            username: String(raw.username ?? 'user'),
        };
    }

    async getFavoritesPage(
        page = 1,
        options: { signal?: AbortSignal } = {},
    ): Promise<FavoritesPage> {
        const raw = await this.requestJson<Record<string, unknown>>(
            `/favorites?page=${page}`,
            options.signal,
        );
        const list = (raw.result ?? raw.data ?? raw.items ?? []) as Array<Record<string, unknown>>;
        const ids = Array.isArray(list)
            ? list.map((item) => Number(item.id)).filter((id) => Number.isInteger(id) && id > 0)
            : [];

        const lastPage =
            typeof raw.last_page === 'number'
                ? raw.last_page
                : typeof raw.num_pages === 'number'
                  ? raw.num_pages
                  : undefined;
        const perPage = typeof raw.per_page === 'number' ? raw.per_page : undefined;
        const total =
            typeof raw.total === 'number'
                ? raw.total
                : typeof raw.count === 'number'
                  ? raw.count
                  : undefined;

        let hasNext = false;
        if (typeof raw.has_more === 'boolean') {
            hasNext = raw.has_more;
        } else if (lastPage !== undefined) {
            hasNext = page < lastPage;
        } else if (total !== undefined && perPage !== undefined) {
            hasNext = page * perPage < total;
        }

        if (ids.length === 0 || (perPage !== undefined && ids.length < perPage)) {
            hasNext = false;
        }

        return { ids, hasNext };
    }

    async *fetchAllFavoriteIds(
        options: { maxPages?: number; delayMs?: number; signal?: AbortSignal } = {},
    ): AsyncGenerator<number[]> {
        const { maxPages, delayMs = 1000, signal } = options;
        let page = 1;

        while (true) {
            if (signal?.aborted) {
                throw createAbortError();
            }
            const res = await this.getFavoritesPage(page, { signal });
            if (res.ids.length === 0) break;

            yield res.ids;

            if (!res.hasNext) break;
            if (maxPages && page >= maxPages) break;

            page += 1;
            await sleepWithSignal(delayMs, this.sleep, signal);
        }
    }

    async searchGalleriesPage(
        query: string,
        options: { sort?: SearchSort; page?: number; signal?: AbortSignal } = {},
    ): Promise<FavoritesPage> {
        const trimmed = query.trim();
        if (!trimmed) {
            throw new Error('Search query cannot be empty.');
        }
        const params = new URLSearchParams({ query: trimmed });
        if (options.sort && options.sort !== 'date') {
            params.set('sort', options.sort);
        }
        if (options.page && options.page > 1) {
            params.set('page', String(options.page));
        }

        const page = options.page ?? 1;
        const raw = await this.requestJson<Record<string, unknown>>(
            `/search?${params.toString()}`,
            options.signal,
        );
        const list = (raw.result ?? raw.data ?? raw.items ?? []) as Array<Record<string, unknown>>;
        const ids = Array.isArray(list)
            ? list.map((item) => Number(item.id)).filter((id) => Number.isInteger(id) && id > 0)
            : [];

        const lastPage =
            typeof raw.last_page === 'number'
                ? raw.last_page
                : typeof raw.num_pages === 'number'
                  ? raw.num_pages
                  : undefined;
        const hasNext =
            typeof raw.has_more === 'boolean'
                ? raw.has_more
                : lastPage !== undefined
                  ? page < lastPage
                  : false;

        return { ids, hasNext: ids.length > 0 && hasNext };
    }

    async *fetchSearchIds(
        query: string,
        options: { sort?: SearchSort; limit?: number; delayMs?: number; signal?: AbortSignal } = {},
    ): AsyncGenerator<number[]> {
        const { sort, limit, delayMs = 1000, signal } = options;
        let page = 1;
        let collected = 0;

        while (true) {
            if (signal?.aborted) {
                throw createAbortError();
            }
            const res = await this.searchGalleriesPage(query, { sort, page, signal });
            if (res.ids.length === 0) break;

            const slice =
                limit !== undefined && limit > 0
                    ? res.ids.slice(0, Math.max(0, limit - collected))
                    : res.ids;
            if (slice.length > 0) {
                yield slice;
                collected += slice.length;
            }

            if (limit !== undefined && limit > 0 && collected >= limit) break;
            if (!res.hasNext) break;

            page += 1;
            await sleepWithSignal(delayMs, this.sleep, signal);
        }
    }
}

export async function exportFavoritesToFile(codes: number[], outputFile: string): Promise<void> {
    await fs.mkdir(path.dirname(path.resolve(outputFile)), { recursive: true });
    const content = codes.length > 0 ? `${codes.join('\n')}\n` : '';
    await fs.writeFile(outputFile, content, 'utf8');
}
