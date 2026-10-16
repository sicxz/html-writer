# HTML Writer launch copy

These drafts are ready to post after the repository is public and the
`v0.2.0-beta.1` prerelease is published. Do not post them while either URL is
private or missing.

## Links and facts to verify before posting

- Repository: https://github.com/sicxz/html-writer
- Preview release: https://github.com/sicxz/html-writer/releases/tag/v0.2.0-beta.1
- Feedback form: https://github.com/sicxz/html-writer/issues/new?template=preview_feedback.yml
- Screenshot: `docs/images/html-writer-editor.png`
- Supported preview targets: Apple silicon macOS, Intel macOS, and 64-bit
  Windows.
- macOS packages are ad-hoc signed and not notarized. The Windows package is
  unsigned. Each release publishes SHA-256 checksums.
- HTML Writer edits only content that it can map safely to the original HTML.
  Other documents open read-only.
- The app has no account, telemetry, cloud sync, or automatic updater.

Before posting, open every link in a signed-out browser window. Confirm that
the release contains all five application downloads, the checksum file, and
the three passing native receipts. Keep the signing warning in any channel
where the longer copy appears.

## X

I built HTML Writer because I needed to change copy in finished HTML files
without digging through markup or burning AI tokens on tiny edits. It keeps the
existing design in view and edits only safely mapped text. Open-source preview
for macOS and Windows: https://github.com/sicxz/html-writer

Suggested image: `docs/images/html-writer-editor.png`

## LinkedIn

I built HTML Writer because I kept needing to change copy in finished HTML
documents. Opening the source was slow for a small edit, and using an AI tool
for every wording change wasted tokens.

HTML Writer opens the rendered page, keeps its CSS and layout in view, and
unlocks only text it can map safely back to the source. It supports formatting,
Find and Replace, backups, PDF export, and reviewed HTML/Markdown conversion.
It has no account, telemetry, cloud sync, or automatic updater.

The first open-source preview supports Apple silicon Macs, Intel Macs, and
64-bit Windows. The macOS builds are ad-hoc signed and not notarized; the
Windows build is unsigned. The release page includes plain first-launch
instructions and SHA-256 checksums.

Source and downloads:
https://github.com/sicxz/html-writer

If you try it, I would especially value feedback on files that open read-only,
editing friction, and installation on your operating system.

Suggested image: `docs/images/html-writer-editor.png`

## Hacker News

Title:

> Show HN: HTML Writer – edit text in styled HTML without touching markup

Body:

> I built HTML Writer because I needed to make small copy changes in finished
> HTML documents without digging through the source or spending AI tokens on
> each edit.
>
> It is an Electron desktop app that renders the document with its existing
> CSS, then makes only source-mapped text regions editable. Save patches those
> source ranges, creates a backup, and leaves unrelated bytes alone. If the app
> cannot establish a safe mapping, it opens the document read-only.
>
> The repository also includes Find and Replace, basic formatting, PDF export,
> and preview-first HTML/Markdown conversion. Documents run in a separate
> sandboxed view with page scripts, forms, frames, navigation, and popups
> disabled.
>
> The first preview has native packages for Apple silicon macOS, Intel macOS,
> and Windows x64. macOS is ad-hoc signed and not notarized; Windows is
> unsigned. Checksums and the exact limitations are on the release page.
>
> Source: https://github.com/sicxz/html-writer

## Reddit

Suggested communities: `r/webdev`, `r/SideProject`, or another community whose
self-promotion rules allow an open-source project post. Read the current rules
before posting and use only one relevant community at a time.

Title:

> I made a desktop app for editing copy in finished HTML without touching the markup

Body:

> I kept running into the same small job: change a heading or paragraph in a
> finished HTML file without disturbing its layout. Opening the markup was more
> work than the edit, and sending each change through an AI tool wasted tokens.
>
> HTML Writer renders the existing file and unlocks only text it can map safely
> to the original source. It supports basic formatting, Find and Replace,
> backups, PDF export, and HTML/Markdown snapshots. Files that cannot be mapped
> safely stay read-only.
>
> It is open source and runs locally with no account or telemetry. The current
> macOS builds are ad-hoc signed and not notarized, and the Windows build is
> unsigned. Please read the install warning and verify the published checksum
> before overriding an OS prompt.
>
> Code and downloads: https://github.com/sicxz/html-writer
>
> I would value concrete feedback on the editing model and on real-world static
> HTML structures. Please use a reduced or invented file rather than sharing
> private content.

## Product Hunt

Tagline:

> Edit copy in finished HTML without touching the markup

Short description:

> HTML Writer is a local desktop app for small content changes in styled HTML
> files. It renders the existing design, unlocks safely mapped text, and patches
> only the changed source ranges. The open-source preview supports macOS and
> Windows.

Maker comment:

> I built HTML Writer for the edits that felt too small for a code editor and
> too wasteful for another AI prompt. I wanted to open one HTML file, see the
> finished page, change the words, and save without rewriting its design.
>
> The hard part was preserving the source safely. HTML Writer edits only ranges
> it can map back to the original file, keeps CSS and structure locked, creates
> pre-save backups, and falls back to read-only when the mapping is uncertain.
>
> This preview supports Apple silicon Macs, Intel Macs, and 64-bit Windows.
> macOS is ad-hoc signed and not notarized; Windows is unsigned. The release
> page explains the trust warnings, checksums, and current limits.

Product link: https://github.com/sicxz/html-writer

## Indie Hackers

Title:

> I built a text-first HTML editor so tiny copy changes stop costing tokens

Body:

> I needed a simple way to change content in finished HTML documents while
> keeping the design intact. Going into the markup slowed down small edits, and
> using AI for each change wasted tokens.
>
> HTML Writer opens the rendered document and edits only text regions it can map
> safely to the original source. I added basic formatting, Find and Replace,
> backups, PDF export, and HTML/Markdown conversion. It runs locally and has no
> account or telemetry.
>
> The first open-source preview supports macOS on Apple silicon and Intel, plus
> Windows x64. macOS is ad-hoc signed and not notarized; Windows is unsigned.
> The repository documents the install warnings and checksums clearly.
>
> Repository and downloads: https://github.com/sicxz/html-writer

## Mastodon

I built HTML Writer because I needed to change copy in finished HTML files
without digging through markup or burning AI tokens on tiny edits.

It keeps the existing design in view and edits only text it can map safely back
to the source. Local, open source, no account or telemetry. macOS builds are
ad-hoc signed and not notarized; Windows is unsigned. Verify the published
checksums before installing.

https://github.com/sicxz/html-writer

Suggested image: `docs/images/html-writer-editor.png`

## Bluesky

I built HTML Writer to change copy in finished HTML without digging through
markup or burning AI tokens on tiny edits. It keeps the design in view and edits
only safely mapped text. Open-source preview for macOS and Windows:
https://github.com/sicxz/html-writer

Suggested image: `docs/images/html-writer-editor.png`
