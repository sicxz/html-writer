# Changelog

This file records user-visible changes to HTML Writer. The project follows [Semantic Versioning](https://semver.org/) while it is in preview; a beta version may still change behavior or file formats before the first stable release.

## Unreleased

No changes recorded yet.

## 0.2.0-beta.1

`0.2.0-beta.1` is the first cross-platform preview candidate. Its release targets are declared, but a target is not considered available until the exact artifact has passed its native packaged-app checks and has been attached to a GitHub release.

### Added

- Direct opening of one HTML file and recursive folder workspaces for `.html` and `.htm` documents.
- A rendered Edit mode with source-mapped text islands and a read-only Preview mode.
- Paragraph and heading styles, bold, italic, underline, links, bulleted and numbered lists, undo, redo, and sanitized paste.
- Find in Edit and Preview, with Replace and Replace All for editable mapped text.
- Save As and PDF export.
- Revision-aware saves, pre-save backups, atomic replacement, and external-change conflict handling.
- HTML-to-Markdown and Markdown-to-HTML conversion with an analysis preview, loss report, explicit confirmation, and cancellable background work.
- Built-in Foundry Document and Plain Document templates, validated custom template packs, and a CSS-to-template workflow.
- Native packaging definitions for macOS arm64, macOS x64, and Windows x64.
- Project policies for contributions, support, security reports, privacy, conduct, licensing, and third-party notices.

### Security

- Isolated the trusted application shell from opened HTML in a sandboxed document view with Node integration disabled.
- Added root-confined application and document protocols, restrictive content security policies, validated IPC, opaque renderer handles, navigation and permission denial, and credential stripping for permitted passive remote assets.
- Added Electron fuse settings that require packaged application code to load from an integrity-checked ASAR and disable Node and inspector entry points.

### Distribution status

- macOS preview packages are ad-hoc signed for packaging integrity only. They are not signed with an Apple Developer ID and are not notarized.
- The Windows preview is an unsigned portable ZIP; no Windows installer is included in this beta.
- Signed direct-download releases, the Mac App Store, and the Microsoft Store remain separate future distribution tracks. See [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md).
