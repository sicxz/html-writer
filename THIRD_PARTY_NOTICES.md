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

HTML Writer's webpack bundles include `parse5`, the
unified/rehype/remark/unist family, `yaml`, and their transitive dependencies.
Webpack, `css-loader`, and `style-loader` also contribute code to the final
bundles even though they are development dependencies. The checked-in
[`production-dependencies.json`](third_party/licenses/production-dependencies.json)
maps every non-development lockfile entry plus those exact build contributors
and the Electron runtime to copyright-bearing license text. Every entry records
why it is in scope. Identical text is stored once and deduplicated by SHA-256.

The release gate reads every final webpack source map, resolves each emitted
`node_modules` source to its longest exact `package-lock.json` owner, attributes
webpack bootstrap/startup/runtime sources to the locked webpack package, and
rejects an owner absent from the manifest. Every non-empty JavaScript bundle
must have a complete adjacent source map; only an exactly empty Forge
placeholder may omit one. Ordinary source-map content must be byte-identical to
its real repository or installed-package file; the recognized CSS loader
virtual modules are attributed explicitly. This is evidence from a fresh,
trusted Webpack build,
not independent cryptographic proof that a compiler derived every output byte
from those sources. Packaged smoke checks that the JavaScript inside the
application archive is byte-identical to the audited build output.

The production closure contains these license families:

- `yaml` and `@ungap/structured-clone` use distinct ISC texts, both mapped in
  the production dependency manifest.
- The two installed versions of `entities` use the BSD 2-Clause License and
  share an identical copyright-bearing license file.
- The remaining JavaScript packages use copyright-bearing MIT texts. The old
  transitive package `format@0.2.2` declares MIT in its installed package
  metadata and gives its copyright in its README, but its npm tarball omits a
  license file. The generated set records that exception and reconstructs the
  complete MIT notice only after validating both pieces of evidence.

Exact versions and tarball integrity hashes are recorded in
[`package-lock.json`](package-lock.json). A clean `npm ci` restores those exact
package files, `npm run licenses:prepare` deterministically regenerates the
checked-in notice set, and `npm run licenses:verify` fails on missing, stale, or
modified output. The lockfile identifies and authenticates the inputs; the npm
tarballs contain the copyright-bearing texts, so the lockfile JSON alone is not
a substitute for `npm ci`.

The current DMG and ZIP makers are classified as format-only in
[`release-maker-provenance.json`](config/release-maker-provenance.json): they
wrap the already licensed application without adding executable payloads. Each
classification pins the maker's lockfile path, package name, version, integrity,
and expected Forge class. The Windows beta is distributed as a portable ZIP.
Forge configuration and maker results must match this contract exactly, so a
newly configured or payload-owning maker cannot silently enter a release.

Release builds also produce an SBOM and dependency inventory for the exact
candidate. Those inventories complement rather than replace the license texts
shipped in the application.

When adding or upgrading a dependency or bundled asset, verify its license,
update this summary and any copied license text, regenerate release notices, and
confirm the packaged application still contains all required notices.
