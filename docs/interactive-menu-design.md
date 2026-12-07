# Interactive Menu Navigation & Live Background Controls Design

## 1. Understanding Summary

- **What is being built:** A persistent interactive session loop for `nh-dl` (`runInteractiveSession()`) enabling users to return to the interactive main menu at any time—from setup/configuration prompts, after completed actions, from standalone `serve`, and from an active download—plus live single-key controls (`m` / `Esc` to return to menu, `w` to toggle Web UI, `Ctrl+C` to abort/stop) without interrupting active downloads or the Web UI server.
- **Why it exists:** Interactive mode in `nh-dl` is currently single-shot and blocking: cancelling a prompt exits the process, leaving `serve` stops the server/exits, and an active download cannot be backgrounded or have its Web UI toggled mid-run.
- **Who it is for:** Interactive CLI users who want to monitor or background downloads, browse the local/LAN Web UI, and return to the menu without restarting `nh-dl` or losing in-flight progress.
- **Key constraints:**
  - Maximum of **1 active download batch** and **1 active Web UI server** at a time.
  - Backgrounded downloads must suppress stdout `cli-progress` bars and logs so `@clack/prompts` UI is never corrupted.
  - Non-interactive CLI invocations (`nh-dl 177013`, `nh-dl serve`, `nh-dl search ...`, `nh-dl fav ...`) keep their existing single-shot, script-friendly behavior.
  - Zero new npm dependencies; terminal raw-mode and cursor state must always restore cleanly on Windows and POSIX.
- **Explicit non-goals:**
  - Running multiple concurrent download batches or queuing future batches behind an active one.
  - Prompting inline for port/LAN/PIN when toggling `w` during an active download (uses current/default settings).
  - Modifying Web UI frontend features or non-interactive CLI flags.

---

## 2. Non-Functional Requirements & Assumptions

- **Performance:** Backgrounding and re-attaching are instantaneous; while detached, log lines are buffered in a bounded in-memory buffer (cap: 200 lines) with zero stdout contention.
- **Scale:** Single local CLI operator; up to 1 active download batch and 1 local/LAN `RunningWebServer`.
- **Security & Privacy:** Existing `src/web/server.ts` guardrails (`127.0.0.1` default, LAN read-only restrictions, PIN auth, safe path checks) and credential redaction remain unchanged.
- **Reliability:** Clean shutdown on `Exit` or `Ctrl+C`: aborts in-flight page downloads, deletes `.tmp` files, writes `failed_codes.txt` if applicable, closes the HTTP server, and restores `stdin` raw mode / cursor visibility in `finally`.
- **Maintainability & Testing:** Session state, progress attach/detach, and keypress listeners are decoupled behind injectable interfaces so `node:test` can validate flows offline without a real TTY.
- **Assumptions:**
  - If the Web UI is already running on the same `outputDir`, a download reuses it for `library.rescan()` and SSE notifications rather than binding a second server.
  - When a backgrounded download finishes while the user is in the main menu, completion status is stored in `lastCompletedNotice` and displayed on the next menu render rather than printing over an open prompt.
  - Choosing `Exit` while a download is running in the background asks for confirmation before aborting and shutting down.

---

## 3. Decision Log

| # | Decision | Alternatives Considered | Why Chosen |
| --- | --- | --- | --- |
| 1 | In-process `InteractiveSession` controller | Alternate-screen custom TUI; `worker_threads` / `child_process` | Reuses `@clack/prompts` and Node's async I/O without custom TUI widgets or IPC boilerplate. |
| 2 | Dedicated `runInteractiveSession()` loop | Overloading `runApp()` for interactive looping | Preserves strict single-shot non-interactive CLI behavior. |
| 3 | `BackToMenuError` sentinel for prompt cancellation | Returning `null` through all prompt helpers | Avoids threading `null` checks across 15+ nested `@clack/prompts` calls. |
| 4 | Dynamic `getWebServer()` accessor in `downloadCodesList` | Fixed `RunningWebServer` parameter passed at startup | Allows mid-download `w` toggles to immediately attach `library.rescan()` and SSE updates. |
| 5 | Raw-mode single-key hotkeys (`m`/`Esc`/`w`) with `finally` restore | Line-buffered `Enter` commands; `Ctrl+C`-only action menu | Instant single-key control without disrupting `cli-progress` stdout rendering. |
| 6 | Deferred `lastCompletedNotice` for background completion | Printing completion summary directly to stdout mid-prompt | Prevents `console.log` from corrupting active `@clack/prompts` menus. |
| 7 | Reuse `RunningWebServer` when `outputDir` matches | Always stopping and restarting Web UI | Keeps active browser reader sessions alive when paths match. |
| 8 | Remove `Background Tasks` note box; live status in option labels | Keeping static `Background Tasks` box above `Select mode` | Eliminates stale counter mismatch against live in-place `View active download [done/total]` updates. |
| 9 | Hide unavailable download modes while a download is active | Showing all 12 items or marking them `disabled` | Shrinks the active menu to ~7 focused items without clutter. |

---

## 4. Final Design

### 4.1 Architecture & Session State (`src/interactive.ts`, `src/main.ts`)

`main()` routes non-interactive commands to `runApp(config)` as before. When `nh-dl` is invoked interactively (no command/source), `main()` invokes `runInteractiveSession()`, which maintains an `InteractiveSession` state object across menu iterations:

- `activeDownload: DownloadJob | null` — tracks the running download batch (`promise`, `abortController`, `progress`, `config`, `phase`, `done`, `total`, `failed`).
- `webServer: RunningWebServer | null` — tracks the active Web UI server and its config (`outputDir`, `port`, `host`, `expose`, `pin`).
- `lastWebConfig: WebReaderPromptConfig` — remembers the last Web UI configuration (defaults to `{ serve: false, port: 17013, expose: false }`) for instant `w` toggling.
- `lastCompletedNotice: string | null` — stores completion/error summary from a backgrounded download for display on the next menu render.

All `@clack/prompts` helpers throw `BackToMenuError` on cancel (`Esc`) or declining the `Proceed?` summary card instead of calling `process.exit(0)`. The main menu catches `BackToMenuError` and loops back to the main prompt.

### 4.2 Components & Attach/Detach Pipeline

1. **`AttachableProgress` (`src/ui.ts`):**
   - Implements the progress contract consumed by `downloadGallery()` (`start`, `stop`, `setBatchProgress`, `setGalleryProgress`, `clearGalleryProgress`, `logLine`).
   - When `attached === true`, delegates directly to `ResizeAwareProgress`.
   - `detach()` stops `ResizeAwareProgress` (clearing `MultiBar` and restoring the terminal cursor) and buffers subsequent formatted `logLine()` strings (capped at 200 entries) plus the latest batch/gallery progress state.
   - `attach()` replays up to the last ~10 buffered log lines and restarts `ResizeAwareProgress` at the current counters.
2. **`DownloadJob` (`src/main.ts`):**
   - Covers both pre-download ID fetching (search / favorites `SpinnerStatus` respects `attached` and `AbortSignal`) and `downloadCodesList()`.
   - `downloadCodesList()` accepts an optional `getWebServer: () => RunningWebServer | null` accessor and `progressOverride` / `signalOverride` so `w` toggles dynamically connect `library.rescan()` and `notifyLibraryUpdated()`.
3. **Contextual Main Menu (`src/interactive.ts`):**
   - Single-status layout (no static `Background Tasks` box above the prompt) plus any pending `lastCompletedNotice`.
   - When `activeDownload` is running: shows `View active download [done/total]` (live-updated every 250ms via in-place `resize` diff), `Cancel active download`, Web UI controls (`View Web UI status [:port]` + `Stop Web UI server`, or `Start Web UI server [:port]`), `Export user favorites`, `Setup`, and `Exit` (hiding new-download and `serve` modes).
   - When idle: shows Web UI status/stop items (if `webServer` is active) plus all normal modes (`Repeat last`, `Codes`, `Search`, `Favorites`, `Export`, `Launch/Reconfigure Web UI`, `Setup`, `Exit`).

### 4.3 Hotkeys & Terminal Handoff (`TerminalKeyListener` in `src/ui.ts`)

During an attached live view (active download or `serve`), `TerminalKeyListener` attaches to `stdin` (default `process.stdin`, injectable for tests):

- Enables `readline.emitKeypressEvents(stdin)` and `stdin.setRawMode(true)` when `stdin.isTTY`.
- **Download View Hint:** `Controls: [m/Esc] Menu (keep downloading) • [w] Toggle Web UI • [Ctrl+C] Abort`
  - `m` / `Esc`: detaches progress, restores `stdin`, returns to main menu with download running in background.
  - `w`: serialized via a `togglingWeb` guard; starts or stops `session.webServer` (using `lastWebConfig` and the active download's `output`) and logs status via `progress.logLine()`.
  - `Ctrl+C` (`\x03`): first press triggers `abortController.abort()` and awaits `.tmp` cleanup; second press exits with `130`.
- **Serve View Hint:** `Controls: [m/Esc] Menu (keep running) • [q/Ctrl+C] Stop server & menu`
  - `m` / `Esc`: restores `stdin` and returns to main menu with `webServer` running.
  - `q` / `Ctrl+C`: closes `webServer`, clears `session.webServer`, and returns to main menu.
- **`finally` Cleanup:** Always removes `'keypress'` listeners and restores `setRawMode(false)` before returning control to `@clack/prompts`.

---

## 5. Key Risks & Mitigations

- **Terminal raw-mode or cursor stuck on Windows/POSIX:** `TerminalKeyListener` always cleans up in `finally`, and `AttachableProgress.detach()` stops `cli-progress` (`hideCursor: true`) before `@clack/prompts` starts.
- **Port conflict (`EADDRINUSE`) when toggling `w`:** Errors during `startWebServer()` are caught and logged via `progress.logLine()` / `clack.log.error()` without interrupting the active download.
- **`outputDir` mismatch with an already-running `serve`:** Reuse `RunningWebServer` when `path.resolve(library.outputDir) === path.resolve(downloadOutput)`; otherwise warn and restart on the new directory if requested.
- **Exiting with an active background download:** Menu `Exit` (or `Ctrl+C` at menu) prompts for confirmation, aborts `AbortController`, awaits `.tmp` cleanup and `failed_codes.txt` write, and closes `webServer`.

---

## 6. Testing Strategy (Offline & Isolated)

- **Unit tests (`tests/core.test.ts`):**
  - `AttachableProgress` buffering while detached, 200-line cap, and replay on re-attach.
  - `TerminalKeyListener` with mock `PassThrough` TTY stream for `m`, `Esc`, `w`, `Ctrl+C`, and raw-mode restoration.
  - `BackToMenuError` thrown on prompt cancel and declined summary.
- **Integration tests (`tests/core.test.ts` / `tests/web.test.ts`):**
  - `runInteractiveSession()` with mocked `PromptAdapter`, mocked `downloader`, and `127.0.0.1:0` HTTP server:
    - Prompt `Esc` returns to menu cleanly.
    - `serve` → `m` returns to menu while `GET /api/galleries` stays live → stop from menu closes server.
    - Download → `m` detaches without aborting → `w` starts/stops Web UI mid-download → re-attach → completes cleanly.
