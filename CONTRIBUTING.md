# Contributing to HTML Writer

Thanks for your interest in contributing! HTML Writer is a focused, security-conscious desktop app, so small, well-tested changes that preserve its safety invariants are the most welcome.

## Prerequisites

- **Node.js 22.12+** and **npm**
- **macOS** or **Windows** (Linux development also works for unit tests and typechecking)

## Local Setup

```sh
git clone https://github.com/sicxz/html-writer.git
cd html-writer
npm install
npm start
```

## Running Checks

Before opening a pull request, make sure typechecking and all unit tests pass:

```sh
npm run check
```

To run tests in watch mode while iterating:

```sh
npm run test:watch
```

To build a local packaged installer:

```sh
npm run make
```

On macOS, you can also run the full end-to-end smoke test against the built DMG:

```sh
hdiutil attach -readonly -nobrowse \
  "out/make/HTML Writer-$(node -p "require('./package.json').version")-arm64.dmg"
npm run smoke:packaged -- --app "/Volumes/HTML Writer/HTML Writer.app"
hdiutil detach "/Volumes/HTML Writer"
```

## Architectural Guidelines

- **Never relax the document sandbox:** Keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, restrictive CSP, and main-process IPC input validation intact.
- **Preserve source fidelity:** HTML Writer patches only verified source-mapped islands back into the original HTML file—never re-serialize the entire document DOM on save.
- **Keep path containment cross-platform:** File containment checks must handle both POSIX and Windows paths (see `src/shared/security.ts` and `tests/security.test.ts`).
- **Add tests for bug fixes:** Most core logic lives in pure, Electron-free modules under `src/main/` and `src/shared/` so it can be unit-tested quickly with Vitest.

## Reporting Bugs & Feature Requests

Open an issue at [github.com/sicxz/html-writer/issues](https://github.com/sicxz/html-writer/issues). For HTML parsing or editing edge cases, attaching a minimal `.html` snippet makes reproducing and fixing the bug much faster.
