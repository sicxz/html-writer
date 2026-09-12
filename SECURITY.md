# Security Policy

HTML Writer treats every opened HTML or Markdown file as untrusted input. We
welcome responsible reports that help preserve that boundary.

## Supported versions

During the preview period, the latest GitHub prerelease is the only downloadable
build receiving security fixes. Until the first preview is published, no
downloadable version is supported. The `main` branch contains unreleased work,
and older previews are unsupported once a replacement is published. There is
not yet a signed stable release.

## Report a vulnerability privately

Use [GitHub private vulnerability reporting](https://github.com/sicxz/html-writer/security/advisories/new).
Do not open a public issue, discussion, or pull request for an undisclosed
vulnerability.

Include, when relevant:

- the HTML Writer version, operating system, and install format;
- a minimal synthetic proof of concept with no private document content;
- the security impact and the boundary you expected to hold;
- exact reproduction steps; and
- any mitigations you have already tested.

GitHub keeps the advisory conversation private to the reporter and authorized
participants. Maintainers will acknowledge and triage reports as capacity
permits, coordinate a fix and disclosure date for confirmed issues, and credit
reporters who want public credit.

Private vulnerability reporting must be enabled and verified immediately when
this repository becomes public, before a preview is released or contributors
are invited. If the reporting link is unavailable, do not disclose the issue in
a public channel; the repository is temporarily unable to accept confidential
security reports until that GitHub feature is restored.

## What belongs here

Examples include page-authored code execution, renderer-to-Node privilege
escalation, unsafe IPC, access outside a selected root, escaping symlinks,
source corruption, unsafe conversion or template output, credential leakage,
and release-artifact tampering.

Ordinary bugs and feature requests belong in [GitHub Issues](https://github.com/sicxz/html-writer/issues).
Conduct reports are governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md); a
security advisory is not a conduct-reporting inbox.
