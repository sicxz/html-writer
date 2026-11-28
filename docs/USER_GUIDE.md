# HTML Writer User Guide

HTML Writer lets you edit the copy inside existing HTML documents while keeping the surrounding layout, styles, scripts, and markup intact.

---

## Opening Documents

You can work in two modes:

- **Open File (`Cmd+O` / `Ctrl+O`):** Opens a single `.html` or `.htm` file directly. Sibling HTML files in the same folder stay hidden, while local passive assets (CSS, images, fonts, media) referenced by that document still render.
- **Open Folder (`Cmd+Shift+O` / `Ctrl+Shift+O`):** Recursively discovers every `.html` and `.htm` document inside a folder and lists them in the left sidebar. Symlinks and `.html-writer-backups` directories are automatically skipped.

Recently opened files and folders appear in the **Recent** list for quick reopening.

---

## Edit Mode vs. Preview Mode

Toggle between **Edit** and **Preview** at any time with the header switch or `Cmd+E` / `Ctrl+E`:

- **Edit Mode:** Unlocks safely mapped text regions (paragraphs, headings `H1`–`H6`, list items, table cells, blockquotes, and visible text in safe custom elements). Everything else—layouts, forms, scripts, navigation, and structural wrappers—stays locked so you cannot accidentally break the page.
- **Preview Mode:** Displays the rendered page cleanly without editing overlays so you can inspect typography, spacing, and visual balance.
- **Read-Only Fallback:** If an HTML file has ambiguous structure that cannot be safely mapped back to exact source offsets, HTML Writer opens it read-only rather than risking corrupted markup.

### Formatting & Links

While editing inside a text region, use the formatting toolbar or keyboard shortcuts:

| Action | macOS | Windows / Linux |
| :--- | :--- | :--- |
| Open File | `Cmd+O` | `Ctrl+O` |
| Open Folder | `Cmd+Shift+O` | `Ctrl+Shift+O` |
| Save | `Cmd+S` | `Ctrl+S` |
| Save As | `Cmd+Shift+S` | `Ctrl+Shift+S` |
| Toggle Edit / Preview | `Cmd+E` | `Ctrl+E` |
| Bold / Italic / Underline | `Cmd+B` / `Cmd+I` / `Cmd+U` | `Ctrl+B` / `Ctrl+I` / `Ctrl+U` |
| Insert or Edit Link | `Cmd+K` | `Ctrl+K` |
| Undo / Redo | `Cmd+Z` / `Cmd+Shift+Z` | `Ctrl+Z` / `Ctrl+Y` or `Ctrl+Shift+Z` |
| Find | `Cmd+F` | `Ctrl+F` |
| Find Next / Previous | `Cmd+G` / `Cmd+Shift+G` | `Ctrl+G` / `Ctrl+Shift+G` |
| Find and Replace | `Cmd+Option+F` | `Ctrl+H` |

Links stay inert inside HTML Writer so clicking them never navigates away, and only safe URL schemes (`https:`, `http:`, `mailto:`, `tel:`, and relative/fragment links) are accepted.

---

## Find and Replace

- **Find** works in both Edit and Preview modes across safely mapped visible text (hidden elements are skipped).
- **Match Case (`Aa`)** toggles exact case matching.
- **Replace / Replace All** operates strictly inside editable text islands in Edit mode—never touching HTML tags, attribute names, or scripts.

---

## Saving, Backups & Conflict Protection

Every save follows a strict safety pipeline:

1. **Revision verification:** HTML Writer checks the file’s hash, size, and modification time before writing. If another editor modified or deleted the file while you had unsaved edits, HTML Writer flags a **Conflict** and refuses to overwrite external changes—you can use **Save As** to keep your version safely.
2. **Pre-save backup:** Before replacing a file, HTML Writer saves a timestamped copy inside `.html-writer-backups/` within the active workspace and retains the **10 most recent backups** per file.
3. **Atomic write:** The updated file is written to a temporary sibling file, flushed to disk, and atomically renamed into place.

---

## Exporting PDF

Click **Export PDF** (or **File → Export PDF…**) to render the document with its print CSS (`@media print`, `@page` size) and backgrounds enabled. If you have unsaved edits, HTML Writer saves the document first so the exported PDF matches what you see.

---

## Converting Between HTML and Markdown

Open the **Conversion Desk** from the header (**Convert**) or sidebar (**Import Markdown**). Conversions are independent snapshots (not live-synced pairs) and always run an **analysis preflight** before writing any files:

- **Export Markdown (`HTML → MD`):**
  - Automatically detects the main content root (`<main>`, `<article>`, or `<body>`, selectable in the preflight panel).
  - Emits clean CommonMark + GitHub Flavored Markdown with optional portable YAML front matter (`title`, `description`, `author`, `date`, `lang`).
  - Lists any lossy constructs (such as complex layout wrappers or scripts) in the **Findings** tab and copies referenced local images into a sibling `.assets` folder.
- **Import Markdown (`MD → HTML`):**
  - Parses CommonMark/GFM and portable front matter, escapes raw HTML, sanitizes semantic markup, and renders the result inside your chosen HTML template pack.
  - Lets you preview the styled HTML and inspect the exact file manifest before clicking **Create file**.

To customize the templates available during Markdown import, see [Template Packs](TEMPLATE_PACKS.md).
