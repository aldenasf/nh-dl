export type FolderNamingScheme = 'both' | 'title' | 'code';
export type OutputFormat = 'image' | 'pdf' | 'both';
export type PdfEngineChoice = 'auto' | 'wasm' | 'native';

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
  format: OutputFormat;
  flat: boolean;
  concurrency: number;
}

export type RunMode =
  | 'download_file'
  | 'download_favorites'
  | 'export_favorites'
  | 'serve'
  | 'setup_fast_pdf';

export interface CliConfig {
  mode: RunMode;
  interactive?: boolean;
  input?: string;
  output: string;
  outputExplicit?: boolean;
  folderName: FolderNamingScheme;
  format: OutputFormat;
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
  serve?: boolean;
  pdfEngine?: PdfEngineChoice;
}
