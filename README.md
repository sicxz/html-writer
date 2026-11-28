<p align="center">
  <img src="assets/icon.png" alt="HTML Writer icon" width="96" height="96" />
</p>

<h1 align="center">HTML Writer</h1>

<p align="center">
  <strong>Edit the words. Keep the document.</strong><br />
  A free, open-source, privacy-first desktop editor for macOS and Windows that lets you edit copy inside styled HTML documents without touching the code.
</p>

<p align="center">
  <a href="https://github.com/sicxz/html-writer/releases/latest"><img src="https://img.shields.io/github/v/release/sicxz/html-writer?label=Download&color=f16529" alt="Download latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://ko-fi.com/sicxz"><img src="https://img.shields.io/badge/Support-Ko--fi-ff5e5b?logo=ko-fi&logoColor=white" alt="Support on Ko-fi" /></a>
  <a href="https://github.com/sponsors/sicxz"><img src="https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" /></a>
</p>

<p align="center">
  <img src="docs/assets/html-writer-preview.png" alt="HTML Writer editing a styled HTML document" width="100%" />
</p>

---

## Why HTML Writer?

HTML is great for slide decks, reports, memos, and shareable pages—especially now that AI agents can generate polished HTML files and document artifacts in seconds.

The catch is editing them. Nobody wants to spend five minutes digging through markup—or re-prompting an agent and hoping it doesn’t break the layout—just to change “and” to “the.” Traditional WYSIWYG editors quietly rewrite your HTML, and code editors slow down simple copy edits.

**HTML Writer takes a different approach:** it renders each document in its own styles, unlocks only safely source-mapped text regions, and patches your edits straight back into the exact byte ranges of the original file—leaving your layout, classes, styles, and scripts untouched.

## Features

- **Single file or folder workspace:** Open one `.html`/`.htm` file directly (keeping sibling files hidden) or open a folder to browse all HTML documents recursively.
- **Source-preserving editing:** Edit paragraphs, headings (`H1`–`H6`), list items, table cells, blockquotes, and visible text in safe custom elements with bold, italic, underline, links, lists, undo/redo, and sanitized paste.
- **Safe by default:** Page scripts, forms, frames, popups, navigations, and browser permissions stay disabled. Local assets are confined to the active workspace root, and remote HTTPS assets are loaded without cookies or credentials.
- **Source-safe Find & Replace:** Search visible mapped text in Edit or Preview mode, and replace plain text strictly inside editable islands.
- **Automatic backups & conflict detection:** Verifies file revisions before saving, writes atomically, and keeps the 10 most recent pre-save backups in `.html-writer-backups/`.
- **PDF export:** Exports crisp PDFs respecting the document’s `@media print` CSS and backgrounds.
- **HTML ↔ Markdown conversion:** Preflight analysis before writing—exports clean CommonMark + GFM with loss reports, or imports Markdown into built-in or custom CSS template packs.

## Download & Install

Grab the latest prebuilt binary from **[GitHub Releases](https://github.com/sicxz/html-writer/releases/latest)**:

| Platform | Download | Notes |
| :--- | :--- | :--- |
| **macOS (Apple Silicon)** | `HTML Writer-<version>-arm64.dmg` | Drag **HTML Writer** to **Applications** |
| **macOS (Intel)** | `HTML Writer-<version>-x64.dmg` | Drag **HTML Writer** to **Applications** |
| **Windows (64-bit)** | `HTML-Writer-<version>-Setup.exe` or `.zip` | Standard installer or portable archive |

> **First-launch note (unsigned builds):** If you download an unsigned build before code signing is enabled for that platform, macOS Gatekeeper or Windows Defender SmartScreen may show an unverified publisher warning. On Windows, click **More info → Run anyway**; on macOS, right-click the app → **Open** (or build from source below).

## Keyboard Shortcuts

| Action | macOS | Windows / Linux |
| :--- | :--- | :--- |
| Open File / Open Folder | `Cmd+O` / `Cmd+Shift+O` | `Ctrl+O` / `Ctrl+Shift+O` |
| Save / Save As | `Cmd+S` / `Cmd+Shift+S` | `Ctrl+S` / `Ctrl+Shift+S` |
| Toggle Edit / Preview | `Cmd+E` | `Ctrl+E` |
| Find / Find & Replace | `Cmd+F` / `Cmd+Option+F` | `Ctrl+F` / `Ctrl+H` |
| Find Next / Previous | `Cmd+G` / `Cmd+Shift+G` | `Ctrl+G` / `Ctrl+Shift+G` |
| Bold / Italic / Underline / Link | `Cmd+B` / `I` / `U` / `K` | `Ctrl+B` / `I` / `U` / `K` |
| Undo / Redo | `Cmd+Z` / `Cmd+Shift+Z` | `Ctrl+Z` / `Ctrl+Y` or `Ctrl+Shift+Z` |

## Documentation

- **[User Guide](docs/USER_GUIDE.md)** — Editing workflow, backups, conflict recovery, PDF export, and Markdown conversion
- **[Template Packs](docs/TEMPLATE_PACKS.md)** — Creating custom `.htmlwriter-template` packs or generating templates from CSS
- **[Security Policy](SECURITY.md)** — Sandboxing, CSP, protocol containment, and how to report vulnerabilities
- **[Contributing](CONTRIBUTING.md)** — Local setup, tests, and architecture guidelines

## Support HTML Writer

HTML Writer is completely free and open source under the MIT License—no subscriptions, no telemetry, and no cloud accounts. If it saves you time, consider supporting its development:

- **[Buy me a coffee on Ko-fi](https://ko-fi.com/sicxz)**
- **[Sponsor on GitHub](https://github.com/sponsors/sicxz)**

## Building from Source

Requirements: macOS or Windows, **Node.js 22.12+**, and **npm**.

```sh
git clone https://github.com/sicxz/html-writer.git
cd html-writer
npm install
npm start
```

Run checks and build local installers:

```sh
npm run check
npm run make
```

### Signed & Notarized macOS Releases

Local `npm run make` builds on macOS default to an ad-hoc signature so development builds launch without certificates. To sign and notarize a release build with an Apple Developer ID:

```sh
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
# Use App Store Connect API key (recommended for CI):
export APPLE_API_KEY="/path/to/AuthKey_XXXXXXXXXX.p8"
export APPLE_API_KEY_ID="XXXXXXXXXX"
export APPLE_API_ISSUER="00000000-0000-0000-0000-000000000000"
# Or Apple ID + app-specific password:
# export APPLE_ID="you@example.com"
# export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
# export APPLE_TEAM_ID="TEAMID"

npm run make:mac:arm64
npm run make:mac:x64
```

Tagging a version (`git tag v0.2.0 && git push origin v0.2.0`) triggers [release.yml](.github/workflows/release.yml) to build macOS (`arm64` + `x64`) and Windows (`x64`) artifacts into a draft GitHub Release.

## License

[MIT](LICENSE)
