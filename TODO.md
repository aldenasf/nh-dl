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
- [x] **Defer background summary suppression check (`src/main.ts`)**
  - `startDownloadJob` evaluates `suppressSummary: !progress.attached` when the job starts rather than when it finishes; if detached mid-run (`m` / `Esc`), `downloadCodesList` prints the batch summary over active `@clack/prompts` menus. Pass a thunk (`shouldSuppressSummary: () => !progress.attached`) evaluated right before printing.
- [x] **Fix `FlateDecode` PDF cover extraction (`src/web/server.ts`)**
  - In `extractFirstPdfImage()`, raw zlib-compressed `FlateDecode` XObject streams are served as `image/png` without a PNG header/`IHDR` chunk and fail to render in browsers. Decode and encode them via `fast-png` using `/Width`, `/Height`, and `/ColorSpace`, or return `null` so the UI falls back to the placeholder cleanly.
- [x] **Wire `AbortSignal` into API requests and retry backoffs (`src/dns.ts`, `src/api.ts`)**
  - Honor `options.signal` in `httpsGetBuffer()` and `NHentaiClient` (including retry `sleep()` delays and paginated `search`/`favorites` fetches) so `Ctrl+C` and menu cancellations abort immediately.
- [x] **Suppress `SpinnerStatus` output when backgrounded (`src/ui.ts`, `src/main.ts`)**
  - Gate `SpinnerStatus` stdout writes on attachment state so `createAuthenticatedUser()` does not corrupt `@clack/prompts` if `download_favorites` is detached during authentication.
- [x] **Backoff in `downloadFile` ignores `AbortSignal` (`src/downloader.ts`)**
  - The mirror-rotation delay uses a bare `setTimeout` with no signal, so `Ctrl+C` during backoff waits up to a couple of seconds, and the limiter slot is held during the sleep. Use the existing `sleepWithSignal` helper and release the slot before sleeping. (The earlier "Wire AbortSignal" item above is marked done but this path was missed.)
- [x] **Overall download timeout kills slow but progressing downloads (`src/dns.ts`, `httpsDownloadToFile`)**
  - `overallTimer` is set to `timeoutMs` (20s) at request start and never reset, so it is a total-elapsed limit rather than an idle limit. Any image that takes more than 20s in total is destroyed and retried, which wastes bandwidth on slow connections. Reset the timer on each `data` chunk, or drop it and rely on the socket `timeout` event.
- [x] **`failed_codes.txt` is overwritten and written to the working directory (`src/main.ts`, `downloadCodesList`)**
  - The file is written to a relative path, so it lands in the current working directory instead of the output folder. It is also overwritten whenever a run has failures, so a later run's failures replace an earlier run's list. Write it under `outputDir` and merge with any existing list, deduplicating codes. This is a prerequisite for the retry workflow below.
- [x] **Unattempted codes are reported as failed after an abort (`src/main.ts`, `downloadCodesList`)**
  - When a run is aborted, the remaining codes are pushed to `failed`, so the summary and `failed_codes.txt` count them as failures. Track them separately as "not attempted".
- [x] **One gallery's filesystem error aborts the whole batch (`src/downloader.ts`, `downloadGallery`; `src/main.ts`, `downloadCodesList`)**
  - `createGalleryDir`, `getPageImages`, and `fs.mkdtemp` are not inside a try block, so an `EACCES` or full-disk error on one gallery rejects the promise. `downloadCodesList` has no per-item catch, and its `finally` does not close `ownedWeb`. In CLI mode the process exits and the web server goes down with it. In interactive mode the job ends with `errorMessage`, the rest of the queue is dropped, and no `failed_codes.txt` is written. Wrap each gallery in a try/catch that returns `{ ok: false, message }`.
- [x] **Web reader stop can leave the interactive menu stuck (`src/interactive.ts`, `watchServeView`)**
  - On Ctrl+C or `q`, the code calls `void stopSessionWebServer(session).then(() => { … resolve(); })` with no `.catch`. If `server.close()` fails, the promise never resolves and the menu hangs. Add a catch that still resolves.
- [x] **Re-attaching a download repeats log lines (`src/ui.ts`, `AttachableProgress`)**
  - `logLine` always appends to `bufferedLogs`, even while attached and already on screen. `attach()` replays the last 10 lines, so lines shown just before a detach appear twice. Track the last line shown, or only buffer lines while detached.
- [x] **Web server trusts the socket address for "local" checks (`src/web/server.ts`, `isLocalClient`)**
  - Kept `POST /api/library-dir` and `POST /api/rescan` restricted to loopback clients via `isLocalClient`, opened `PATCH /api/state` so LAN devices can save bookmarks, reading progress, and preferences, kept `--pin` optional on `--expose`, and documented that local reverse proxies/tunnels appear as loopback connections.
- [x] **Redirects forward the API `Authorization` header to other hosts (`src/dns.ts`, `httpsGetBuffer` and `httpsDownloadToFile`)**
  - Redirects are followed with `{ ...options }`, which keeps `headers`, including `Authorization: Key …` from `src/api.ts`. If a redirect ever leaves the original host, the credential goes with it. Strip `Authorization` when the redirect host differs.
- [x] ~~**PDF cover may be a soft mask or thumbnail instead of the cover (`src/web/server.ts`, `extractFirstPdfImage`)**~~
  - ~~The function returns the first image XObject it finds, which can be an `/SMask` alpha channel or a small thumbnail. Skip images with `/SMask` or `/ImageMask`, prefer the largest `Width × Height`, and wrap each image in its own try so one bad stream doesn't stop the search.~~
  - Unnecessary: nhentai galleries always place the cover first, and sorting by pixel area risks selecting an interior double-page spread instead.
- [x] `timingSafeMatch` leaks PIN length (`src/web/server.ts`)
  - It returns early on length mismatch. Hash both values (e.g., SHA-256) before comparing.

## Security & LAN Exposure

- [x] **Restrict mutating/filesystem endpoints when `--expose` is enabled (`src/web/server.ts`)**
  - The CLI advertises exposed LAN mode as read-only, yet remote LAN clients can currently call `POST /api/library-dir` (allowing arbitrary host path probing and switching the served directory), `PATCH /api/state`, and `POST /api/rescan`. Restrict `/api/library-dir` (and optionally state mutations) to loopback clients or require explicit opt-in / PIN.
- [x] **Handle local-only library controls gracefully on LAN clients (`src/web/server.ts`, `src/web/static/app.js`)**
  - Return `is_local: isLocalClient(req)` from `GET /api/galleries` so non-loopback LAN clients disable the library-folder and rescan controls in Settings (`POST /api/library-dir` and `POST /api/rescan` are local-only, while `PATCH /api/state` bookmarks/progress/preferences work over LAN).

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
  - Surface a `Retry failed codes (N)` option in the interactive menu when a non-empty `failed_codes.txt` exists, and add a `--retry-failed` flag to `download`. Depends on the `failed_codes.txt` location and merge fix above.
- [ ] **Configurable inter-gallery delay (`--delay <ms>` in `src/cli.ts`, `src/main.ts`)**
  - Add an optional pause between gallery downloads in `downloadCodesList()` to avoid rate limits on large `search` or `favorites` batches.

## Performance & Maintenance

- [x] **Cache `LibraryIndex.rescan()` entries (`src/web/library.ts`)**
  - Cache scanned `GalleryEntry` objects keyed by `(path, mtimeMs, size)` so unchanged `.cbz`, `.pdf`, and gallery folders are not re-read and unzipped on every live `--serve` rescan. This also covers the per-request costs below.
- [x] **Batch library rescans during downloads (`src/main.ts`, `downloadCodesList`)**
  - `activeWeb.library.rescan()` runs after every successful gallery, so a large batch against a large library rescans many times. Coalesce rescans, e.g., at most once every few seconds, or once per batch.
- [x] **Avoid per-request full reads of CBZ and PDF files (`src/web/server.ts`)**
  - Every CBZ page request reads and unzips the whole archive, and every PDF cover request re-parses the whole PDF with `pdf-lib`. Cache the extracted bytes or the parsed cover, keyed by `(path, mtimeMs, size)`.
- [x] **Sync documentation with current features (`AGENTS.md`, `README.md`)**
  - Update `AGENTS.md` to note that `src/web/library.ts` indexes `.cbz` archives and parses `ComicInfo.xml`, and document the interactive session hotkeys (`m` / `Esc` to background, `w` to toggle Web UI, live menu progress) in `README.md`.