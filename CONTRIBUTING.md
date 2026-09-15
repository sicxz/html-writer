# Contributing to HTML Writer

Thanks for helping make small edits to finished HTML documents safer and less
tedious. Bug reports, design feedback, tests, documentation, and focused code
changes are all useful.

## Before you start

For a small fix, open a pull request directly. For a new workflow, data-format
change, or security-boundary change, open a feature request first so the
approach can be discussed before substantial work begins.

Never attach a private or client document to an issue. Reduce a problem to a
synthetic HTML or Markdown fixture that contains no credentials, personal
information, private URLs, or proprietary content. Report vulnerabilities by
following [SECURITY.md](SECURITY.md), not through a public issue.

By participating, you agree to follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Unless you explicitly state otherwise, a contribution intentionally submitted
for inclusion in HTML Writer is provided under the project's [MIT License](LICENSE).
Only submit work that you have the right to contribute under those terms.

## Development setup

You need Node.js 22.12 or newer and the npm version declared in `package.json`.
Clone the repository and install exactly what the lockfile specifies:

```sh
npm ci
npm start
```

Run the full local quality gate before requesting review:

```sh
npm run check
npm run assets:verify
npm run audit:production
npm run audit:build
npm run release:preflight
```

`npm run make` builds only for the current host operating system. A release
candidate must also pass the proof-bound packaged smoke described in the
[README](README.md#build-from-source) on the platform and CPU architecture it
claims to support. A macOS build is not evidence that Windows works, and
package creation alone is not evidence that the application works.

## Non-negotiable safety rules

HTML Writer opens untrusted documents. Changes must preserve all of these
boundaries:

1. **Sandbox every renderer.** Keep context isolation and Electron sandboxing
   enabled, Node integration disabled, permissions denied, and page-authored
   scripts, navigation, frames, forms, popups, workers, and active requests
   blocked.
2. **Validate every IPC boundary.** Check the sender and the complete runtime
   shape of each request. Renderers receive narrow preload methods and opaque
   handles; they do not receive arbitrary filesystem paths or direct Node.js
   access.
3. **Confine filesystem access.** Canonicalize and contain paths under the
   selected root, reject traversal and escaping symbolic links, and keep the
   backup directory out of normal discovery and direct opening.
4. **Preserve source outside intentional edits.** Map editable content to the
   original source, validate the submitted island and expected source slice,
   and patch only the ranges the user intentionally changed. Unrelated bytes
   must remain byte-identical.
5. **Fail safely.** If a document cannot be mapped with confidence, open it
   read-only. Do not silently broaden the editable surface or rewrite the
   entire document as a fallback.
6. **Analyze conversions before writing.** Markdown import and export first
   produce a non-writing preview and loss report. A commit must use an opaque,
   immutable analysis bound to source revisions, template versions,
   destination state, and asset hashes; changed inputs invalidate it.
7. **Protect every write.** Recheck revisions, report conflicts instead of
   overwriting them, create the required pre-save backup, stage sibling
   temporary files, and publish atomically. Cancellation or failure must not
   leave a visible partial conversion.

A change that weakens one of these rules needs an explicit threat-model review;
passing UI tests is not enough.

## Tests and fixtures

Add a regression test for every bug fix and test both the allowed case and the
rejected boundary for security-sensitive behavior. Useful suites include:

- `tests/security.test.ts` and `tests/protocol.test.ts` for URL, CSP, and path
  boundaries;
- `tests/document-model.test.ts` and `tests/document-session.test.ts` for
  source mapping, conflicts, backups, and save behavior;
- `tests/conversion-engine.test.ts`, `tests/conversion-service.test.ts`, and
  `tests/template-service.test.ts` for deterministic, analyze-before-commit
  conversion behavior;
- the packaged smoke for the real preload, IPC, file, and native-package path.

Keep fixtures minimal and invented. Do not commit generated packages, copied
personal documents, secrets, absolute user paths, or operating-system metadata.

## Pull requests

Keep a pull request focused. Explain the user-visible outcome, the security and
source-preservation impact, and how you verified it. Update public docs when
behavior, privacy, security, compatibility, or release claims change.

Pull requests from forks run without release or signing credentials. Do not add
workflows that expose secrets to forked code, use `pull_request_target` to run
untrusted code, or grant write permissions to ordinary validation jobs.
