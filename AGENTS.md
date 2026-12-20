# AGENTS.md

Guidance for coding agents working in the `nh-dl` pnpm workspace monorepo.

## Project Overview

This repository is a pnpm workspace monorepo (`packages/*`) with two TypeScript (ESM, Node.js `>=20.12.0`) packages:

- **`@nh-dl/core` (`packages/core`)** — Headless library exporting `NHentaiClient`, DoH/HTTP helpers, downloader, code-list parsers, storage helpers, PDF/CBZ exporters (`"."` and `"./exporters"`), and config/credential helpers. Zero UI/CLI/HTTP-server dependencies.
- **`nh-dl` (`packages/nh-dl`)** — CLI batch downloader and local offline web reader binary (`npx nh-dl`) depending on `@nh-dl/core` via `workspace:*`. Uses native `node:http`, zero frontend frameworks, and Node's built-in test runner.

## Commands

Run these before finishing any change:

```bash
pnpm run check      # Biome lint + format check (excludes packages/nh-dl/src/web/static)
pnpm run format     # Auto-format with Biome
pnpm run typecheck  # Build @nh-dl/core declarations and typecheck both packages
pnpm run build      # Build @nh-dl/core and nh-dl (including copying web static assets)
pnpm test           # Build, typecheck tests, run node:test via tsx, and run smoke:core
pnpm run smoke:core # Verify @nh-dl/core exports, declarations, and dependency hygiene
```

`prepublishOnly` runs `pnpm run check && pnpm run typecheck && pnpm run test`.

## Repository Layout

- `pnpm-workspace.yaml` — Declares `packages/*` workspace members and `allowBuilds`.
- `tsconfig.base.json`, `tsconfig.json`, `tsconfig.test.json` — Shared strict `NodeNext` TS config, project references, and test typecheck config.
- `scripts/smoke-core.mjs` — Consumer import smoke check verifying `@nh-dl/core` (`"."` and `"./exporters"`), `.d.ts` outputs, no forbidden deps, and no runtime `node:http` imports.
- `packages/core/src/`:
  - `index.ts` — Public barrel entrypoint (`"."`).
  - `exporters.ts` — Subpath barrel entrypoint (`"./exporters"`).
  - `api.ts` — `NHentaiClient` for `https://nhentai.net/api/v2`, payload normalization, auth headers (`Key ...` / `User ...`), paginated async generators, retry with exponential backoff (`429`/`5xx`, honoring `Retry-After`), and `AbortSignal` support.
  - `codes.ts` — Pure code/URL/file list parsers (`parseCodeToken`, `parseCodesText`, `parseCodes`, `parseCodesSources`).
  - `dns.ts` — Cloudflare DoH (`1.1.1.1`) custom `lookup` for `*.nhentai.net`, `httpsGetBuffer` (with `AbortSignal`), and `httpsDownloadToFile` (streaming download with atomic `.tmp` rename and `AbortSignal`).
  - `downloader.ts` — `ConcurrencyLimiter`, CDN mirror rotation (`IMAGE_MIRRORS`, `THUMB_MIRRORS`), 404 alternate-extension fallback, metadata extraction, and `downloadGallery` (decoupled from `chalk`/`cli-progress` via `GalleryProgressReporter`, `formatLabel`, and `onProgress`).
  - `storage.ts` — Windows-safe filename sanitization, natural numeric filename sorting (`compareFilenames`), folder naming (`both`/`title`/`code`), `info.json` writes, and fast-skip `scanCompletedIds`.
  - `pdf.ts` — PDF builder (`pdf-lib`) using portable WASM WebP decoding (`@jsquash/webp` + `fast-png`) or optional native `sharp` installed into `~/.nh-dl/native`.
  - `cbz.ts` — Store-mode (`level: 0`) `.cbz` archive builder via `fflate` with `ComicInfo.xml`.
  - `state.ts` — `.nh_dl.json` state, `~/.nh-dl/config.json` user config (`0o600`), format normalization, and credential precedence (`CLI flags -> env/.env -> ~/.nh-dl/config.json`).
  - `types.ts` — Shared library interfaces and union types.
- `packages/nh-dl/`:
  - `bin/cli.ts` — CLI binary entrypoint (`dist/bin/cli.js`), invokes `main()`.
  - `scripts/copy-assets.mjs` — Copies `src/web/static/` into `dist/src/web/static/` (or a specified output base).
  - `src/main.ts` — Thin entrypoint dispatching to interactive session or `runApp`.
  - `src/cli/types.ts` — CLI config and runtime types (`RunMode`, `CliConfig`, `DownloadJob`, `DownloadRuntimeOptions`).
  - `src/cli/args.ts` — `commander` subcommands (`download`/`dl`, `search`, `favorites`/`fav`, `serve`, `setup`/`setup-fast-pdf`), dynamic `package.json` version lookup, custom help output.
  - `src/cli/interactive.ts` — `@clack/prompts` interactive session loop (`runInteractiveSession`), return-to-menu navigation (`BackToMenuError`), background download & Web UI management (`m`/`Esc`/`w`/`q` hotkeys), and setup wizard.
  - `src/cli/runner.ts` — Batch execution orchestration (`runApp`, `downloadCodesList`, `startDownloadJob`, search/favorites/setup/serve handlers, `SIGINT` abort handling, `failed_codes.txt`).
  - `src/cli/ui.ts` — `chalk` output helpers, `BatchLogBuffer`, `ResizeAwareProgress` (`cli-progress`), `AttachableProgress`, `SpinnerStatus`, and `TerminalKeyListener`.
  - `src/web/library.ts` — `LibraryIndex` and `GalleryEntry` scanner (indexes image folders, folder/flat `.pdf` files, and folder/flat `.cbz` archives with `ComicInfo.xml` metadata fallback via `fflate`).
  - `src/web/state.ts` — `.nh_dl_web.json` persistence (library dir, bookmarks, reading progress, reader prefs, censor mode, search history).
  - `src/web/server.ts` — Native `node:http` web server (`DEFAULT_WEB_PORT = 17013`), decoupled from `cli/ui.ts` via `WebServerLogger`, REST API, SSE live library updates (`/api/events`), byte-range media streaming, on-demand PDF cover (`DCTDecode`/`FlateDecode`) and CBZ page extraction, PIN auth (HMAC cookie + Basic Auth), local-client enforcement on mutating endpoints, and serialized state write queue.
  - `src/web/static/` — Vanilla HTML/CSS/JS SPA (`index.html`, `app.js`, `styles.css`). No bundler or build step.
- `tests/core.test.ts`, `tests/web.test.ts` — Offline unit and HTTP integration tests using `node:test` and `node:assert/strict`.

## Code Style & Conventions

- **TypeScript / ESM:** `strict: true` with `module: "NodeNext"`. Always use `.js` extensions on relative imports in `.ts` files.
- **Biome formatting (`biome.json`):** 4-space indentation, single quotes, semicolons always, LF line endings, 100-char line width.
- **Frontend assets (`packages/nh-dl/src/web/static/`):** Excluded from `biome.json`. Keep it dependency-free vanilla JS/CSS/HTML (2-space indent, double quotes, IIFE in `app.js`). Never edit generated copies in `dist/`.
- **Minimal dependencies:** Prefer Node built-ins (`node:http`, `node:https`, `node:fs/promises`, `node:crypto`, `node:test`). Do not add `sharp` to any `package.json`; it is intentionally optional and dynamically imported at runtime.
- **Package boundaries:** Keep `@nh-dl/core` free of `commander`, `@clack/prompts`, `chalk`, `cli-progress`, `dotenv`, and runtime `node:http` imports. Keep `packages/nh-dl/src/web/server.ts` free of `cli/ui.ts` and `chalk`.

## Key Invariants & Guardrails

- **Route nhentai traffic through `packages/core/src/dns.ts`:** Use `httpsGetBuffer` / `httpsDownloadToFile` rather than global `fetch` for nhentai requests so Cloudflare DoH (`1.1.1.1`) resolution for `*.nhentai.net` keeps working behind ISP DNS blocks.
- **Atomic file writes:** Write state JSONs, `info.json`, downloaded pages, PDFs, and CBZs to a `*.tmp` file and `fs.rename()` into place. Always remove `*.tmp` on error or abort.
- **Web server security (`packages/nh-dl/src/web/server.ts`):**
  - Validate single path segments with `isSafeSingleSegment()` and verify containment with `isWithinRoot()`.
  - Only serve gallery media listed in `GalleryEntry.allowedFiles`, `GalleryEntry.cbzEntries`, or synthetic `.cover.img` PDF covers.
  - Compare PINs and session tokens with `timingSafeMatch()` (`crypto.timingSafeEqual`).
  - Restrict mutating endpoints (`POST /api/rescan`, `POST /api/library-dir`, `PATCH /api/state`) to loopback clients via `isLocalClient()`.
  - Serialize all `.nh_dl_web.json` reads/writes through `enqueueState()`.
- **No secret leakage:** Never log or render raw `token` or `apiKey` values in CLI output, banners, or interactive summary cards.
- **Tests must stay offline and isolated:** Inject mocks/overrides (`httpGet`, `downloader`, `interactiveHandler`, `userConfigPath`, `statePath`, temp dirs via `os.tmpdir()`) and bind test HTTP servers to `127.0.0.1` on port `0`. Clean up temp directories and close servers in `afterEach`.
- **Update docs when changing CLI behavior:** Keep `README.md`, `TODO.md`, and `packages/nh-dl/src/cli/args.ts` help output aligned when adding/changing commands, flags, or web reader capabilities.
