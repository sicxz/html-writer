# Distribution guide

Release status for `0.2.0-beta.1`: this is an unsigned/ad-hoc-signed preview candidate. The repository defines macOS arm64, macOS x64, and Windows x64 artifacts, but none should be described as supported until the exact package passes its native CI and packaged-app smoke and is attached to a GitHub release.

This guide separates four distribution tracks because each has different identity, signing, packaging, and review requirements.

## Distribution matrix

| Track | Intended artifact | Identity and trust | Additional work before release | Current status |
| --- | --- | --- | --- | --- |
| GitHub preview — macOS | arm64 and x64 DMG; ZIP alternative | Ad-hoc app signature; not Developer ID signed or notarized | Native build and smoke for each architecture, checksum publication, clean-machine first-launch check, and release attachment verification | Candidate |
| GitHub preview — Windows | x64 portable ZIP | Unsigned; SmartScreen warning is expected and enterprise policy may block launch | Native build and smoke, checksum publication, clean-machine extraction and launch checks, and release attachment verification | Candidate |
| Signed stable — macOS | arm64 and x64 DMG; ZIP if retained | Developer ID Application signature, hardened runtime, secure timestamp, Apple notarization, and stapled ticket | Signing identity and protected credentials, signing/notarization configuration, signature and Gatekeeper verification, and native regression pass | Not configured |
| Signed stable — Windows | Signed x64 installer and application executables | Consistent trusted publisher signature and timestamp; SmartScreen reputation still develops over time | Signing provider and protected credentials, sign every shipped PE file and installer, verify signatures, and run clean-machine install/uninstall tests | Not configured |
| Mac App Store | A separate Electron MAS build submitted through App Store Connect | Apple Development for device testing; Apple Distribution for submission; App Sandbox and reviewed entitlements | Apple Developer Program, identifiers and profiles, MAS packaging, persistent file-access redesign, App Store metadata/privacy/screenshots, upload, and App Review | Deferred; requires a separate validation track |
| Microsoft Store | Prefer an MSIX Store package, or submit a compliant hosted MSI/EXE | Store signs MSIX; hosted MSI/EXE must be publisher-signed | Partner Center account and name reservation, chosen package route, listing text and artwork, privacy fields, certification, and installation/update testing | Deferred; package route not selected |

The canonical target and filename list lives in [`release-manifest.json`](../release-manifest.json). It currently declares:

- `HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg`
- `HTML-Writer-0.2.0-beta.1-macOS-arm64.zip`
- `HTML-Writer-0.2.0-beta.1-macOS-x64.dmg`
- `HTML-Writer-0.2.0-beta.1-macOS-x64.zip`
- `HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip`

Linux, Windows Arm, universal macOS, 32-bit, MSI, and MSIX are not current release targets.

The beta intentionally omits the previously evaluated Squirrel installer. Its bundled legacy payload did not provide a complete, independently verifiable redistribution record for every embedded component. Do not restore that artifact from an old configuration or build cache; any future installer must enter through the same fail-closed dependency, license, native-build, and smoke-review process as the application itself.

## Direct GitHub preview

The preview track lets people evaluate the app before project-owned signing identities exist. It is suitable for explicit beta testers who can verify a checksum and understand an operating-system warning. It is not the stable distribution standard.

A preview release is publishable only when all of these are true for every attached target:

1. The tag and package version are exactly `0.2.0-beta.1`.
2. A pre-install Git-tree snapshot, `npm ci --ignore-scripts`, the allowlisted runtime preparation, `npm run check`, `npm run assets:verify`, both audit commands, and `npm run release:preflight` pass from the tagged source without changing a tracked file or introducing an unexpected build input.
3. The package is produced on its matching operating system and CPU architecture.
4. Before installation, the workflow captures a canonical source snapshot from the committed Git objects. Dependency lifecycle hooks stay disabled; only the reviewed Electron installer and required macOS maker-addon rebuilds run explicitly without workflow file-command or service capabilities. Their parent process loads the source verifier first and rechecks the snapshot after every child, including the absence of untracked files that could shadow committed modules. After Forge applies fuses and signing, the native workflow captures one canonical application-tree sidecar for the target. It records the application-root mode, every descendant path and type, symlink targets, file sizes and SHA-256 digests, and macOS permission bits; Windows mode values are normalized because ZIP extraction does not preserve POSIX permissions. A compact build proof binds the target, source commit/tree/snapshot, the application sidecar's exact name/size/digest, the compiler-emitted assets, and every embedded compiler-proof carrier by canonical path/size/digest. The package candidates, both sidecars, build proof, runtime assets, and source maps then cross an immutable artifact boundary whose name carries all three proof digests. A fresh same-platform job verifies the source snapshot against its checkout, verifies the canonical serialized build proofs, and requires the application extracted from every ZIP or mounted DMG to match the same post-package tree exactly. It also restricts the mounted DMG root to the application and the maker's reviewed `Applications` link and volume presentation metadata. Timestamps, ownership, and extended attributes are not part of the portable tree comparison. Inside the application, the packaged ASAR's Webpack inventory—including renderer HTML and JavaScript—must match the compiler proof byte for byte; outside that inventory, only the byte-identical reviewed `package.json` is permitted. For local rehearsal, use the proof-and-smoke `npm run make` command documented in the README.
5. Artifact filenames and contents match the release manifest.
6. SHA-256 checksums are generated from the final, immutable files and published with them.
7. A clean machine or VM completes the documented first-launch, open, edit, save, backup, find, conversion, PDF, and close flows appropriate to that platform.
8. The GitHub release notes label the build as a preview and state its signing status and known limitations.

The release page must never imply that an artifact exists merely because it appears in the manifest. A failed or missing native job means that target is absent from the release.

The safe first-launch instructions for unsigned preview users are in the [README](../README.md#first-launch-on-macos) and [Windows section](../README.md#first-launch-on-windows). Microsoft explains why unsigned files receive new-file warnings in its [SmartScreen reputation guidance](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation). Electron likewise recommends signing applications intended for distribution in its [code-signing guide](https://www.electronjs.org/docs/latest/tutorial/code-signing).

## Signed direct downloads

### macOS

The current Forge configuration is deliberately not a production signing configuration: it uses the ad-hoc identity `-`, disables the hardened runtime, and omits a trusted timestamp and notarization credentials.

A stable direct-download build needs:

1. Active Apple Developer Program membership and the project-owned bundle ID `io.github.sicxz.htmlwriter`.
2. A Developer ID Application certificate controlled by the project publisher.
3. Hardened runtime and a minimal entitlement set tested against editing, PDF rendering, remote passive assets, and conversion workers.
4. A secure signing timestamp.
5. Submission to Apple's notary service and a stapled, validated ticket on the distributed package.
6. `codesign`, Gatekeeper assessment, notarization-log, and clean-machine launch checks for both arm64 and x64 output.

Apple and Electron describe direct distribution as a signing-and-notarization path; see [Electron's macOS signing overview](https://www.electronjs.org/docs/latest/tutorial/code-signing#signing--notarizing-macos-builds) and Apple's [notarization documentation](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution).

Signing and notarization credentials belong in a protected release environment. Pull requests from forks and routine test jobs must build without them. Release jobs should fail closed when an expected identity, timestamp, notarization result, or signature verification is missing.

### Windows

The current Windows maker produces one portable ZIP and supplies no Windows signing configuration. A stable direct build should choose an installer format, use one consistent identity-validated publisher through Microsoft Artifact Signing or another CA-trusted code-signing provider, timestamp signatures, and sign the installer plus every shipped PE file that requires a publisher signature. The portable ZIP can remain as an alternative after its application executables are signed.

Verification must inspect the final files after packaging; modifying a signed file can invalidate its signature. `Get-AuthenticodeSignature` or `signtool verify /pa /all /v` can provide machine-readable evidence in CI, followed by clean Windows install, uninstall, and portable-launch tests.

A valid signature identifies the publisher but does not guarantee that a new binary will avoid SmartScreen immediately. Microsoft's current guidance says reputation considers both publisher and file hash, and even signed new files may warn while reputation develops. Store-installed apps are re-signed by Microsoft and avoid the SmartScreen download warning. See [SmartScreen reputation for Windows app developers](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation).

## Mac App Store

Publishing in the Mac App Store is possible, but it is not a matter of uploading the current DMG. It requires a separately built and tested MAS application.

### Account and submission prerequisites

- Join the [Apple Developer Program](https://developer.apple.com/help/account/basics/about-your-developer-account) and accept the current agreements.
- Register the bundle identifier and create development and distribution provisioning profiles.
- Create an App Store Connect app record before upload; Apple lists the required platform, name, language, bundle ID, SKU, and access fields in [Add a new app](https://developer.apple.com/help/app-store-connect/create-an-app-record/add-a-new-app).
- Prepare the product page, privacy answers, screenshots, age rating, support URL, release notes, export-compliance answers, and any regional business disclosures that apply.
- Upload an eligible build to App Store Connect and submit it to App Review. Apple documents current upload paths in [Upload builds](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds) and review policy in the [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/).

### Engineering work required

Electron's [Mac App Store submission guide](https://www.electronjs.org/docs/latest/tutorial/mac-app-store-submission-guide) requires the Electron MAS build, App Sandbox, separate parent and child entitlements, a provisioning profile for development testing, and an Apple Distribution signature for submission.

HTML Writer's central job is opening and later rewriting user-selected files. The current direct build stores canonical recent-workspace paths in local preferences and can reopen them later. Under App Sandbox, persistent access must be redesigned around user selection and security-scoped bookmarks, including stale-bookmark recovery and balanced access calls. Apple's [App Sandbox file-access guide](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox) is the controlling reference.

Before an MAS submission, add a separate test matrix for:

- opening one file and a folder through sandbox-aware dialogs;
- persisting, restoring, refreshing, and revoking security-scoped bookmarks;
- backup creation inside an authorized workspace;
- Save As, PDF export, Markdown assets, and custom-template installation under sandbox rules;
- passive network access with only the needed client entitlement;
- child-process and worker behavior in the MAS build; and
- development-profile launch plus a distribution-signed upload validation.

Store work should not weaken the direct build's path-containment rules. Security-scoped access grants operating-system permission; HTML Writer must still enforce its own selected-workspace boundary.

## Microsoft Store

Microsoft supports two relevant paths:

Both require an active Partner Center developer account and a reserved product name. A submission also needs its package, pricing and availability, properties, age-rating answers, at least one supported-language listing and screenshot, applicable Store logos and privacy URL, and certification. Microsoft's current [MSIX submission checklist](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/create-app-submission) identifies those account, metadata, artwork, privacy, and review gates; the exact checklist must be reconfirmed for the package route selected at submission time.

### MSIX submission

MSIX is Microsoft's recommended starting point for Store distribution. The Store supplies signing and CDN hosting, and the package gains Store-managed installation and updates. Adopting it would require adding an MSIX packaging target, reserving and applying the Store identity, mapping the current application ID and executable behavior, and validating install, update, uninstall, local-file access, PDF export, and protocol/network restrictions on Windows.

The current portable ZIP is not an MSIX package and cannot be relabeled as one. Choosing MSIX is therefore a packaging project, not a release-note change.

### Hosted EXE submission

The Store also accepts traditional EXE or MSI installers. For this route, Microsoft's [MSI/EXE package requirements](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msi/app-package-requirements) require a versioned HTTPS direct-download URL, a standalone installer, silent installation, and a trusted code-signing chain for the installer and its PE files. The publisher continues to host each immutable installer version.

Before choosing this route, add a real installer and test it against every current silent-install, offline, uninstall, update, and Store certification requirement. The portable ZIP is not a hosted-installer submission.

Microsoft compares these routes in [Choose a distribution path for your Windows app](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/choose-distribution-path). The project should record the chosen route before adding Store-specific identity or update behavior.

## Credential and CI policy

- Preview validation must not require signing secrets.
- Signing occurs only for an approved tag in a protected release environment.
- Forked pull requests never receive Apple, Microsoft, certificate, timestamp, or Store credentials.
- Release credentials should be short-lived or hardware/cloud-backed where the platform permits, scoped to this application, and rotated through the publisher's account process.
- Logs and uploaded diagnostic bundles must not contain certificates, private keys, API keys, passwords, tokens, or security-scoped bookmark data.
- A signing step that cannot prove the final signature and timestamp fails the release; it must not silently produce an unsigned “stable” artifact.
- Checksums are calculated only after all signing, notarization, stapling, and finalization steps have finished.

## Promotion criteria

Promote a target from preview candidate to published preview only when its native package, smoke result, checksum, and first-launch evidence are complete.

Promote from preview to signed stable only when:

- the signing identity is project-controlled and documented;
- the final artifact passes platform signature and trust assessment;
- native install, upgrade, and uninstall tests pass when the format provides them; portable launch, editing, backup, conversion, PDF, and unsaved-close tests pass;
- release assets and checksums match the tagged source and manifest; and
- the README and release notes no longer require unsigned-preview instructions for that target.

Treat each Store as its own release. Direct-download success does not substitute for MAS sandbox validation or Microsoft Store certification.

After the preview has real users, review the dedicated preview-feedback issues before choosing the next distribution investment. Record which platforms people actually use, which installation warnings prevent launch, which editing limits recur, and whether requests cluster around signing, Windows Arm, Linux, or a Store. That evidence should set the order of signed-stable and Store work; the existence of a documented path alone is not a reason to start it.
