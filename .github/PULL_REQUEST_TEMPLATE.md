## What changed

Describe the user-visible outcome and why this is the smallest useful change.

## How it was verified

List the commands, operating systems, packages, and manual flows you tested.

## Safety checklist

- [ ] I used only synthetic fixtures and did not commit secrets, personal data,
      client content, private URLs, or absolute user paths.
- [ ] Untrusted renderers remain sandboxed and isolated with no Node.js access.
- [ ] New or changed IPC validates its sender and complete runtime payload and
      exposes opaque handles instead of arbitrary renderer-provided paths.
- [ ] Filesystem changes preserve root confinement, symlink protections,
      revision checks, backups, and atomic writes.
- [ ] Editing changes preserve bytes outside intentionally changed source ranges
      and keep the read-only fallback when safe mapping is unavailable.
- [ ] Conversion changes retain non-writing analysis, immutable confirmation,
      sanitization, asset staging, and all-or-nothing commit behavior.
- [ ] I added or updated tests for the successful path and rejected boundary.
- [ ] I updated public documentation for behavior, compatibility, privacy,
      security, or release-process changes.
- [ ] `npm run check`, `npm run assets:verify`, `npm run audit:production`, and
      `npm run audit:build` pass.
- [ ] If this changes packaging, I smoked the exact package on every platform I
      claim to support and recorded the result.
