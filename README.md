# HTML Writer

HTML Writer is a macOS desktop editor for changing the words in existing HTML
files without turning the whole document into a code editor. It renders each
document in its own styles, unlocks only source-mapped text regions, and patches
those ranges back into the original source.

## What it does

- Opens one `.html`/`.htm` file directly, without adding sibling HTML files to
  the document list.
- Can also open a folder and recursively find all of its HTML documents.
- Renders local passive assets inside that folder and credential-free HTTPS
  images, styles, fonts, and media.
- Keeps page scripts, forms, frames, popups, navigation, and permissions
  disabled.
- Edits paragraphs, headings, list-item text, table-cell text, blockquotes, and
  visible text in safe custom elements.
- Supports paragraph/H1–H6, bold, italic, underline, links, bulleted and
  numbered lists, undo, redo, and sanitized paste.
- Finds safely mapped visible text in Edit or Preview, with literal
  case-sensitive search and plain-text Replace/Replace All in Edit.
- Checks file revisions, saves atomically, and stores ten pre-save backups in
  `.html-writer-backups`.
- Exports PDF with the document’s print CSS and backgrounds.
- Analyzes HTML-to-Markdown and Markdown-to-HTML conversions before writing.
- Includes Foundry Document and Plain Document templates plus validated custom
  template packs.

## Development

Requirements: macOS on Apple Silicon, Node.js 22 or newer, and npm.

```sh
npm install
npm start
```

Verification:

```sh
npm run check
npm run make
hdiutil attach -readonly -nobrowse \
  "out/make/HTML Writer-$(node -p "require('./package.json').version")-arm64.dmg"
npm run smoke:packaged -- --app "/Volumes/HTML Writer/HTML Writer.app"
hdiutil detach "/Volumes/HTML Writer"
```

The packaged application is stored at
`out/package/HTML Writer-<version>-arm64.zip`, and the DMG installer is written
under `out/make/`. Keeping the `.app` archived prevents macOS File Provider
metadata in a Documents-backed workspace from invalidating its signature. The
package uses a local ad-hoc signature so an arm64 development build can launch;
V1 deliberately does not add Developer ID distribution signing, notarization,
auto-update, telemetry, or cloud storage.

`npm run smoke:packaged` launches the selected app with isolated user data,
opens one sample HTML file, verifies that sibling documents stay hidden,
exercises source-safe Find/Replace, Edit and Preview geometry, link validation,
formatting, and saving through the real IPC path, confirms a pre-save backup,
and checks that the fixture’s page-authored script remains inert. Smoke the app
mounted from the DMG so the tested artifact is the one being handed off.

## Editing safety model

HTML Writer never gives an untrusted page Node.js access. The trusted
application shell and the document view run with Electron sandboxing, context
isolation, no Node integration, denied permissions, blocked navigation, and
separate sessions. Documents are served through the root-confined
`html-writer://` protocol with a restrictive CSP.

The editor maps supported elements to exact source offsets. On save it
sanitizes the submitted island, verifies the original revision and expected
source slice, applies replacements back-to-front, writes a pre-save backup,
and atomically replaces the file. If safe source mapping is unavailable, the
document opens read-only.

## Markdown conversion

Conversion files are independent snapshots, not synchronized pairs.

- **Export Markdown** selects a content root (`main`, `article`, then `body`),
  emits clean CommonMark plus GFM, reports lossy constructs, and copies local
  content assets beside the Markdown file.
- **Import Markdown** parses CommonMark/GFM and portable front matter, escapes
  raw HTML, sanitizes semantic HTML, applies a validated template, and stages
  the HTML and assets before commit.

Portable front matter is limited to `title`, `description`, `author`, `date`,
and `lang`. CSS supplies appearance; it does not infer document structure.

## Template packs

An unpacked `.htmlwriter-template` directory contains:

```text
template-name/
  html-writer-template.json
  document.html
  preview.png
  styles/
  assets/
```

`document.html` must contain exactly one `data-html-writer-content` element.
Optional metadata targets use `data-html-writer-field="title"`,
`description`, `author`, or `date`. Packs are declarative: scripts, executable
helpers, forms, frames, event attributes, unsafe URLs, path traversal,
symlinks, and CSS import cycles are rejected.

Template CSS is handled by a deliberately strict, shared scanner so validation
and output rewriting cannot disagree. CSS backslash escapes and `image-set()`
are currently rejected; use literal selectors/characters and ordinary `url()`
references in template packs.
