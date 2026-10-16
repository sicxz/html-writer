# Releasing HTML Writer

HTML Writer releases are built by GitHub Actions on the operating system and CPU they claim to support. A release tag can assemble a verified **draft prerelease**, but automation never publishes it. A maintainer must review and publish the draft in GitHub's interface with “Set as latest release” disabled.

Version `0.2.0-beta.1` is the only tag accepted by the current workflow. Every stable tag is intentionally rejected before setup or packaging. Stable distribution remains blocked on hardened-runtime Developer ID signing, notarization and stapling for macOS, and trusted code signing for Windows.

## Trust boundaries

- [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on pull requests, protected `main`, and manual rehearsals. Pull requests receive no secrets and only a read-only token.
- [`.github/workflows/release.yml`](../.github/workflows/release.yml) runs for `v*` tags so unsupported and stable tags fail visibly. All build and aggregation jobs are read-only. Only the final `release-preview` job receives `contents: write`.
- Every third-party action is pinned to a reviewed, full commit SHA. Dependabot proposes npm and Actions updates; changing a pin requires reviewing the upstream release and commit first.
- Every job that installs dependencies first snapshots the complete committed Git tree, runs `npm ci --ignore-scripts`, and rejects changed tracked files or unexpected build inputs. Only the pinned Electron installer and, for macOS native builds, direct rebuilds of `fs-xattr` and `macos-alias` run afterward in a capability-stripped environment. The preparation parent loads its verifier before those children start and rechecks the immutable snapshot after each one, so a helper cannot replace its own later audit. Native jobs build on their claimed host, bind the source snapshot into the compiler/native proof, capture a digest-bound post-package application-tree sidecar after fuses and signing, and smoke every exact upload candidate against both proofs in a fresh job. Packaging success alone is not release evidence.
- The draft is assembled only after all three native jobs pass. It is re-downloaded and verified byte for byte before the workflow finishes.
- A published tag, release, or asset is never replaced. Only an unpublished draft for the same protected tag and source SHA may be repaired.

See GitHub's documentation for [Node.js CI](https://docs.github.com/en/actions/tutorials/build-and-test-code/nodejs), [hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), [release management](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository), and [artifact attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations).

## One-time repository setup

Complete and record these settings before creating any release tag:

1. While the repository is private, audit every reachable ref and hosted surface for confidential material and verify redistribution rights for every bundled visual asset. Resolve the Code of Conduct reporting channel. Save the sanitized evidence and GO/NO-GO decision locally at `.private-release-receipts/v0.2.0-beta.1/public-readiness.md`; this ignored receipt must never be committed or contain secrets.
2. After the private rehearsal passes on the exact pull-request head, merge the contributor-ready release pull request into private `main`. Wait for the complete `HTML Writer CI` push run on that exact merge commit. Do not expose the old default branch, which does not contain the public license or project policies.
3. While still private, restrict merge methods and Actions, retain a read-only default workflow token, enable immutable releases, and remove reviewed obsolete `ci-native-*` artifacts. Permit individual workflows to request only their narrow declared permissions.
4. Make the repository public. GitHub artifact attestations and the required repository controls for this project depend on public-repository support.
5. Immediately protect `main`. Require pull requests, resolved conversations, and every `HTML Writer CI` job: quality plus `darwin-arm64`, `darwin-x64`, and `win32-x64` native package jobs. Block force pushes and deletion.
6. Add a `v*` tag ruleset. Restrict tag creation to the release owner and block tag updates and deletion. Do not grant GitHub Actions permission to create or move tags.
7. Create a protected environment named `release-preview`. Add a required maintainer reviewer and restrict deployment to protected tags. For the initial single-maintainer preview, leave self-review prevention disabled so the maintainer who pushes the protected tag can approve the draft-release job. Enable self-review prevention after a second trusted release reviewer is available.
8. Enable private vulnerability reporting, dependency graph, Dependabot alerts, secret scanning, push protection, and CodeQL wherever the account supports them.
9. Restrict Actions to approved actions and reusable workflows, including the exact pinned GitHub-owned actions used here, and require full commit-SHA pins.

Keep the repository, branch-rule, tag-rule, environment, Actions-permission, and immutable-release API responses with the same ignored readiness receipt. Store only sanitized responses, or their hashes, beside it. Recheck the receipt immediately before tagging. Account-tier limitations must be written down; they are not silently treated as passing controls.

## Release metadata contract

The following values must agree before a tag is allowed:

- `package.json` version and product name
- root version fields in `package-lock.json`
- product version, target list, resources, brand hashes, and canonical names in `release-manifest.json`
- an exact `0.2.0-beta.1` heading in `CHANGELOG.md`
- tag `v0.2.0-beta.1`

The five binary names are fixed:

- `HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg`
- `HTML-Writer-0.2.0-beta.1-macOS-arm64.zip`
- `HTML-Writer-0.2.0-beta.1-macOS-x64.dmg`
- `HTML-Writer-0.2.0-beta.1-macOS-x64.zip`
- `HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip`

Each target also produces a native receipt. Its per-package `native-tree` result means that the application found in that exact artifact matched the target-bound, post-package tree sidecar before launch; it does not claim preservation of timestamps, ownership, or extended attributes. Aggregation adds `SHA256SUMS.txt`, a CycloneDX 1.6 SBOM, a generated locked-dependency inventory, and `HTML-Writer-0.2.0-beta.1-release-receipt.json`. The aggregate receipt embeds all three native receipts, source SHA and tag, workflow identifiers, canonical artifact hashes and sizes, signature classes, per-package display/native-window evidence, and smoke facts. It records an assembled candidate; workflow logs and the draft re-download are the subsequent draft-verification evidence.

The generated dependency inventory is an audit aid, not a substitute for the license and notice files packaged with the app.

## Rehearse without publishing

Before making the repository public or creating a tag:

1. Run the `HTML Writer CI` workflow manually on the reviewed branch.
2. Confirm all three native jobs ran on `macos-15`, `macos-15-intel`, and `windows-2025`—not an emulated or cross-compiled substitute.
3. Download each `ci-native-*` workflow artifact and inspect its `smoke-result.json` and native receipt.
4. Confirm the run created no tag, GitHub release, deployment, or write-scoped job.

This rehearsal does not produce attestations or a release. Those controls are rechecked after public visibility and before tagging.

## What the native smoke proves

All packages must prove package inspection, direct-file isolation, Preview, Edit, Find/Replace, formatting, save and backup, restart persistence, blocked script/popup/permission/unsafe-link attempts, PDF export, Markdown export, and Markdown import. After fuses and platform signing, the Forge parent captures a canonical application tree. The sidecar records the application-root mode, every descendant path and type, every symlink target, and every file size and SHA-256 digest. macOS permission bits are exact; Windows mode values are deliberately `null` because extraction does not preserve POSIX modes. Symlinks must resolve within the application and cannot be broken or cyclic.

The build job uploads the compact compiler/native proof, canonical source and application-tree sidecars, compiler-emitted runtime assets and source maps, and packages together under an immutable artifact name containing all three proof digests. The compact proof binds the target, committed source commit and tree, source-snapshot identity, application-tree sidecar name/size/digest, compiler assets, and canonical embedded compiler-proof carrier paths/sizes/digests. It is intentionally bounded rather than carrying the full Electron tree through an environment variable. After both makers finish, tracked source must still match the pre-install snapshot and the source application must still match the captured application tree. A fresh job verifies that source snapshot against its own checkout and verifies the canonical build-proof bytes before it inspects or launches a candidate. Every mounted-DMG or extracted-ZIP application must then match the same tree byte for byte, type for type, symlink target for symlink target, and—on macOS—permission for permission. Timestamps, ownership, and extended attributes are intentionally excluded from this portable comparison.

The fresh job also confirms the uploaded compiler output against the exact asset proof, including its source maps. The ASAR must contain the exact non-map Webpack runtime subset—including renderer HTML and JavaScript—and no source maps. Its only file outside `.webpack` is a byte-identical copy of the reviewed `package.json`, whose entry point must remain `.webpack/main/index.cjs`. Compiler-proof carriers inside the ASAR must use their content-derived canonical filenames and serialized bytes and must exactly match the carrier records in the external proof.

Every package receipt records whether both application surfaces were display-visible. A locked macOS runner may instead record `screen-locked`, but only after the main process independently proves the native window is shown, not minimized, and its document view is enabled. Windows cannot use this exception, and a hidden native window never passes.

### macOS arm64 and x64

The job separately opens the application mounted from the exact DMG and a freshly extracted application from the exact ZIP. Both application trees must match the same post-package sidecar. The mounted DMG root may contain only `HTML Writer.app`, the expected `/Applications` link, `.DS_Store`, `.VolumeIcon.icns`, and `.background/dmg-background.tiff`, with the reviewed entry types. The job also checks version, architecture, packaged project resources and licenses, the distinct Electron `LICENSE` and Chromium `LICENSES.chromium.html` runtime notices, Electron fuses, ad-hoc signature classification, exact-package launch, and the complete behavior suite. A result from a loose Forge package directory does not count.

The preview is ad-hoc signed, not Developer ID signed or notarized. Release notes and installation docs must say so plainly. Never advise users to disable Gatekeeper globally.

### Windows x64

The job extracts the exact portable ZIP into an isolated runner directory, locates and launches the packaged x64 executable, checks version, architecture, packaged project resources and licenses, the distinct Electron and Chromium runtime notices, Electron fuses, unsigned signature classification, and the complete behavior suite. A result from a loose Forge package directory does not count.

The preview is unsigned. SmartScreen may warn. Never advise users to disable SmartScreen globally.

## Cut the prerelease

1. Confirm the reviewed release pull request was merged into private `main` during one-time setup and that the complete `HTML Writer CI` push run succeeded on that exact commit.
2. From a clean checkout of that commit, run:

   ```sh
   npm ci --ignore-scripts
   node scripts/prepare-release-dependencies.mjs --profile test
   npm run audit:production
   npm run audit:build
   npm run assets:verify
   npm run check
   npm run release:preflight
   ```

3. Compare the live repository settings with the ignored readiness receipt. Update its comparison timestamp and sanitized evidence hashes. Stop if `main`, `v*`, `release-preview`, workflow-token, or immutable-release protections have weakened.
4. Create the protected annotated tag at the reviewed merge commit and push only that explicit tag:

   ```sh
   git tag -a v0.2.0-beta.1 REVIEWED_MAIN_COMMIT -m "HTML Writer 0.2.0-beta.1"
   git push origin refs/tags/v0.2.0-beta.1
   ```

   The release gate rejects lightweight tags. The tag ref must be an annotated
   tag object that matches the push event exactly. Its independently peeled
   commit must match protected `main`. Treat the candidate gate as a short
   release freeze: do not advance `main` until it passes. The gate reads
   protected `main` immediately before and after the successful-CI lookup and
   rejects the candidate if either read differs from the peeled tag commit.

5. Watch `HTML Writer prerelease`. The candidate gate requires the tag commit to equal the current `main` head and to have an earlier successful `main` CI run.
6. Review and approve the `release-preview` environment deployment only after the native receipts, aggregate job, and attestation job pass.
7. Confirm the final job says the re-downloaded draft is valid. Automation intentionally stops there.

Do not create a tag until the current `main` commit is the reviewed release commit. Do not move or recreate a failed tag.

## Review the draft

Download the complete draft into a new empty directory. There must be exactly the five binaries, three native receipts, aggregate receipt, CycloneDX SBOM, dependency inventory, and checksum file named by the release manifest and helpers.

On macOS or Linux, verify every checksum:

```sh
shasum -a 256 -c SHA256SUMS.txt
```

On Windows PowerShell, verify the five binaries against the values in `SHA256SUMS.txt`:

```powershell
Get-Content .\SHA256SUMS.txt | ForEach-Object {
  if ($_ -notmatch '^([0-9a-f]{64})  (.+)$') { throw "Invalid checksum line: $_" }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Matches[2]).Hash.ToLowerInvariant()
  if ($actual -ne $Matches[1]) { throw "Checksum mismatch: $($Matches[2])" }
}
```

Verify GitHub provenance for representative assets, then repeat for the full set:

```sh
gh attestation verify HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg --repo sicxz/html-writer
gh attestation verify HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip --repo sicxz/html-writer
```

Open every native receipt and confirm:

- the source SHA equals the protected tag and `main` merge commit;
- the target and architecture are correct;
- there is one entry for each target artifact;
- hashes and sizes match the downloaded files;
- macOS says `ad-hoc` and Windows says `unsigned`;
- every package lists `native-tree`, meaning its exact extracted or mounted application matched the bound post-package tree;
- every package records `nativeWindowVisible: true`, with display visibility either `visible` or, only for a locked macOS runner, `screen-locked`;
- every exact package says `passed` for smoke and lists the full behavior proof, including the distinct packaged Electron and Chromium runtime notices.

Before publishing, test the downloaded draft artifacts on clean native systems or VMs for macOS arm64, macOS x64, and Windows x64. Exercise every offered package format: both the DMG and ZIP on each Mac architecture, and the fully extracted portable ZIP on Windows. Follow the documented first-launch path without disabling platform protections globally, then open a representative static HTML file, enter Edit, use Find/Replace, change and format text, save, confirm the backup, complete both Markdown conversion directions, and export PDF. Make a final unsaved edit, attempt to close, and verify that Cancel preserves the open document before deliberately discarding the change. Record the operating-system version, architecture, artifact hash, and result in the ignored readiness receipt. If any package is untested, leave the draft unpublished until it passes. If clean-system testing exposes a candidate defect, abandon the draft and fix it on a new commit, prerelease version, and tag; never move or reuse the existing tag.

Review the release title and warnings. Confirm `prerelease=true`, `draft=true`, and that the release is not marked latest. Then publish manually as a prerelease with “Set as latest release” disabled.

## After manual publication

Perform an anonymous audit in a logged-out browser:

1. Open the public repository, tag, release, policies, and preview-feedback issue form.
2. Download every asset from the public release and verify its exact name, size, checksum, and attestation.
3. Confirm the tag still resolves to the reviewed `main` commit, `prerelease=true`, and latest is false.
4. Confirm immutable release enforcement is active and the published release cannot be edited or deleted.
5. Repeat the clean-system first-launch and core functional flow using the public downloads, without globally disabling Gatekeeper or SmartScreen.

Create the separate owner-maintained publication audit receipt at `docs/releases/v0.2.0-beta.1-publication-audit.md`. Record the tag, commit, release and workflow run IDs, environment approval reviewer and UTC time from the workflow review history, publication actor and UTC time, settings comparison, anonymous audit URLs, asset hashes, attestation results, first-launch results, and any account-tier limitations. This receipt is intentionally separate because those facts do not exist while the candidate bundle is built.

Only after that audit passes should launch copy be posted.

## Failure and repair policy

- **Unsupported or stable tag:** leave it unmodified, investigate how it bypassed the protected namespace, and do not publish anything. The workflow will stop before native packaging.
- **Native build or smoke failure:** no aggregate or draft job can run. Fix on a new commit and release version; never move the existing tag.
- **Aggregation, checksum, or receipt failure:** no write-scoped job can run. Fix on a new commit and release version.
- **Attestation failure:** no draft job can run. Verify public-repository and `id-token`/attestation settings before retrying the exact SHA.
- **Unpublished draft interrupted:** rerun only for the identical protected tag and SHA. The workflow accepts only expected existing asset names and replaces canonical same-name assets. An unexpected asset blocks repair and requires manual inspection.
- **Published release problem:** do not overwrite assets, retag, or reuse the version. Document the issue and ship a new prerelease version.

Signing credentials, Apple notarization credentials, store credentials, and publish tokens must never be added to pull-request workflows, committed files, artifacts, receipts, or logs.
