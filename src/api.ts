import fs from 'node:fs/promises';
import path from 'node:path';
import { type HttpResponseResult, httpsGetBuffer } from './dns.js';
import type { NormalizedGallery, NormalizedImage, SearchSort } from './types.js';

const BASE_URL = 'https://nhentai.net/api/v2';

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
        : Array.isArray(legacyImages?.pages)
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

export type HttpGetFn = (
    url: string,
    options?: { headers?: Record<string, string>; timeoutMs?: number },
) => Promise<HttpResponseResult>;

export interface NHentaiClientOptions {
    token?: string;
    apiKey?: string;
    baseUrl?: string;
    httpGet?: HttpGetFn;
}

export class NHentaiClient {
    private readonly authHeader?: string;
    private readonly baseUrl: string;
    private readonly httpGet: HttpGetFn;

    constructor(options: NHentaiClientOptions = {}) {
        this.baseUrl = options.baseUrl ?? BASE_URL;
        this.httpGet = options.httpGet ?? httpsGetBuffer;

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

    private async requestJson<T>(endpoint: string): Promise<T> {
        const headers: Record<string, string> = {
            'User-Agent': 'nh-dl.js/1.0 (+https://www.npmjs.com/package/nh-dl)',
            Accept: 'application/json',
        };
        if (this.authHeader) {
            headers.Authorization = this.authHeader;
        }

        const res = await this.httpGet(`${this.baseUrl}${endpoint}`, {
            headers,
            timeoutMs: 30000,
        });

        if (res.status === 401 || res.status === 403) {
            throw new UnauthorizedError();
        }
        if (res.status === 404) {
            throw new NotFoundError();
        }
        if (res.status < 200 || res.status >= 300) {
            throw new NHentaiApiError(`HTTP ${res.status} from nhentai API`, res.status);
        }

        try {
            return JSON.parse(res.body.toString('utf8')) as T;
        } catch {
            throw new NHentaiApiError('Failed to parse JSON response from nhentai API', res.status);
        }
    }

    async getGallery(galleryId: number | string): Promise<NormalizedGallery> {
        const raw = await this.requestJson<Record<string, unknown>>(
            `/galleries/${encodeURIComponent(String(galleryId))}`,
        );
        return normalizeGalleryPayload(raw);
    }

    async getMe(): Promise<UserProfile> {
        const raw = await this.requestJson<Record<string, unknown>>('/user');
        return {
            id: Number(raw.id ?? 0),
            username: String(raw.username ?? 'user'),
        };
    }

    async getFavoritesPage(page = 1): Promise<FavoritesPage> {
        const raw = await this.requestJson<Record<string, unknown>>(`/favorites?page=${page}`);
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
        options: { maxPages?: number; delayMs?: number } = {},
    ): AsyncGenerator<number[]> {
        const { maxPages, delayMs = 1000 } = options;
        let page = 1;

        while (true) {
            const res = await this.getFavoritesPage(page);
            if (res.ids.length === 0) break;

            yield res.ids;

            if (!res.hasNext) break;
            if (maxPages && page >= maxPages) break;

            page += 1;
            if (delayMs > 0) {
                await new Promise((r) => setTimeout(r, delayMs));
            }
        }
    }

    async searchGalleriesPage(
        query: string,
        options: { sort?: SearchSort; page?: number } = {},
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
        const raw = await this.requestJson<Record<string, unknown>>(`/search?${params.toString()}`);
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
        options: { sort?: SearchSort; limit?: number; delayMs?: number } = {},
    ): AsyncGenerator<number[]> {
        const { sort, limit, delayMs = 1000 } = options;
        let page = 1;
        let collected = 0;

        while (true) {
            const res = await this.searchGalleriesPage(query, { sort, page });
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
            if (delayMs > 0) {
                await new Promise((r) => setTimeout(r, delayMs));
            }
        }
    }
}

export async function exportFavoritesToFile(codes: number[], outputFile: string): Promise<void> {
    await fs.mkdir(path.dirname(path.resolve(outputFile)), { recursive: true });
    const content = codes.length > 0 ? `${codes.join('\n')}\n` : '';
    await fs.writeFile(outputFile, content, 'utf8');
}
