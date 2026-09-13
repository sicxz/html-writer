# HTML Writer

I built HTML Writer because I needed to change copy in finished HTML files without digging through the markup or spending AI tokens on tiny edits.

HTML Writer opens the rendered document, keeps its existing CSS and layout in view, and unlocks only text that it can map back to the original source. Save changes the mapped ranges instead of serializing the whole page.

> **Release status:** `0.2.0-beta.1` is a preview candidate. macOS packages use an ad-hoc signature and are not notarized; Windows packages are unsigned. A target is supported only after its exact package passes native CI and appears on the [GitHub Releases page](https://github.com/sicxz/html-writer/releases).

![HTML Writer editing mapped text in a styled sample document](docs/images/html-writer-editor.png)

This is the packaged macOS app running the same synthetic document used by the native release smoke test.

## What you can do

- Open one `.html` or `.htm` file as a direct-file workspace; neighboring HTML documents are not added to the document rail.
- Open a folder when you want a document list; HTML Writer discovers HTML files recursively and skips backups and symbolic links.
- Switch between Edit and Preview while keeping the document's own styles visible.
- Edit mapped paragraphs, headings, list items, table cells, blockquotes, and safe text containers.
- Apply paragraph or H1-H6 formatting, bold, italic, underline, links, bulleted lists, and numbered lists.
- Find text in Edit or Preview. Replace and Replace All work on mapped text in Edit.
- Undo, redo, paste plain or sanitized rich text, save a copy, export PDF, and use native keyboard shortcuts.
- Export an HTML content snapshot to Markdown or import Markdown into a new HTML document through a reviewed conversion preview.

HTML Writer opens a document in Edit when it can establish safe source mappings. If it cannot, the document stays available in Preview as read-only content.

## Downloads and system requirements

The release manifest declares these native targets:

| System | Preferred download | Alternative | Minimum |
| --- | --- | --- | --- |
| Apple Silicon Mac | `HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg` | `HTML-Writer-0.2.0-beta.1-macOS-arm64.zip` | macOS 13 Ventura |
| Intel Mac | `HTML-Writer-0.2.0-beta.1-macOS-x64.dmg` | `HTML-Writer-0.2.0-beta.1-macOS-x64.zip` | macOS 13 Ventura |
| 64-bit Windows PC | `HTML-Writer-0.2.0-beta.1-Windows-x64-Setup.exe` | `HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip` | Windows 10 |

Electron 44 requires macOS 13 or later and Windows 10 or later. Electron 44 publishes only 64-bit builds. HTML Writer currently packages macOS arm64, macOS x64, and Windows x64; it does not publish Linux, Windows Arm, or 32-bit builds. See the [Electron 44 release notes](https://www.electronjs.org/blog/electron-44-0) and [Electron's Windows compatibility note](https://www.electronjs.org/docs/latest/breaking-changes#removed-windows-7--8--81-support).

The DMG is the normal macOS install; the macOS ZIP is a manual-extraction alternative. The Squirrel Setup executable is the normal Windows install; the Windows ZIP is a portable alternative. HTML Writer does not currently check for or install updates in any format.

### First launch on macOS

The preview is not signed with an Apple Developer ID and has not been notarized. Gatekeeper may block it.

1. Download the architecture-matched DMG from this repository's release page, or use the matching ZIP as a manual alternative.
2. Compare its SHA-256 digest with the checksum published on that release:

   ~~~sh
   shasum -a 256 HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg
   ~~~

3. From the DMG, drag HTML Writer to Applications. From the ZIP, extract it completely and move `HTML Writer.app` to Applications. Try to open the installed app once.
4. If macOS blocks it, use **System Settings > Privacy & Security > Open Anyway** only after you have verified the release URL and checksum.

Do not disable Gatekeeper globally and do not run a copied command that strips quarantine from unrelated files. Apple explains the scoped override and its risk in [Open apps safely on your Mac](https://support.apple.com/en-us/102445).

To uninstall the app, quit it and move `HTML Writer.app` to the Trash. Your documents, `.html-writer-backups`, recent-path preferences, and custom templates remain in place; review [PRIVACY.md](PRIVACY.md#removing-local-data) before removing those separately.

### First launch on Windows

The preview installer and portable executable are unsigned. Microsoft Defender SmartScreen may show “Windows protected your PC,” and managed computers may prohibit an override.

1. Download the x64 Setup executable or portable ZIP from this repository's release page. Extract the entire portable ZIP before running it.
2. In PowerShell, compare its SHA-256 digest with the checksum published on that release:

   ~~~powershell
   Get-FileHash .\HTML-Writer-0.2.0-beta.1-Windows-x64-Setup.exe -Algorithm SHA256
   ~~~

3. Run Setup for the installed version, then open HTML Writer from the Start menu. For the portable version, run `HTML Writer.exe` from the extracted folder.
4. If SmartScreen offers **More info > Run anyway**, use it only after you have verified the release URL and checksum. Follow your organization's policy on a managed computer.

Do not turn off SmartScreen system-wide. Microsoft documents unsigned-download behavior and the limits of overrides in [SmartScreen reputation for Windows app developers](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation).

If a release does not provide a matching checksum, do not override an operating-system warning for that file.

Quit HTML Writer, then uninstall the Setup version through **Settings > Apps > Installed apps**. To remove the portable version, quit the app and delete its extracted folder. Squirrel may retain a small `%LOCALAPPDATA%\HTMLWriter` directory containing its `Update.exe` and `.dead` uninstall tombstone. The release smoke test permits that known residue only after confirming that the application payload, package cache, shortcuts, and uninstall registration were removed. Either method leaves your documents, `.html-writer-backups`, recent-path preferences, and custom templates in place; review [PRIVACY.md](PRIVACY.md#removing-local-data) before removing those separately.

## A short tour

1. Choose **Open File…** for one document or **Open Folder…** for a collection.
2. Edit the visible text. CSS, scripts, images, layout attributes, table structure, and form controls stay locked.
3. Use **Find** in either mode. Switch to Edit to replace mapped text.
4. Choose **Preview** to inspect the result without edit affordances.
5. Save when the status changes to Unsaved. HTML Writer checks the source revision and creates a pre-save backup before replacing the file.
6. Use **Export PDF** or **Convert** when you need another format.

The sample at `fixtures/sample-workspace/index.html` is safe to use while learning the app.

## What Save changes

HTML Writer parses the original UTF-8 source with location data and assigns editable islands to ranges it can prove. The document preload submits only changed island markup. Before saving, the main process:

1. checks that the edit belongs to the current document session;
2. sanitizes the submitted markup and permits `href` as the only editable attribute;
3. verifies that every expected source slice is still present;
4. applies replacements from the end of the file toward the beginning;
5. stages a sibling temporary file, creates a backup, rechecks the file revision, and replaces the original atomically.

Bytes outside intentionally changed source ranges remain unchanged. If another program changes or removes the file, HTML Writer reports a conflict or missing file instead of silently overwriting it.

Read [the architecture](docs/ARCHITECTURE.md) for the process, protocol, and filesystem boundaries.

## Backups and recovery

Each successful replacement keeps the previous file contents under:

~~~text
<workspace>/.html-writer-backups/<relative-document-path>/
~~~

HTML Writer retains the ten newest backups for each document. A direct-file workspace uses the selected file's parent folder as its workspace.

There is no in-app restore command yet. To recover a version:

1. Quit HTML Writer.
2. Open the backup directory for the document.
3. Copy the newest timestamped file to a separate safe location.
4. Inspect that copy, then replace or rename the working document with your operating-system file manager.

A backup is the version immediately before a save, not a continuous history. Keep normal version control or another backup system for work that needs longer retention.

## Markdown conversion

Conversions create independent snapshots. HTML Writer never keeps an HTML file and Markdown file synchronized.

**Export Markdown** chooses a content root, converts supported semantic content to CommonMark plus GitHub Flavored Markdown, and previews every output before writing. CSS, layout wrappers, classes, IDs, scripts, and forms are removed. Local content images are copied beside the Markdown file; remote HTTPS images remain remote references. Underline, complex tables, missing assets, and other losses appear in the findings report.

**Import Markdown** accepts CommonMark, GFM, and limited YAML front matter. Raw HTML is shown as text, unsafe URLs and elements are rejected, heading IDs are deterministic, and the generated content is sanitized after conversion. Choose the built-in Foundry Document or Plain Document template, or install a validated declarative template pack.

A conversion writes nothing until its preview has no blocker and you confirm the destination. Changed source, destination, template, or asset input invalidates the preview and requires another analysis.

## Safety and privacy

HTML Writer treats opened documents as untrusted.

- The app shell and document view use Electron sandboxing and context isolation with Node integration disabled.
- Documents run in a separate session behind the root-confined `html-writer://` protocol.
- Page scripts, frames, forms, popups, navigation, workers, permissions, and active network requests are blocked.
- Renderer requests use narrow preload APIs. Main-process handlers validate the sender and request shape.
- Paths are canonicalized and confined to the selected file or workspace. Escaping symbolic links and backup paths are rejected.
- Release builds disable risky Electron fuses and load application code from the packaged ASAR.

The app has no account, telemetry, cloud sync, or automatic updater. It stores recent paths and installed templates in Electron's per-user application-data directory. Open documents may still load passive HTTPS images, styles, fonts, audio, or video. Those requests reveal the requested URL and network metadata such as your IP address to the remote host, although HTML Writer strips credentials and cookies. Read [PRIVACY.md](PRIVACY.md) for the complete policy.

Report a vulnerability through [GitHub private vulnerability reporting](https://github.com/sicxz/html-writer/security/advisories/new), not a public issue. See [SECURITY.md](SECURITY.md) for supported versions and reporting details.

## Current limits

- This is a content editor for static HTML documents, not a browser, source editor, page builder, or developer-tools replacement.
- HTML Writer does not promise that every HTML structure is editable. Ambiguous, overlapping, non-UTF-8, or unsafe content opens read-only.
- Stylesheets, inline styles, classes, IDs, arbitrary attributes, images, scripts, forms, frames, and layout structure are not editable.
- Markdown conversion preserves a supported semantic subset, not arbitrary HTML layout or CSS.
- Conversion destinations stay inside the active workspace. In a folder workspace, Save As also stays inside that folder; a direct-file workspace can save a copy elsewhere.
- Markdown authoring, live paired-file synchronization, file associations, automatic updates, and cloud storage are not implemented.
- Preview binaries are not Developer ID signed, notarized, Authenticode signed, or available through the Mac App Store or Microsoft Store.
- Linux, Windows Arm, and 32-bit operating systems are not release targets.

## Preview feedback

If you try a published preview, use the [preview feedback form](https://github.com/sicxz/html-writer/issues/new?template=preview_feedback.yml) for install results, editing friction, and platform requests. Include the app version, operating system, CPU architecture, and install format. Use an invented or reduced fixture instead of attaching a private or client document.

Use the regular [issue chooser](https://github.com/sicxz/html-writer/issues/new/choose) for a reproducible bug or focused feature request. Report security problems privately as described in [SECURITY.md](SECURITY.md).

## Build from source

Install [Node.js](https://nodejs.org/) 22.12 or later and npm 10.9.8. Build on the operating system and CPU architecture you intend to test.

~~~sh
git clone https://github.com/sicxz/html-writer.git
cd html-writer
npm ci
npm start
~~~

Run the local quality gates:

~~~sh
npm run check
npm run assets:verify
npm run audit:production
npm run audit:build
npm run release:preflight
~~~

Create packages only on the matching native host:

~~~sh
# Apple Silicon Mac
npm run make -- --target=darwin-arm64

# Intel Mac
npm run make -- --target=darwin-x64

# 64-bit Windows
npm run make -- --target=win32-x64
~~~

Canonical release files are written under `out/release/<target>/`. Unpacked applications used by the smoke test are written under `out/package/<target>/`. Package creation alone is not a support result; the packaged application must pass its native behavioral smoke.

See [CONTRIBUTING.md](CONTRIBUTING.md) before changing code. The [distribution guide](docs/DISTRIBUTION.md) explains preview, signed direct-download, and app-store release paths.

## Project links

- [Changelog](CHANGELOG.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Distribution status and store requirements](docs/DISTRIBUTION.md)
- [Contributing](CONTRIBUTING.md)
- [Support](SUPPORT.md)
- [Security policy](SECURITY.md)
- [Privacy policy](PRIVACY.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)

HTML Writer is available under the [MIT License](LICENSE).
