# Third-Party Notices

HTML Writer is licensed under the MIT License. It also contains or is built with
third-party software and fonts distributed under their own licenses.

## Desktop runtime

HTML Writer uses [Electron](https://www.electronjs.org/), which bundles
Chromium, Node.js, V8, and other components. Electron is MIT-licensed; the exact
license copied from the installed Electron package is in
[`third_party/licenses/electron-MIT.txt`](third_party/licenses/electron-MIT.txt).

Every packaged Electron application must retain Electron's runtime `LICENSE`
file and the generated `LICENSES.chromium.html` file. That generated HTML file,
shipped inside the macOS or Windows application, is the authoritative set of
Chromium and runtime third-party notices for that exact Electron build. Release
inspection must fail if either file is absent; the project does not duplicate
the large generated Chromium notice inventory in this repository.

## Fonts

The npm packages `@fontsource/inter-tight` and
`@fontsource/ibm-plex-mono` distribute font software under the SIL Open Font
License 1.1. Exact copies of the license files installed with the lockfile are
provided at:

- [`third_party/licenses/inter-tight-OFL-1.1.txt`](third_party/licenses/inter-tight-OFL-1.1.txt)
- [`third_party/licenses/ibm-plex-mono-OFL-1.1.txt`](third_party/licenses/ibm-plex-mono-OFL-1.1.txt)

The copyright statements at the beginning of those files identify the font
authors. Their names do not imply endorsement of HTML Writer.

## JavaScript libraries

Direct runtime libraries include `electron-squirrel-startup`, `parse5`, the
unified/rehype/remark/unist family, and `yaml`. Most are MIT-licensed; `yaml`
uses the ISC License. Exact versions and the resolved transitive graph are
recorded in [`package-lock.json`](package-lock.json). Release builds also produce an SBOM and
generated dependency notices for the exact candidate, so this readable summary
does not need to embed the entire dependency tree.

When adding or upgrading a dependency or bundled asset, verify its license,
update this summary and any copied license text, regenerate release notices, and
confirm the packaged application still contains all required notices.
