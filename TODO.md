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
- [ ] **Defer background summary suppression check (`src/main.ts`)**
  - `startDownloadJob` evaluates `suppressSummary: !progress.attached` when the job starts rather than when it finishes; if detached mid-run (`m` / `Esc`), `downloadCodesList` prints the batch summary over active `@clack/prompts` menus. Pass a thunk (`shouldSuppressSummary: () => !progress.attached`) evaluated right before printing.
- [ ] **Fix `FlateDecode` PDF cover extraction (`src/web/server.ts`)**
  - In `extractFirstPdfImage()`, raw zlib-compressed `FlateDecode` XObject streams are served as `image/png` without a PNG header/`IHDR` chunk and fail to render in browsers. Decode and encode them via `fast-png` using `/Width`, `/Height`, and `/ColorSpace`, or return `null` so the UI falls back to the placeholder cleanly.
- [ ] **Wire `AbortSignal` into API requests and retry backoffs (`src/dns.ts`, `src/api.ts`)**
  - Honor `options.signal` in `httpsGetBuffer()` and `NHentaiClient` (including retry `sleep()` delays and paginated `search`/`favorites` fetches) so `Ctrl+C` and menu cancellations abort immediately.
- [ ] **Suppress `SpinnerStatus` output when backgrounded (`src/ui.ts`, `src/main.ts`)**
  - Gate `SpinnerStatus` stdout writes on attachment state so `createAuthenticatedUser()` does not corrupt `@clack/prompts` if `download_favorites` is detached during authentication.

## Security & LAN Exposure

- [x] **Restrict mutating/filesystem endpoints when `--expose` is enabled (`src/web/server.ts`)**
  - The CLI advertises exposed LAN mode as read-only, yet remote LAN clients can currently call `POST /api/library-dir` (allowing arbitrary host path probing and switching the served directory), `PATCH /api/state`, and `POST /api/rescan`. Restrict `/api/library-dir` (and optionally state mutations) to loopback clients or require explicit opt-in / PIN.
- [ ] **Handle LAN read-only mode gracefully in the Web UI (`src/web/server.ts`, `src/web/static/app.js`)**
  - Return `read_only: !isLocalClient(req)` from `GET /api/galleries` so non-loopback LAN clients disable library-folder/rescan controls and fall back to `localStorage` for bookmarks and reading progress instead of hitting `403` errors.

## Web Reader Limitations & Enhancements

- [x] **Support `.cbz` archives in `serve` (`src/web/library.ts`, `src/web/server.ts`)**
  - `LibraryIndex` currently only indexes image folders and `.pdf` files, leaving galleries downloaded with `-f cbz` invisible in the web reader. Add CBZ indexing, `ComicInfo.xml` metadata fallback, and on-the-fly page extraction/streaming.
- [x] **Auto-refresh library in the browser during `--serve` downloads (`src/web/static/app.js`, `src/web/server.ts`)**
  - `downloadCodesList` calls `runningWeb?.library.rescan()` after each gallery completes, but the frontend only fetches `/api/galleries` on initial load or when manually clicking Rescan in Settings. Add SSE/polling or a quick refresh button in the main toolbar.
- [x] **Use natural/numeric sorting for page filenames (`src/storage.ts`, `src/web/library.ts`, `src/pdf.ts`, `src/cbz.ts`)**
  - Sorting currently uses `localeCompare` without `{ numeric: true }`, which orders non-zero-padded external galleries (e.g., `1.jpg`, `2.jpg`, `10.jpg`) incorrectly.
- [x] **Improve flat `.pdf` metadata and cover thumbnails (`src/web/library.ts`, `src/web/static/app.js`)**
  - Flat `.pdf` files currently display a generic `PDF` placeholder and `0` page count because no `info.json` or cover image is saved in `--flat` archive-only mode.
- [x] "PDF", "CBZ" tag in card preview
- [ ] **Add double-page spread reading mode (`src/web/static/app.js`, `src/web/static/styles.css`)**
  - Add a spread layout option in reader settings with an optional cover-page offset toggle.
- [ ] **Add fullscreen / distraction-free reader toggle (`src/web/static/app.js`, `src/web/static/styles.css`)**
  - Allow hiding the sticky navbar and reader bar while reading.
- [ ] **Add quick bookmarking in grid & reader (`src/web/static/app.js`)**
  - Support toggling bookmarks directly on gallery cards in the library grid and via a `B` keyboard shortcut inside the reader.

## Downloader & CLI Improvements

- [x] **Improve 404 alternate extension fallback and mirror rotation (`src/downloader.ts`)**
  - Handle alternate extensions across all mirrors, including `.gif`, and recognize alternate-extension files when resuming downloads.
- [x] **Add retry with backoff for API requests (`src/api.ts`)**
  - `NHentaiClient.requestJson` retries transient `429` rate limits, `5xx` errors, and network timeouts with exponential backoff (and honors `Retry-After`) during metadata, search, and favorites pagination.
- [x] **Expand interactive mode option parity (`src/interactive.ts`)**
  - Allow configuring `folderName`, `concurrency`, `fullSync`, `serve`, and API key entry in interactive `favorites` mode, and allow configuring `port`/`expose`/`pin` when enabling `--serve` in interactive download/search modes.
- [x] **Clean up unused `isGalleryComplete` helper (`src/storage.ts`)**
  - `isGalleryComplete` was unused dead code and did not support `--flat` mode; removed it to avoid a misleading secondary completion path.
- [x] Ability to return to menu
- [ ] Dock shortcuts to bottom so always visible especially in downloads
- [ ] **Offline format conversion (`nh-dl convert`)**
  - Convert existing local image galleries (using local `info.json` and page images) into `.pdf` or `.cbz` without fetching metadata from the nhentai API.
- [ ] **Retry workflow for `failed_codes.txt` (`src/interactive.ts`, `src/cli.ts`)**
  - Surface a `Retry failed codes (N)` option in the interactive menu when a non-empty `failed_codes.txt` exists, and add a `--retry-failed` flag to `download`.
- [ ] **Configurable inter-gallery delay (`--delay <ms>` in `src/cli.ts`, `src/main.ts`)**
  - Add an optional pause between gallery downloads in `downloadCodesList()` to avoid rate limits on large `search` or `favorites` batches.

## Performance & Maintenance

- [ ] **Ignore local `test/` gallery downloads (`.gitignore`)**
  - Add `test/` to `.gitignore` so downloaded sample galleries are not tracked by Git or included in Repomix snapshots (keep unit/integration tests in `tests/`).
- [ ] **Cache `LibraryIndex.rescan()` entries (`src/web/library.ts`)**
  - Cache scanned `GalleryEntry` objects keyed by `(path, mtimeMs, size)` so unchanged `.cbz`, `.pdf`, and gallery folders are not re-read and unzipped on every live `--serve` rescan.
- [ ] **Sync documentation with current features (`AGENTS.md`, `README.md`)**
  - Update `AGENTS.md` to note that `src/web/library.ts` indexes `.cbz` archives and parses `ComicInfo.xml`, and document the interactive session hotkeys (`m` / `Esc` to background, `w` to toggle Web UI, live menu progress) in `README.md`.