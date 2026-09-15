# HTML Writer architecture

This document describes the architecture implemented for `0.2.0-beta.1`. It is a guide to the current trust boundaries and file-writing rules, not a promise that arbitrary HTML can be edited.

## System map

HTML Writer is an Electron desktop application with four execution contexts. Opened HTML never shares a renderer with the application controls.

```mermaid
flowchart LR
    U[User] --> S[Sandboxed application shell]
    S -->|Frozen, typed preload API| M[Main process]
    M --> W[Workspace and document services]
    W --> F[(Selected files and backups)]
    M -->|Root-confined protocol| D[Isolated document WebContentsView]
    D -->|Session-bound patches| M
    M --> C[Conversion coordinator]
    C -->|AST conversion| CW[Node worker thread]
    M --> P[Hidden PDF renderer]
```

| Context | What it is allowed to do | What it is not trusted with |
| --- | --- | --- |
| Main process | Own native dialogs, paths, workspace state, validation, saves, conversion commits, menus, and window lifecycle | Renderer-provided paths, markup, IDs, and revisions are never accepted without validation |
| Application shell | Render the toolbar, document rail, dialogs, and status; request operations through the preload API | Direct Node.js or filesystem access |
| Document view | Render one instrumented document and collect edits from mapped content islands | Application privileges, navigation, popups, forms, frames, permissions, or page-authored scripts |
| Conversion worker | Parse and transform a supplied content snapshot away from the UI thread | Filesystem publication or durable authority over a destination |

The main-process entry point is [`src/main.ts`](../src/main.ts). It applies platform identity and starts the application. Shared request and result shapes live in [`src/shared/contracts.ts`](../src/shared/contracts.ts).

## Application shell

The shell is served from `html-writer-app://renderer/main_window/index.html`, not from a general-purpose `file://` URL. [`src/main/app-protocol.ts`](../src/main/app-protocol.ts) accepts only the expected host, path segments, and passive application resource types under the bundled renderer root.

The shell `BrowserWindow` enables Electron sandboxing, context isolation, and web security, and disables Node integration. Its navigation and popup handlers allow only the application shell URL. [`src/preload.ts`](../src/preload.ts) exposes one frozen API through `contextBridge`; it does not expose `ipcRenderer` or filesystem paths.

The main process validates both the sender and payload for IPC requests. Renderer-facing identifiers are opaque handles. The main process resolves those handles against its own workspace, document, template, and conversion state before doing any filesystem work. This follows the boundary principles in Electron's [security checklist](https://www.electronjs.org/docs/latest/tutorial/security).

## Opened documents

An opened document is displayed in its own `WebContentsView` and Electron session. [`src/main/protocol.ts`](../src/main/protocol.ts) serves documents and passive local assets through `html-writer://` only after decoding and canonicalizing the path and proving that its real path remains inside the selected workspace. Backup directories, traversal, ambiguous encoding, escaping symbolic links, unsupported MIME types, and missing files are rejected.

The document content security policy disables scripts, connections, objects, frames, workers, forms, base URLs, and navigation. Inline styles remain available because preserving the existing appearance is part of the editor's purpose. The separate document session denies permissions and active requests. It permits credential-free HTTPS `GET` requests only for passive images, stylesheets, fonts, and media; request credentials and cookies are removed, response cookies are discarded, and the session cache is disabled.

Declarative Shadow DOM is rejected at the document-model boundary. A template with an activating `shadowrootmode` makes the document read-only, and the rendered copy omits that activating attribute while the source bytes remain unchanged. This is necessary because a closed shadow root would attach before the preload could inspect, search, or neutralize its native controls.

[`src/editor-preload.ts`](../src/editor-preload.ts) is application code in the isolated preload world. It manages selection, editing commands, find and replace, and patch collection. Page-authored JavaScript does not run.

## Source mapping and editing

[`src/main/document-model.ts`](../src/main/document-model.ts) decodes the original bytes as strict UTF-8 and parses them with source-location data. It creates editable islands only where a visible text container maps to a stable, non-overlapping source range. The instrumented HTML sent to the document view is an in-memory rendering; the instrumentation markers are not written to the source file.

Supported islands include common prose, headings, list items, table cells, blockquotes, and safe visible text containers. Styles, scripts, images, form controls, layout structure, table structure, IDs, classes, and general attributes remain locked. A link destination is the one editable attribute and must pass URL validation.

If the parser cannot produce reliable mappings, the input is not valid UTF-8, or editable ranges would be ambiguous, the document opens read-only in Preview. The application does not fall back to reserializing the page.

Before a submitted island becomes a pending change, the document model:

1. confirms the island belongs to the active document session;
2. parses the submitted outer HTML;
3. preserves only the allowed editing structure and validated links;
4. rejects unexpected attributes, elements, or changes outside the island contract; and
5. builds a replacement for the island's original byte range.

Patches are applied from the end of the source toward the beginning. Unchanged ranges are copied from the original source without reformatting.

## Workspace and path boundary

[`src/main/workspace.ts`](../src/main/workspace.ts) supports two workspace kinds:

- A direct-file workspace contains exactly the selected `.html` or `.htm` file and uses its canonical parent directory as the root.
- A folder workspace recursively discovers `.html` and `.htm` files beneath the selected canonical directory.

Discovery omits `.html-writer-backups`, does not follow symbolic links, and returns warnings for entries it cannot inspect safely. Document IDs and recent-workspace handles are generated by the main process. The renderer receives display paths where the interface needs them, but it cannot turn a display path into filesystem authority.

The application retains up to five recent workspaces in `preferences.json` under Electron's per-user application-data directory. Custom templates are stored under the same application-data root. These local records are described in [`PRIVACY.md`](../PRIVACY.md).

## Save and conflict boundary

[`src/main/document-session.ts`](../src/main/document-session.ts) binds one active document to a SHA-256, modification time, and byte-size revision. It makes multiple before-and-after revision checks when opening a file so a file that changes during the read cannot become the editing baseline.

The save sequence in [`src/main/file-system.ts`](../src/main/file-system.ts) is:

1. resolve the canonical existing file and prove it remains inside the active workspace;
2. compare the current revision with the session revision;
3. stage the new bytes in an exclusive sibling temporary file and sync it;
4. copy the current file into a symlink-safe backup directory;
5. recheck the source revision immediately before publication;
6. atomically rename the staged file over the source and best-effort sync its directory; and
7. retain the ten newest backups for that document.

The backup path is `<workspace>/.html-writer-backups/<relative-document-path>/`. If an external process changes or removes a document, the session becomes conflicted or missing. A dirty conflict is never overwritten silently. Window close, workspace changes, and application quit also pass through unsaved-change confirmation.

## Markdown conversion

Conversion is split between three components:

- [`src/main/conversion-service.ts`](../src/main/conversion-service.ts) owns source and destination handles, asset plans, immutable previews, input fingerprints, collision state, staging, and commit.
- [`src/main/conversion-runner.ts`](../src/main/conversion-runner.ts) starts and cancels a Node worker thread.
- [`src/main/conversion-engine.ts`](../src/main/conversion-engine.ts) performs HTML/Markdown AST transforms and returns output plus findings.

Analysis has no publication authority. It binds a preview to the source revision, destination state, selected template version, options, and asset hashes. Commit revalidates those bindings; any change invalidates the preview. A blocker prevents publication.

HTML-to-Markdown produces CommonMark plus GitHub Flavored Markdown without raw HTML nodes. Markdown-to-HTML treats raw HTML as visible text and sanitizes generated markup. Template packs are declarative; [`src/main/template-service.ts`](../src/main/template-service.ts) rejects executable files and markup, unsafe URLs, symlinks, escaping paths, CSS import cycles, unexpected fields, and changing inputs.

Conversions stage output before commit. For Markdown-to-HTML, planned assets are published before the HTML entry point so a visible new document does not point at an incomplete asset set. Existing output uses the same backup and revision checks as document saves.

## PDF export

PDF export first flushes and, when necessary, saves the active document. A hidden sandboxed `BrowserWindow` loads the same confined document URL in the document session, blocks navigation and popups, waits briefly for fonts, and calls Electron's `printToPDF` with backgrounds and CSS page size enabled. The PDF is staged and atomically written to the destination chosen through a native dialog.

## Packaging boundary

Electron Forge Webpack builds the main, shell, document preload, and conversion-worker entry points. [`forge.config.ts`](../forge.config.ts) packages application code in an ASAR, copies only declared runtime resources, and applies Electron fuses that:

- disable Run As Node, `NODE_OPTIONS`, and command-line inspector entry points;
- require embedded ASAR integrity validation and application loading from ASAR; and
- deny extra privileges for `file://`.

[`release-manifest.json`](../release-manifest.json) is the canonical list of product identity, version, resources, brand assets, target IDs, and artifact names. Package scripts reject a non-native platform or architecture. Packaged output is copied to `out/package/<target>/`, while finalized release files go to `out/release/<target>/`.

The current macOS configuration uses an ad-hoc signature to make a locally coherent package; it is not Developer ID signing or notarization. Windows artifacts are unsigned. See [`docs/DISTRIBUTION.md`](DISTRIBUTION.md) for the separate preview, signed-download, and store tracks.

## Verification map

The automated tests are organized around the boundaries above:

| Boundary | Focused coverage |
| --- | --- |
| Source mapping and sanitization | [`tests/document-model.test.ts`](../tests/document-model.test.ts), [`tests/document-session.test.ts`](../tests/document-session.test.ts) |
| Atomic writes, backups, and conflicts | [`tests/file-system.test.ts`](../tests/file-system.test.ts) |
| Workspace discovery and containment | [`tests/workspace.test.ts`](../tests/workspace.test.ts) |
| Application and document protocols | [`tests/app-protocol.test.ts`](../tests/app-protocol.test.ts), [`tests/protocol.test.ts`](../tests/protocol.test.ts) |
| URL and path rules | [`tests/security.test.ts`](../tests/security.test.ts) |
| Find and replace | [`tests/find-replace.test.ts`](../tests/find-replace.test.ts) |
| Conversion and template validation | [`tests/conversion-engine.test.ts`](../tests/conversion-engine.test.ts), [`tests/conversion-service.test.ts`](../tests/conversion-service.test.ts), [`tests/template-service.test.ts`](../tests/template-service.test.ts), [`tests/css-references.test.ts`](../tests/css-references.test.ts) |
| Native startup and platform UI rules | [`tests/startup-platform.test.ts`](../tests/startup-platform.test.ts), [`tests/runtime-platform.test.ts`](../tests/runtime-platform.test.ts) |
| Manifest and packaged behavior | [`tests/release-manifest.test.ts`](../tests/release-manifest.test.ts), [`tests/packaged-smoke.test.ts`](../tests/packaged-smoke.test.ts) |

`npm run check` runs the TypeScript check and unit suite. Package creation is followed by the native packaged-app smoke command; a successful build without that smoke is not treated as a supported release result.

## Invariants for contributors

Changes should preserve these rules:

- Opened documents remain untrusted and isolated from the application shell.
- The renderer never supplies an arbitrary path as authority for a main-process operation.
- No save reserializes an entire document when only mapped source ranges were edited.
- Unsafe or uncertain content becomes read-only or produces a conversion blocker; it is not guessed into a writable form.
- Existing files are revision-checked and backed up before replacement.
- A conversion preview remains non-writing and becomes invalid when any bound input changes.
- Platform support is claimed only for an exact artifact that passed tests on its native target.
