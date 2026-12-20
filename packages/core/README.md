# @nh-dl/core

Headless TypeScript/ESM library for nhentai API v2 access, Cloudflare DoH (`1.1.1.1`) networking, resilient gallery downloading, local storage helpers, and PDF/CBZ exporters.

Requires Node.js `>= 20.12.0`.

## Installation

```bash
pnpm add @nh-dl/core
# or: npm install @nh-dl/core
```

## Usage

```ts
import { NHentaiClient, downloadGallery } from '@nh-dl/core';
import { buildPdfFromImages, buildCbzFromImages } from '@nh-dl/core/exporters';

const client = new NHentaiClient({ apiKey: process.env.NHENTAI_API_KEY });

const result = await downloadGallery({
    galleryId: 177013,
    outputDir: './downloads',
    outputFormats: ['image', 'cbz'],
    client,
    onProgress: (event) => {
        console.log(`${event.done}/${event.total} (${event.speedLabel})`);
    },
});
```

## Exports

- `@nh-dl/core` — `NHentaiClient`, error classes, DoH/HTTP helpers (`resolveDoh`, `httpsGetBuffer`, `httpsDownloadToFile`), `downloadGallery`, `downloadFile`, `ConcurrencyLimiter`, code-list parsers (`parseCodes`, `parseCodesText`, `parseCodesSources`), storage helpers, PDF/CBZ exporters, state/credential helpers, and TypeScript types.
- `@nh-dl/core/exporters` — `buildPdfFromImages`, `buildCbzFromImages`, `resolvePdfEngine`, `isFastPdfAvailable`, `setupFastPdf`, and related helpers.

## Optional Native PDF Engine

PDF conversion uses a portable WASM WebP decoder (`@jsquash/webp` + `fast-png`) by default. To accelerate large `.webp` galleries, `sharp` is optionally loaded at runtime from `~/.nh-dl/native` (never bundled as a hard dependency).
