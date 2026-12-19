<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="96" height="96" alt="Zoku logo" />

# Zoku

**The desktop companion built to follow airing anime effortlessly — from release schedule and matched torrents to local playback and watch stats.**

100% Free · 100% Local · No Account Required · No Ads

**English** · [Español](./README.es.md)

[![Version](https://img.shields.io/badge/version-1.3.0-e6ff00?style=flat-square&labelColor=0d1117)](https://github.com/Zorieldev/zoku/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-00d8ff?style=flat-square&labelColor=0d1117)](https://github.com/Zorieldev/zoku/releases)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&labelColor=0d1117&logo=tauri&logoColor=white)](https://v2.tauri.app/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&labelColor=0d1117&logo=react&logoColor=black)](https://react.dev/)
[![Rust](https://img.shields.io/badge/Rust-Backend-DEA584?style=flat-square&labelColor=0d1117&logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square&labelColor=0d1117)](./LICENSE)

<p>
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#external-player-support">External Players</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#building-from-source">Development</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#privacy-and-local-data">Privacy</a> ·
  <a href="#feedback-and-bug-reports">Feedback</a> ·
  <a href="#license">License</a>
</p>

<br />

<img src="docs/screenshots/dashboard.png" alt="Zoku Home Dashboard showing Continue Watching, Upcoming Episodes, and New Files" width="100%" />

</div>

---

## Built for Airing Anime

If you watch seasonal anime locally, keeping up with weekly episodes usually means checking release calendars every day, searching Nyaa manually, filtering fansubs and resolutions, and organizing files by hand.

**Zoku removes that entire routine.** It tracks when every episode airs, pairs newly released episodes directly with matching torrents based on your preferred fansubs and resolution, watches your anime folder in real time, and lets you hit **Play** the moment a file finishes downloading.

### What Zoku Is — and Isn't

- **Local-first library & airing radar:** Connects seasonal schedules, torrent discovery, local folders, watch progress, ratings, and personal notes in a single dark-HUD desktop app.
- **External player companion:** **Zoku is not a built-in video player.** It launches episodes in your preferred desktop player (**MPV**, **MPC-HC / MPC-BE**, **VLC**, **PotPlayer**, or any custom `.exe`) and reads live playback telemetry where supported.
- **Free, local, and account-free:** No sign-ups, no subscriptions, no ads, no cloud lock-in, and no media hosting or streaming. Install it, pick your folder, and everything stays strictly on your PC.

---

## Features

### Airing Schedule & Release Radar
- **Recent & Upcoming Timeline:** See today's and upcoming airings alongside real disk availability — instantly separating episodes ready to play from those ready to download (`Available`).
- **Native Airing Reminders & Badges:** Optional Windows desktop notifications when tracked airing episodes release, plus unread notification badges on the taskbar and system tray.
- **Tailored Nyaa RSS Integration:** Filter feeds by language (**English** / **Spanish**), preferred resolution, trusted fansub presets, and per-series search aliases without leaving the app.
- **Seasonal Discovery:** Browse seasonal lineups and search the catalog via the **AniList GraphQL API** with request coalescing and rate-limit handling.

### Local Library & Drive Safety
- **Real-time Rust Watcher (`notify`):** Automatically detects new `.mkv`, `.mp4`, `.avi`, `.webm`, and `.mov` files while ignoring partial downloads (`.!qb`, `.part`, `.bc!`).
- **Smart Linking & Folder Actions:** Auto-matches series folders while letting you re-link directories, configure custom disk aliases, open local series folders directly, and review unlinked folders.
- **Master-Detail List Preview:** In List view, inspect a sticky preview panel with your personal score, watch time, interactive episode rating curve, scrollable watch history, keyboard navigation, and accurate last-watched sorting.
- **Non-Destructive by Design:** Unplugged external drives never wipe your progress. Optional completion cleanup moves watched files to the **Windows Recycle Bin** and checks Windows file locks beforehand.

### External Video Player Integration
- **Automatic Player Discovery:** Scans Windows for installed players (`MPV`, `MPC-HC`, `MPC-BE`, `VLC`, `PotPlayer`), detects your system default player, or accepts any custom executable.
- **Live Playback Bar:** Displays active episode status, playback progress, and automatically marks episodes watched once your threshold is reached.
- **Optional Discord Rich Presence:** Displays the anime and episode currently playing on your Discord profile via local Discord IPC.

### Episode Diary, History & Analytics
- **Series, Episode Notes & Batch Selection:** Score shows, write episode-by-episode notes with autosaved drafts, customize rating criteria, and batch-toggle or delete watched episodes in *Anime Details*.
- **4-Tab Statistics & History:** Explore daily and monthly watch history (including watched episodes and dropped series) plus *Overview*, *Habits* (activity heatmap), *Library*, and *Ratings* — filterable by source (*All*, *Player*, *Manual*).

### Desktop Polish & Data Portability
- **Resilient Local Storage:** Atomic writes (`.tmp` + rename) with corrupt-file isolation protect your records.
- **Local Backups & Safe Restore:** Scheduled and manual local backups, file export/import, and pre-restore archive inspection from *Settings → Data*.
- **MAL & AniList XML Export:** Export your list, progress, scores, and reviews anytime from *Settings → Data*.
- **Bilingual & Lightweight:** Full **English / Spanish** UI and system tray menu, optional **Launch with Windows** (including minimized-to-tray startup), single-instance guard, memory trimming on minimize, and a startup release notifier linking straight to GitHub Releases.

---

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/recent.png" alt="Zoku Recent Episodes view" width="100%" />
      <br />
      <sub><strong>Recent & Schedule</strong> — Daily aired episodes paired with local availability and direct torrent/play actions.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/torrents.png" alt="Zoku Torrents Nyaa RSS feed" width="100%" />
      <br />
      <sub><strong>Torrents</strong> — Nyaa RSS feeds filtered by language, fansub presets, and preferred resolution.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/library.png" alt="Zoku Library grid view" width="100%" />
      <br />
      <sub><strong>Library</strong> — Filter across linked series and local folders by status, files, or sort order.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/anime-details.png" alt="Zoku Anime Details view" width="100%" />
      <br />
      <sub><strong>Anime Details</strong> — Metadata, local file mapping, episode launch controls, ratings, and notes.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/discover.png" alt="Zoku Seasonal Discover view" width="100%" />
      <br />
      <sub><strong>Discover</strong> — Seasonal anime radar and catalog search powered by AniList.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/stats.png" alt="Zoku Statistics Overview" width="100%" />
      <br />
      <sub><strong>Stats</strong> — Watch time, habits heatmap, library breakdown, and rating distributions by tracking source.</sub>
    </td>
  </tr>
</table>

---

## External Player Support

| Player | Auto-Detect | Launch Episodes | Tracking Mode | Setup Notes |
| :--- | :---: | :---: | :--- | :--- |
| **MPV** | Yes | Yes | **Live Telemetry (IPC Pipe)** | Recommended. Real-time position, pause/seek/EOF detection, and seamless episode switching with zero extra setup. |
| **MPC-HC / MPC-BE** | Yes | Yes | **Live Telemetry (Web Interface)** | Enable *Options → Player → Web Interface* (default port `13579`, customizable in Zoku). Falls back to timer when disconnected. |
| **VLC** | Yes | Yes | **Process + Estimated Timer** | Tracks active player process and estimated playback duration. |
| **PotPlayer** | Yes | Yes | **Process + Estimated Timer** | Tracks active player process and estimated playback duration. |
| **Custom `.exe` / System Default** | Default / Manual | Yes | **Process + Estimated Timer** | Works with any desktop video player executable. |

---

## Installation

### Requirements
- **OS:** Windows 10 or Windows 11 (64-bit)
- **Runtime:** [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (pre-installed on Windows 11 and most Windows 10 systems)
- **Video Player:** An external desktop player installed locally (**MPV** recommended for live IPC telemetry)

### Quick Start
1. Download the latest Windows installer (`.exe` NSIS setup) from [**GitHub Releases**](https://github.com/Zorieldev/zoku/releases).
2. Run the installer and launch **Zoku**.
3. Follow the onboarding setup to choose your **anime library folder**, **external video player**, and **fansub preferences**.

---

## Building from Source

### Prerequisites
- [Node.js](https://nodejs.org/) (v20 or newer recommended)
- [Rust toolchain](https://www.rust-lang.org/tools/install) (`rustup`, `cargo`)
- **Microsoft C++ Build Tools** (Visual Studio Build Tools with *Desktop development with C++*)
- **WebView2 Runtime**

### Commands

```bash
# 1. Clone the repository
git clone https://github.com/Zorieldev/zoku.git
cd zoku

# 2. Install frontend dependencies
npm install

# 3. Run in development mode (Vite + Tauri)
npm run tauri dev

# 4. Build the production Windows installer (NSIS)
npm run tauri build
```

### Linting & Tests

```bash
# ESLint check
npm run lint

# Frontend unit & integration tests (Vitest)
npm test

# Frontend production bundle check
npm run build

# Rust backend tests
cd src-tauri && cargo test
```

---

## Architecture

### Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 19, Vite 7, React Router 7, CSS Modules, `i18next` / `react-i18next` |
| **Desktop Shell** | Tauri v2, WebView2, Native System Tray, Native Notifications & Taskbar Badges, Single-Instance Guard |
| **Backend (Rust)** | Tokio, Reqwest, `notify` (filesystem watcher), `rss`, `trash` (Recycle Bin), `winreg`, `windows-sys` |

### Project Structure

```text
zoku/
├── docs/screenshots/          # Application screenshots
├── src/
│   ├── assets/                # Brand assets & custom fonts
│   ├── components/            # UI primitives, layout shell, modals (incl. UpdateModal), cards, ratings
│   ├── context/               # Store, Anime, Library, Playback, Rating, Torrent, Updater providers
│   ├── hooks/                 # Custom React hooks
│   ├── i18n/ & locales/       # Bilingual translations (en.json / es.json)
│   ├── pages/                 # Dashboard, Library, AnimeDetails, Discover, Recent, History, Stats, Torrents, Configuration
│   ├── services/              # AniList client, Nyaa service, backups, autostart, Discord RPC, player discovery & tracking, release check, XML export
│   └── utils/                 # Parsing, progress calculation, stats aggregation, linking rules
└── src-tauri/
    └── src/
        ├── player_tracking/    # MPV IPC, MPC Web Interface, process identity verification
        ├── airing_reminders.rs # Native Windows airing reminder notifications
        ├── app_store.rs        # Local JSON store & rating drafts persistence
        ├── atomic_file.rs      # Crash-safe atomic file writes
        ├── autostart.rs        # Windows Run-key autostart & minimized launch management
        ├── backup.rs           # Local scheduled/manual backups, inspection & restore
        ├── discord_rpc.rs      # Local Discord Named Pipe Rich Presence client
        ├── playback.rs         # Windows player discovery, launcher & lock checks
        ├── recent_activity.rs  # Recent playback & activity persistence
        ├── release_check.rs    # Optional GitHub Releases version check
        ├── secure_fs.rs        # Scoped library scanning, file watcher, folder open & Recycle Bin deletion
        ├── settings_exit.rs    # Unsaved-settings exit guard & window lifecycle
        ├── torrent.rs          # AniList GraphQL proxy & Nyaa RSS fetcher
        ├── tray.rs             # Localized Windows system tray menu & unread taskbar/tray badges
        └── xml_export.rs       # MyAnimeList / AniList XML export command
```

---

## Privacy and Local Data

- **Local storage:** Your library mappings, watch progress, personal notes, ratings, local backups, and preferences stay on your local machine.
- **Network requests:** Zoku only makes outbound requests to the **AniList GraphQL API** (metadata, seasons, airing schedules), **Nyaa RSS** (when browsing or refreshing feeds in *Torrents*), and the **GitHub Releases API** (`api.github.com/repos/Zorieldev/zoku/releases/latest` for optional update notifications), plus local IPC/HTTP calls to your own **MPV** / **MPC** process during playback and local Named Pipe IPC to your **Discord** desktop client when Rich Presence is enabled.
- **No telemetry:** Zero third-party analytics, zero crash beacons, and anytime XML export via **Settings → Data → Export XML list**.

---

## Feedback and Bug Reports

Zoku is a personal project developed and maintained independently by **Zorieldev** (pull requests are not expected). If you run into a bug or want to suggest an improvement, feel free to open a [GitHub Issue](https://github.com/Zorieldev/zoku/issues).

---

## Links

- **GitHub:** https://github.com/Zorieldev/zoku
- **Releases:** https://github.com/Zorieldev/zoku/releases
- **X (Twitter):** https://x.com/zorieldev

---

## License

Copyright © 2026 Zorieldev

Source code is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see [LICENSE](./LICENSE).

**Brand & Trademark Notice:** The **Zoku** name, logo, and visual identity belong to **Zorieldev** and are not covered by the GPL-3.0 code license. Forks and derivative distributions must use a distinct name and icon.
