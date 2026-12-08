# AGENTS.md

Guidance for coding agents working in the `nh-dl` repository.

## Project Overview

`nh-dl` is a TypeScript (ESM, Node.js `>=20.12.0`) CLI batch downloader and local offline web reader for nhentai galleries. It uses native `node:http`/`node:https`, zero frontend frameworks, and Node's built-in test runner.

## Commands

Run these before finishing any change:

```bash
pnpm run lint     # Biome lint + format check (excludes src/web/static)
pnpm run format   # Auto-format with Biome
pnpm run build    # Compile TypeScript to dist/ and copy src/web/static assets
pnpm test         # Build, compile tests to .test-dist/, copy static assets, run node:test
```

`prepublishOnly` runs `pnpm run lint && pnpm test`.

## Repository Layout

- `bin/cli.ts` — CLI binary entrypoint (`dist/bin/cli.js`), invokes `main()`.
- `scripts/copy-assets.mjs` — Copies `src/web/static/` into `dist/` or `.test-dist/`.
- `src/cli.ts` — `commander` subcommands (`download`/`dl`, `search`, `favorites`/`fav`, `serve`, `setup`/`setup-fast-pdf`), input/code parsing, dynamic `package.json` version lookup, custom help output.
- `src/interactive.ts` — `@clack/prompts` interactive session loop (`runInteractiveSession`), return-to-menu navigation (`BackToMenuError`), background download & Web UI management (`m`/`Esc`/`w`/`q` hotkeys), and setup wizard.
- `src/main.ts` — Top-level orchestration (`runApp`, `downloadCodesList`, `startDownloadJob`, search/favorites/setup/serve handlers, `SIGINT` abort handling, `failed_codes.txt`).
- `src/api.ts` — `NHentaiClient` for `https://nhentai.net/api/v2`, payload normalization, auth headers (`Key ...` / `User ...`), paginated async generators, retry with exponential backoff (`429`/`5xx`, honoring `Retry-After`), and `AbortSignal` support.
- `src/dns.ts` — Cloudflare DoH (`1.1.1.1`) custom `lookup` for `*.nhentai.net`, `httpsGetBuffer` (with `AbortSignal`), and `httpsDownloadToFile` (streaming download with atomic `.tmp` rename and `AbortSignal`).
- `src/downloader.ts` — `ConcurrencyLimiter`, CDN mirror rotation (`IMAGE_MIRRORS`, `THUMB_MIRRORS`), 404 alternate-extension fallback, metadata extraction, and `downloadGallery`.
- `src/storage.ts` — Windows-safe filename sanitization, natural numeric filename sorting (`compareFilenames`), folder naming (`both`/`title`/`code`), `info.json` writes, and fast-skip `scanCompletedIds`.
- `src/pdf.ts` — PDF builder (`pdf-lib`) using portable WASM WebP decoding (`@jsquash/webp` + `fast-png`) or optional native `sharp` installed into `~/.nh-dl/native`.
- `src/cbz.ts` — Store-mode (`level: 0`) `.cbz` archive builder via `fflate` with `ComicInfo.xml`.
- `src/state.ts` — `.nh_dl.json` CLI state, `~/.nh-dl/config.json` user config (`0o600`), format normalization, and credential precedence (`CLI flags -> env/.env -> ~/.nh-dl/config.json`).
- `src/types.ts` — Shared TypeScript interfaces and union types.
- `src/ui.ts` — `chalk` output helpers, `BatchLogBuffer`, `ResizeAwareProgress` (`cli-progress`), `AttachableProgress`, `SpinnerStatus`, and `TerminalKeyListener`.
- `src/web/library.ts` — `LibraryIndex` and `GalleryEntry` scanner (indexes image folders, folder/flat `.pdf` files, and folder/flat `.cbz` archives with `ComicInfo.xml` metadata fallback via `fflate`).
- `src/web/state.ts` — `.nh_dl_web.json` persistence (library dir, bookmarks, reading progress, reader prefs, censor mode, search history).
- `src/web/server.ts` — Native `node:http` web server (`DEFAULT_WEB_PORT = 17013`), REST API, SSE live library updates (`/api/events`), byte-range media streaming, on-demand PDF cover (`DCTDecode`/`FlateDecode`) and CBZ page extraction, PIN auth (HMAC cookie + Basic Auth), local-client enforcement on mutating endpoints, and serialized state write queue.
- `src/web/static/` — Vanilla HTML/CSS/JS SPA (`index.html`, `app.js`, `styles.css`). No bundler or build step.
- `tests/core.test.ts`, `tests/web.test.ts` — Unit and HTTP integration tests using `node:test` and `node:assert/strict`.

## Code Style & Conventions

- **TypeScript / ESM:** `strict: true` with `module: "NodeNext"`. Always use `.js` extensions on relative imports in `.ts` files (e.g. `import { loadState } from './state.js';`).
- **Biome formatting (`biome.json`):** 4-space indentation, single quotes, semicolons always, LF line endings, 100-char line width. Applies to `bin/`, `src/**/*.ts`, `tests/`, `scripts/`, and config JSONs.
- **Frontend assets (`src/web/static/`):** Excluded from `biome.json`. Keep it dependency-free vanilla JS/CSS/HTML (2-space indent, double quotes, IIFE in `app.js`). Never edit generated copies in `dist/` or `.test-dist/`.
- **Minimal dependencies:** Prefer Node built-ins (`node:http`, `node:https`, `node:fs/promises`, `node:crypto`, `node:test`). Do not add `sharp` to `package.json`; it is intentionally optional and dynamically imported at runtime.

## Key Invariants & Guardrails

- **Route nhentai traffic through `src/dns.ts`:** Use `httpsGetBuffer` / `httpsDownloadToFile` rather than global `fetch` for nhentai requests so Cloudflare DoH (`1.1.1.1`) resolution for `*.nhentai.net` keeps working behind ISP DNS blocks.
- **Atomic file writes:** Write state JSONs, `info.json`, downloaded pages, PDFs, and CBZs to a `*.tmp` file and `fs.rename()` into place. Always remove `*.tmp` on error or abort.
- **Web server security (`src/web/server.ts`):**
  - Validate single path segments with `isSafeSingleSegment()` and verify containment with `isWithinRoot()`.
  - Only serve gallery media listed in `GalleryEntry.allowedFiles`, `GalleryEntry.cbzEntries`, or synthetic `.cover.img` PDF covers.
  - Compare PINs and session tokens with `timingSafeMatch()` (`crypto.timingSafeEqual`).
  - Restrict mutating endpoints (`POST /api/rescan`, `POST /api/library-dir`, `PATCH /api/state`) to loopback clients via `isLocalClient()`.
  - Serialize all `.nh_dl_web.json` reads/writes through `enqueueState()`.
- **No secret leakage:** Never log or render raw `token` or `apiKey` values in CLI output, banners, or interactive summary cards.
- **Tests must stay offline and isolated:** Inject mocks/overrides (`httpGet`, `downloader`, `interactiveHandler`, `userConfigPath`, `statePath`, temp dirs via `os.tmpdir()`) and bind test HTTP servers to `127.0.0.1` on port `0`. Clean up temp directories and close servers in `afterEach`.
- **Update docs when changing CLI behavior:** Keep `README.md`, `TODO.md`, and `src/cli.ts` help output aligned when adding/changing commands, flags, or web reader capabilities.