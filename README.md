# nh-dl

[![npm version](https://img.shields.io/npm/v/nh-dl.svg)](https://www.npmjs.com/package/nh-dl)
[![npm downloads](https://img.shields.io/npm/dm/nh-dl.svg)](https://www.npmjs.com/package/nh-dl)
[![node](https://img.shields.io/node/v/nh-dl.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/nh-dl.svg)](LICENSE)

CLI batch downloader and local offline web reader for nhentai galleries. Requires Node.js >= 20.12.0.

## Features

- **Flexible batch downloads:** Accepts gallery codes, URLs, comma-separated lists, text files, search queries, or authenticated account favorites.
- **Multiple output formats:** Save page images, `.pdf`, `.cbz` (with `ComicInfo.xml`), or any combination, with optional `--flat` archive output.
- **Resilient networking:** Built-in Cloudflare DNS-over-HTTPS (`1.1.1.1`) for `*.nhentai.net` (bypasses ISP DNS blocks), automatic CDN mirror rotation, 404 extension fallback, local fast-skip/resume, and clean `Ctrl+C` temporary file cleanup.
- **Offline web reader:** Built-in dark-themed SPA supporting image folders, `.pdf`, and `.cbz` archives, with live tag/artist filtering, advanced search syntax, bookmarks, reading progress, vertical/single-page modes, image censor modes, live updates during `--serve` downloads, and optional LAN sharing with PIN protection.

## Quick Start

```bash
# Interactive mode
npx nh-dl

# Download by code or file
npx nh-dl 177013
npx nh-dl favorites.txt
npx nh-dl codes.txt -f pdf,cbz

# Search and download
npx nh-dl search "language:english" --limit 10

# Sync or export user favorites
npx nh-dl favorites
npx nh-dl favorites --export favorites.txt

# Open the offline web reader
npx nh-dl serve
npx nh-dl serve --expose --pin 1234
```

Also works with `pnpm dlx nh-dl`, `yarn dlx nh-dl`, `bunx nh-dl`, or globally via `npm i -g nh-dl` (`nh-dl [command] [...flags]`).

## Interactive Mode

Run `nh-dl` without arguments to open the interactive menu. Download, search, and favorites flows can launch the local web reader and configure its port, LAN exposure, and optional PIN. The favorites flow also lets you choose folder naming, concurrency, and full synchronization, and lets you authenticate with either an access token or an API key. Entered credentials are used for the current run only; use `nh-dl setup` to save defaults.

The interactive UI stays open across runs, letting you return to the menu (`Esc` / `Ctrl+C` at prompts) and manage background tasks:

- **During a download:**
  - `m` or `Esc`: Return to the main menu while keeping the download running in the background (live `[done/total]` progress updates directly in the menu, with options to reattach or cancel).
  - `w`: Toggle the local Web UI server on or off without interrupting the download.
  - `Ctrl+C`: Abort the active download and clean up temporary files.
- **In the Web UI status view:**
  - `m` or `Esc`: Return to the main menu while keeping the Web UI server running in the background.
  - `q` or `Ctrl+C`: Stop the Web UI server and return to the main menu.

## Commands

| Command | Alias | Description |
| :--- | :--- | :--- |
| `download [source...]` | `dl` | Download galleries from codes, URLs, or text files (default command) |
| `search <query>` | | Search nhentai galleries and download matching results |
| `favorites` | `fav` | Download or export your authenticated nhentai favorites |
| `serve` | | Launch the local offline web reader for downloaded galleries |
| `setup` | `setup-fast-pdf` | Save default API key/token and install optional native `sharp` PDF engine |

## Command Reference

### `download [source...]` (default)

Accepts gallery IDs, full URLs, comma-separated lists, or text files (one entry per line, `#` for inline or full-line comments). Also accepts all [Shared Flags](#shared-flags).

Example `codes.txt`:

```txt
# One code or URL per line, or comma-separated
177013
https://nhentai.net/g/228922/
# 123456, 234567
```

```bash
nh-dl 177013
nh-dl codes.txt -f pdf,cbz
nh-dl download 177013,228922 -o ./downloads -f image,pdf -j 8
nh-dl --last
```

| Flag | Description |
| :--- | :--- |
| `-i, --input <source>` | Path to codes file or comma-separated codes/URLs |
| `-c, --codes <source>` | Alias for `--input` |

### `search <query>`

Also accepts all [Shared Flags](#shared-flags).

```bash
nh-dl search "language:english" --sort popular --limit 10 -f cbz
```

| Flag | Description |
| :--- | :--- |
| `--sort <order>` | Sort order: `date` (default), `popular`, `popular-today`, `popular-week` |
| `--limit <num>` | Maximum number of galleries to download |

### `favorites` (`fav`)

Requires authentication via `--api-key`, `--token`, `.env`, or `nh-dl setup`. When downloading, syncing stops automatically once it hits a page where all galleries already exist locally unless `--full-sync` is passed. Using `--export` always fetches all favorite pages. Also accepts all [Shared Flags](#shared-flags).

```bash
nh-dl favorites --export favorites.txt
nh-dl fav -o ./downloads --full-sync
```

| Flag | Description |
| :--- | :--- |
| `--export <file>` | Export all favorite IDs to a `.txt` file instead of downloading |
| `--full-sync` | Fetch all favorite pages instead of stopping at already-downloaded ones |

### `serve`

Starts the local offline web reader at `http://127.0.0.1:17013` (using the last folder configured in the UI unless `-o` is explicitly passed).

> **Note:** `serve` indexes downloaded image galleries, `.pdf` files, and `.cbz` archives (both inside folders and flat).

```bash
nh-dl serve
nh-dl serve -o ./downloads --port 8080
nh-dl serve --expose --pin 1234
```

| Flag | Description |
| :--- | :--- |
| `-o, --output <dir>` | Library directory (default: `./downloads`) |
| `--port <port>` | Server port (default: `17013`) |
| `--host <addr>` | Bind address (default: `127.0.0.1`) |
| `--expose` | Bind `0.0.0.0` to expose the reader over your local network (library folder changes and rescans stay local-only) |
| `--pin <pin>` | Require a PIN/password to access the web reader |
| `--auth <pin>` | Alias for `--pin` |

### `setup` (`setup-fast-pdf`)

Run without flags for interactive prompts, or pass flags directly. By default, PDF generation uses a portable pure-JS/WASM decoder which requires no native binaries but can be slow on large `.webp` galleries. Installing `--fast-pdf` adds `sharp` (~30 MB) into `~/.nh-dl/native` for faster PDF conversion.

```bash
nh-dl setup
nh-dl setup --api-key YOUR_KEY --fast-pdf
```

| Flag | Description |
| :--- | :--- |
| `--api-key <key>` | Save default nhentai API key to `~/.nh-dl/config.json` |
| `--token <token>` | Save default nhentai `access_token` to `~/.nh-dl/config.json` |
| `--fast-pdf` | Install optional native `sharp` engine into `~/.nh-dl/native` |

## Shared Flags

### Download Flags (`download`, `search`, `favorites`)

| Flag | Description |
| :--- | :--- |
| `-o, --output <dir>` | Output directory (default: `./downloads`) |
| `-n, --folder-name <scheme>` | Folder naming strategy: `both` (`[code] title`, default), `title`, `code` |
| `-f, --format <formats>` | Comma-separated output formats: `image`, `pdf`, `cbz` (default: `image`) |
| `--flat` | Save `.pdf`/`.cbz` directly in output directory without subfolders |
| `-j, --concurrency <num>` | Concurrent page downloads (default: `5`) |
| `--last` | Reuse last saved settings from `.nh_dl.json` (also restores last input on `download`) |
| `--no-info` | Skip saving `info.json` (and omit `ComicInfo.xml` from `.cbz`) |
| `--pdf-engine <engine>` | PDF image engine: `auto` (use `sharp` if installed, else `wasm`; default), `wasm`, `native` |
| `--token <token>` | nhentai `access_token` |
| `--api-key <key>` | nhentai API key |

### Web Reader Flags (`download`, `search`, `favorites`)

| Flag | Description |
| :--- | :--- |
| `--serve` | Launch the local web reader while downloading (auto-rescans as galleries finish) |
| `--port <port>` | Port for local web reader (default: `17013`) |
| `--host <addr>` | Bind address for web reader (default: `127.0.0.1`) |
| `--expose` | Expose web reader to local network (`0.0.0.0`) |
| `--pin <pin>` | Require a PIN/password to access the web reader |
| `--auth <pin>` | Alias for `--pin` |

## Authentication & Configuration

Credentials are resolved in the following order:

1. CLI flags (`--api-key`, `--token`)
2. Environment variables / `.env` (`NHENTAI_API_KEY`, `NHENTAI_TOKEN`, `NHENTAI_SESSION_ID`)
3. Saved config in `~/.nh-dl/config.json` (via `nh-dl setup`)

Example `.env`:

```env
# Authenticate using either your nhentai access token or API key
NHENTAI_TOKEN=your_access_token_here
# NHENTAI_API_KEY=your_api_key_here
```

### Getting Your API Key & Access Token

You only need **one** of the two (`API Key` or `Access Token`) to use `nh-dl favorites`.

#### Option 1: API Key (Recommended)

1. Log in to your nhentai account in your browser.
2. Open your account/API key settings page.
3. Generate or copy your API key.

![Getting your nhentai API key](https://raw.githubusercontent.com/aldenasf/nh-dl/main/docs/images/get-api-key.png)

4. Save it with `nh-dl setup --api-key YOUR_KEY` (or pass `--api-key YOUR_KEY`).

#### Option 2: Access Token

1. Log in to your nhentai account in your browser.
2. Open Developer Tools (`F12` or `Ctrl+Shift+I` / `Cmd+Option+I`).
3. Go to the **Application** (Chrome/Edge) or **Storage** (Firefox) tab -> **Cookies** -> `https://nhentai.net`.
4. Copy the value of the `access_token` cookie.

![Getting your nhentai access token](https://raw.githubusercontent.com/aldenasf/nh-dl/main/docs/images/get-access-token.png)

5. Save it with `nh-dl setup --token YOUR_TOKEN` (or set `NHENTAI_TOKEN` in `.env`).

### Local Files

- `~/.nh-dl/config.json`: Saved default API key and access token.
- `~/.nh-dl/native/`: Optional `sharp` installation for fast `.webp` to PDF conversion.
- `.nh_dl.json`: Last-used CLI download flags and input (used by `--last` and interactive mode).
- `.nh_dl_web.json`: Web reader state (library directory, bookmarks, page progress, reader settings, censor mode, search history).
- `<output>/failed_codes.txt`: Written in the output directory (and merged across runs) if any galleries fail during a batch run.

## Web Reader Reference

The local web reader provides a filterable library grid (with `PDF`/`CBZ` format badges and live auto-refresh via SSE during `--serve` downloads), Tags and Artists directories, a Random gallery picker, local bookmarks and reading progress, vertical strip and single-page reading modes, configurable image fit (`width`, `height`, `original`), zoom/scroll speed, and an image visibility toggle (`Show Images`, `Censor (Hover)`, `Fully Censor`). When exposed over LAN, changing the library folder and triggering rescans are restricted to local loopback clients, while bookmarks, reading progress, and preferences sync normally across connected devices.

### Screenshots

![Web reader library grid](https://raw.githubusercontent.com/aldenasf/nh-dl/main/docs/images/home-library.png)

![Web reader gallery details](https://raw.githubusercontent.com/aldenasf/nh-dl/main/docs/images/gallery-details.png)

![Web reader page view](https://raw.githubusercontent.com/aldenasf/nh-dl/main/docs/images/reader.png)

### Search Syntax

The web reader search bar supports space-separated terms, `-` negation, autocomplete suggestions, saved/starred searches, and quoted phrases:

| Query | Filter |
| :--- | :--- |
| `tag:vanilla`, `-tag:yaoi` | Include or exclude tag |
| `artist:"name"` | Filter by artist |
| `parody:"name"` | Filter by parody |
| `character:"name"` | Filter by character |
| `group:"name"` | Filter by group |
| `language:english`, `lang:japanese` | Filter by language |
| `category:doujinshi` | Filter by category |
| `title:"text"`, `jtitle:"text"` | Match English/pretty title or Japanese title |
| `pages:20`, `pages:10-30`, `pages:>=50` | Exact, range, or comparison (`>`, `<`, `>=`, `<=`, `=`) page count |
| `uploaded:7d` | Downloaded within the last `N` days |
| `#177013` | Exact gallery ID |

### Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `A` / `Left` | Previous page (`Shift` skips 5 pages) |
| `D` / `Right` | Next page (`Shift` skips 5 pages) |
| `W` / `Up` | Scroll up (`Shift` scrolls faster) |
| `S` / `Down` | Scroll down (`Shift` scrolls faster) |
| `F` | Cycle image fit (`width` -> `height` -> `original`) |
| `+` / `-` | Zoom in / out (100% to 300%) |
| `Esc` | Close modal or return to gallery info |

## Development

This repository is a pnpm workspace monorepo with two packages:

- `packages/core` (`@nh-dl/core`) — headless nhentai API client, DoH downloader, storage helpers, and PDF/CBZ exporters (`"."` and `"./exporters"`).
- `packages/nh-dl` (`nh-dl`) — CLI and local offline web reader depending on `@nh-dl/core` via `workspace:*`.

```bash
pnpm install
pnpm run check
pnpm run format
pnpm run typecheck
pnpm run build
pnpm test
```

## License

MIT