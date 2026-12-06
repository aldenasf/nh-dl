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

export type RunMode =
    | 'download_file'
    | 'download_search'
    | 'download_favorites'
    | 'export_favorites'
    | 'serve'
    | 'setup';

export interface UserConfig {
    apiKey?: string;
    token?: string;
}

export interface CliConfig {
    mode: RunMode;
    interactive?: boolean;
    input?: string;
    inputSources?: string[];
    searchQuery?: string;
    searchSort?: SearchSort;
    searchLimit?: number;
    setupFastPdf?: boolean;
    output: string;
    outputExplicit?: boolean;
    folderName: FolderNamingScheme;
    formats: OutputFormat[];
    flat: boolean;
    concurrency: number;
    saveInfo: boolean;
    fullSync?: boolean;
    token?: string;
    apiKey?: string;
    exportFile?: string;
    port?: number;
    host?: string;
    expose?: boolean;
    pin?: string;
    serve?: boolean;
    pdfEngine?: PdfEngineChoice;
}
