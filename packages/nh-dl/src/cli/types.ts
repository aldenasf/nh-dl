import type {
    FolderNamingScheme,
    NHentaiClient,
    OutputFormat,
    PdfEngineChoice,
    SearchSort,
} from '@nh-dl/core';
import type { RunningWebServer } from '../web/server.js';
import type { AttachableProgress, ProgressSink } from './ui.js';

export type RunMode =
    | 'download_file'
    | 'download_search'
    | 'download_favorites'
    | 'export_favorites'
    | 'serve'
    | 'setup';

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

export interface DownloadRuntimeOptions {
    client?: NHentaiClient;
    progress?: ProgressSink;
    signal?: AbortSignal;
    getWebServer?: () => RunningWebServer | null;
    manageWebServer?: boolean;
    manageSigInt?: boolean;
    rescanIntervalMs?: number;
    suppressSummary?: boolean | (() => boolean);
    onProgressUpdate?: (stats: {
        done: number;
        total: number;
        succeeded: number;
        skipped: number;
        failed: number[];
        notAttempted: number[];
    }) => void;
}

export interface DownloadJob {
    config: CliConfig;
    progress: AttachableProgress;
    abortController: AbortController;
    phase: 'fetching' | 'downloading' | 'finished';
    done: number;
    total: number;
    succeeded: number;
    skipped: number;
    failed: number[];
    notAttempted: number[];
    interrupted: boolean;
    errorMessage?: string;
    promise: Promise<void>;
}
