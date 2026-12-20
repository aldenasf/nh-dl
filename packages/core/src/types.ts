export type FolderNamingScheme = 'both' | 'title' | 'code';
export type OutputFormat = 'image' | 'pdf' | 'cbz';
export type PdfEngineChoice = 'auto' | 'wasm' | 'native';
export type SearchSort = 'popular' | 'popular-today' | 'popular-week' | 'date';

export interface GalleryTitle {
    english: string;
    japanese: string;
    pretty: string;
}

export interface GalleryInfoJson {
    id: number;
    media_id: string;
    title: GalleryTitle;
    artists: string[];
    parodies: string[];
    characters: string[];
    groups: string[];
    languages: string[];
    categories: string[];
    tags: string[];
    pages: number;
    cover: string;
    downloaded_at: string;
}

export interface NormalizedImage {
    t: string;
    w: number;
    h: number;
    path?: string;
    number?: number;
}

export interface NormalizedGallery {
    id: number;
    mediaId: string;
    title: GalleryTitle;
    tags: Array<{ name: string; type: string }>;
    numPages: number;
    cover: NormalizedImage | null;
    pages: NormalizedImage[];
}

export interface CliState {
    input: string;
    output: string;
    folderName: FolderNamingScheme;
    formats: OutputFormat[];
    flat: boolean;
    concurrency: number;
}

export interface UserConfig {
    apiKey?: string;
    token?: string;
}

export interface GalleryProgressEvent {
    galleryId: number;
    title: string;
    label: string;
    done: number;
    total: number;
    bytes: number;
    speedBytesPerSec: number;
    speedLabel: string;
}

export interface GalleryProgressReporter {
    setGalleryProgress(label: string, done: number, total: number, speed: string): void;
    clearGalleryProgress(): void;
}
