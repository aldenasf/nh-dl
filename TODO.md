# TODO

Known bugs, limitations, and planned improvements for `nh-dl`.

## Bugs

- [x] **Pass `--pin` / `--auth` through on `favorites` command (`src/cli.ts`)**
  - `addWebOptions(favCmd, true)` registers `--pin` and `--auth`, but `favCmd.action` omits `pin: resolved.pin` when building `CliConfig`. Add `pin: resolved.pin` and remove the `(download and search)` caveat from `README.md`.
- [x] **Fix outdated `--setup-fast-pdf` messages in `src/pdf.ts`**
  - `DEFAULT_WASM_PDF_WARNING`, `resolvePdfEngine`, and `embedImageIntoPdf` instruct users to run `nh-dl --setup-fast-pdf`, which fails because `setup-fast-pdf` is a subcommand alias (`nh-dl setup --fast-pdf` or `nh-dl setup-fast-pdf`), not a flag.
- [x] **Remove or implement the `Browse…` folder button in Web UI Settings (`src/web/static/app.js`, `src/web/server.ts`)**
  - The Settings view renders a `Browse…` button calling `POST /api/browse-folder`, which is hardcoded to return `501` (`Folder picker unavailable in CLI web server`). Either hide/remove the button or add a real folder picker / directory browser endpoint.
- [x] **Add `"Original"` scaling option to the in-reader Settings modal (`src/web/static/app.js`)**
  - `#/settings`, `src/web/state.ts`, and `styles.css` (`.fit-original`) all support `fit: "original"`, but the reader Settings modal only offers `Fit horizontally` (`width`) and `Fit on screen` (`height`), and pressing `F` only toggles between `width` and `height`.
- [x] **Read CLI version dynamically from `package.json` (`src/cli.ts`)**
  - Version `'1.0.0'` is hardcoded in `program.version(...)` and `formatCliHelp`. Also update the `setup-fast-pdf` alias check in `setupCmd.action` to inspect the parsed command/argv instead of global `process.argv`.

## Security & LAN Exposure

- [x] **Restrict mutating/filesystem endpoints when `--expose` is enabled (`src/web/server.ts`)**
  - The CLI advertises exposed LAN mode as read-only, yet remote LAN clients can currently call `POST /api/library-dir` (allowing arbitrary host path probing and switching the served directory), `PATCH /api/state`, and `POST /api/rescan`. Restrict `/api/library-dir` (and optionally state mutations) to loopback clients or require explicit opt-in / PIN.

## Web Reader Limitations & Enhancements

- [x] **Support `.cbz` archives in `serve` (`src/web/library.ts`, `src/web/server.ts`)**
  - `LibraryIndex` currently only indexes image folders and `.pdf` files, leaving galleries downloaded with `-f cbz` invisible in the web reader. Add CBZ indexing, `ComicInfo.xml` metadata fallback, and on-the-fly page extraction/streaming.
- [x] **Auto-refresh library in the browser during `--serve` downloads (`src/web/static/app.js`, `src/web/server.ts`)**
  - `downloadCodesList` calls `runningWeb?.library.rescan()` after each gallery completes, but the frontend only fetches `/api/galleries` on initial load or when manually clicking Rescan in Settings. Add SSE/polling or a quick refresh button in the main toolbar.
- [x] **Use natural/numeric sorting for page filenames (`src/storage.ts`, `src/web/library.ts`, `src/pdf.ts`, `src/cbz.ts`)**
  - Sorting currently uses `localeCompare` without `{ numeric: true }`, which orders non-zero-padded external galleries (e.g., `1.jpg`, `2.jpg`, `10.jpg`) incorrectly.
- [x] **Improve flat `.pdf` metadata and cover thumbnails (`src/web/library.ts`, `src/web/static/app.js`)**
  - Flat `.pdf` files currently display a generic `PDF` placeholder and `0` page count because no `info.json` or cover image is saved in `--flat` archive-only mode.
- [ ] In-browser PDF reader
- [ ] "PDF" tag in card preview

## Downloader & CLI Improvements

- [ ] **Improve 404 alternate extension fallback and mirror rotation (`src/downloader.ts`)**
  - When a page returns `404` on the first mirror, `downloadFile` tries `.jpg`/`.png`/`.webp` only against the original host and immediately exits without trying remaining mirrors (and skips `.gif`). Also handle alternate extensions when checking for already-downloaded pages on resume.
- [ ] **Add retry with backoff for API requests (`src/api.ts`)**
  - `NHentaiClient.requestJson` does not retry transient `429` rate limits, `5xx` errors, or network timeouts during metadata, search, or favorites pagination.
- [ ] **Expand interactive mode option parity (`src/interactive.ts`)**
  - Allow configuring `folderName`, `concurrency`, `fullSync`, `serve`, and API key entry in interactive `favorites` mode, and allow configuring `port`/`expose`/`pin` when enabling `--serve` in interactive download/search modes.
- [ ] **Clean up unused `isGalleryComplete` helper (`src/storage.ts`)**
  - `isGalleryComplete` is unused dead code and does not support `--flat` mode; either remove it or wire it into `downloadGallery` with `flat` support.
- [ ] Ability to return to menu
- [ ] Handle 429 Rate Limit from nhentai in terminal