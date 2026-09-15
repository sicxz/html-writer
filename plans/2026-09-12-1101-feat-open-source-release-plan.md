---
title: Open Source Cross-Platform Release - Plan
type: feat
date: 2026-09-12
artifact_contract: ce-unified-plan/v1
artifact_readiness: superseded
product_contract_source: ce-plan-bootstrap
execution: code
deepened: 2026-09-12
superseded: 2026-09-13
---

# Open Source Cross-Platform Release - Plan

> **Historical plan:** The implemented release contract supersedes the Windows
> installer portions below. HTML Writer now publishes a native-tested Windows
> x64 portable ZIP only; Squirrel was removed after its embedded dependency
> notices could not be established well enough for redistribution. Treat
> [`docs/DISTRIBUTION.md`](../docs/DISTRIBUTION.md) and
> [`docs/RELEASING.md`](../docs/RELEASING.md) as the current distribution and
> release contracts. Restoring any installer requires a new license-provenance,
> security, install, update, and uninstall review.

## Goal Capsule

- **Objective:** People can inspect, build, contribute to, and download a verified HTML Writer preview for Apple Silicon macOS, Intel macOS, and Windows x64 from a trustworthy public repository.
- **Means:** Upgrade the desktop toolchain, make packaging and runtime behavior platform-aware, validate digest-bound native artifacts in GitHub Actions, and publish a guarded prerelease after the repository passes its public-readiness checks. (KTD1-KTD11)
- **Authority:** The Product Contract governs user-visible claims and release safety; the Planning Contract governs implementation choices; the existing source-preservation and security tests remain binding.
- **Execution profile:** Deep, smoke-first release work on `codex/open-source-release`, landed through a reviewed pull request before repository visibility or release state changes.
- **Stop conditions:** Do not publish an artifact for a platform whose native build or packaged behavioral smoke failed. Do not publish a stable release without verified platform signatures. Do not claim a store listing before that store approves it.
- **Finisher:** The active goal owns implementation, verification, GitHub publication, prerelease monitoring, and the final handoff of launch drafts.

---

## Product Contract

### Summary

HTML Writer will become a public MIT-licensed desktop project with contributor-ready documentation, native macOS and Windows builds, guarded release automation, and honest distribution guidance. The first public binaries will be an explicitly ad-hoc-signed macOS and unsigned Windows prerelease; trusted direct downloads and app-store listings remain gated by owner credentials and separate acceptance work.

### Problem Frame

HTML Writer exists because small copy changes in finished HTML documents should not require digging through markup or spending AI tokens on edits a focused desktop tool can make safely. The application already preserves source outside mapped content, blocks page-authored active behavior, keeps backups, exports PDF, and converts Markdown, but the repository is private and its packaging path only proves Apple Silicon development builds.

A public project needs more than source visibility. Contributors need reproducible setup and safety rules, users need truthful platform and privacy claims, and release artifacts need native build evidence, license material, collision protection, checksums, and a clear signing status.

### Key Decisions

- **Ship macOS and Windows from one repository.** (session-settled: user-directed — chosen over a macOS-only project: the requested open-source release must support both platforms.) Governs R5-R9.
- **Draft launch material without posting it.** (session-settled: user-directed — chosen over publishing social posts directly: the user asked for share drafts.) Governs R17.

### Requirements

**Open-source project**

- R1. Publish the source under the MIT License with package metadata that identifies the author, repository, support links, license, package manager, and stable application identifier.
- R2. Provide contribution, conduct, support, security, privacy, architecture, and release documentation that a new contributor can follow without private context.
- R3. Preserve the editor's security invariants in contributor guidance: sandboxed renderers, validated IPC, opaque file handles, confined paths, source-range preservation, safe read-only fallback, analyze-before-commit conversions, backups, and atomic publication.
- R4. Include the project license and required third-party notices in both the repository and packaged applications.

**Cross-platform application and packaging**

- R5. Support Apple Silicon macOS, Intel macOS, and Windows x64 through host-native builds; do not claim Windows ARM64, Linux, file associations, or automatic updates.
- R6. Use native window chrome, menus, keyboard labels, and installer lifecycle behavior on each supported platform without weakening the shared editing or security model.
- R7. Produce versioned, platform-and-architecture-qualified DMG, ZIP, and Windows installer artifacts from one Forge configuration without macOS-only build steps on Windows.
- R8. Smoke the packaged application on every claimed platform through direct-file open, sibling isolation, Edit and Preview, Find/Replace, formatting, save, backup, PDF, Markdown resources, and inert page-script behavior.
- R9. Reject release archives containing AppleDouble entries, `.DS_Store`, missing application resources, inconsistent versions, or unexpected platform output.

**Security and release automation**

- R10. Upgrade Electron, Electron Forge, Vitest, and affected transitive build dependencies until production and build audit gates contain no unresolved high or critical advisory that can affect release creation.
- R11. Run unprivileged pull-request CI with `npm ci`, typechecking, tests, asset checks, and native packaging evidence on macOS and Windows without exposing signing or release credentials.
- R12. Require the release tag, `package.json`, lockfile, application metadata, changelog, and artifact filenames to describe the same version.
- R13. Assemble a private draft GitHub release only after every required native job succeeds, bind uniquely named binaries to native release receipts, SHA-256 checksums, an SBOM, and build-provenance attestations, re-download and verify the draft, then publish the complete set in one guarded step.
- R14. Publish ad-hoc-signed macOS or unsigned Windows binaries only as a clearly labeled prerelease that is not marked latest and explains Gatekeeper and SmartScreen warnings without advising users to disable platform protections globally.
- R15. Make stable releases fail closed unless macOS Developer ID signing, hardened runtime, notarization, stapling, Windows Authenticode signing, and their verification steps all succeed.

**Publication and launch**

- R16. Make the audited repository public only after recording a settings and confidentiality receipt; immediately enable and verify public-only vulnerability reporting and every account-supported repository protection before tagging, releasing, inviting contributors, or announcing.
- R17. Publish a first cross-platform prerelease only after its live artifacts pass native CI, provide a dedicated public preview-feedback path, then provide ready-to-use drafts for X, LinkedIn, Hacker News, Reddit, Product Hunt, Indie Hackers, Mastodon, and Bluesky.
- R18. Lead public copy with the real use case: editing the words in finished HTML files without digging through markup or spending AI tokens on tiny changes, while avoiding claims that every HTML document is editable.

**Store paths**

- R19. Document direct download, Microsoft Store, and Mac App Store as separate channels in a concise prerequisite matrix that names current technical, account, artwork, metadata, privacy, and review gates without designing either deferred store submission in this milestone.
- R20. Treat the Mac App Store as a follow-up engineering track because it requires Electron's MAS build, App Sandbox entitlements, and persisted security-scoped bookmarks for reopening external files.
- R21. Identify owner-only prerequisites without embedding them in source: Apple Developer enrollment and certificates, notarization credentials, Microsoft Partner Center or signing identity, protected environment approvals, store-name reservations, and listing assets.

### Success Criteria

- The original 308-test baseline remains green after the dependency and platform changes, with new coverage for every cross-platform branch and release gate.
- Native CI launches and exercises the exact macOS arm64, macOS x64, and Windows x64 packages that become release downloads.
- A fresh contributor can clone the public repository, run the documented quality checks, start the app, and build the package supported by their host OS.
- The public release page, README, and launch drafts agree on supported platforms, version, signing state, limitations, and store availability.
- The README and release point preview users to a dedicated feedback issue form, and the distribution roadmap requires a post-preview review of observed use, repeated friction, and platform requests before signed-stable or store work is prioritized.

### Acceptance Examples

- AE1. **Windows contributor build**
  - **Covers:** R2, R5-R8, R10-R11.
  - **Given:** A clean Windows x64 checkout with the documented Node version.
  - **When:** The contributor installs from the lockfile, runs checks, and builds the app.
  - **Then:** The test suite passes, a Squirrel installer and portable ZIP are produced, the installed app launches with Windows controls, and the editing smoke completes.
- AE2. **Fork pull request**
  - **Covers:** R11, R15-R16.
  - **Given:** An untrusted fork changes application code.
  - **When:** Its pull request workflow runs.
  - **Then:** Quality and native build checks run with read-only permissions, no signing secret is available, and no release can be created.
- AE3. **Partial platform failure**
  - **Covers:** R8-R9, R12-R14.
  - **Given:** A prerelease tag matches the package version but the Intel macOS smoke fails.
  - **When:** Other matrix jobs finish successfully.
  - **Then:** No public GitHub release is created, any workflow-owned draft remains unpublished, and no partial artifact set is manually substituted.
- AE4. **Credential-free prerelease**
  - **Covers:** R13-R14, R17-R18.
  - **Given:** All three native targets pass and no signing credentials are configured.
  - **When:** A prerelease version tag is pushed.
  - **Then:** GitHub assembles and independently verifies a draft, then publishes a non-latest prerelease with checksums, SBOM, attestations, and visible ad-hoc/unsigned-build warnings.
- AE5. **Stable release without credentials**
  - **Covers:** R15, R21.
  - **Given:** A stable version tag is pushed without complete Apple or Windows signing credentials.
  - **When:** Release preflight runs.
  - **Then:** The workflow fails before packaging and creates no release.
- AE6. **Mac App Store feasibility**
  - **Covers:** R19-R21.
  - **Given:** A maintainer wants to submit the current direct-download app to the Mac App Store.
  - **When:** They follow the distribution guide.
  - **Then:** The guide sends them through a separate MAS sandbox and bookmark-persistence milestone rather than implying that the DMG can be uploaded unchanged.

### Scope Boundaries

**Included now**

- Public repository governance and metadata.
- Electron 44-compatible macOS arm64, macOS x64, and Windows x64 direct-download packages.
- Ad-hoc-signed macOS and unsigned Windows preview release automation, artifact integrity material, launch drafts, and credential-ready stable-release gates.

#### Deferred to Follow-Up Work

- Developer ID and Authenticode credentials, trusted signed stable binaries, and notarization execution after owner enrollment.
- Microsoft Store MSIX packaging and Partner Center submission.
- Mac App Store MAS build, security-scoped bookmark persistence, App Sandbox validation, listing preparation, and App Review submission.
- Automatic updates, file associations, Windows ARM64, Linux packages, a hosted product site, telemetry, and cloud storage.

### Sources and Research

- Electron 44 requires macOS 13 or later, supports only 64-bit Windows builds, and removes renderer clipboard APIs that HTML Writer already avoids: [Electron 44 release](https://www.electronjs.org/blog/electron-44-0).
- Electron Forge documents native Squirrel.Windows creation and the platform-specific signing boundary: [Squirrel.Windows maker](https://www.electronforge.io/config/makers/squirrel.windows), [Windows signing](https://www.electronforge.io/guides/code-signing/code-signing-windows), and [macOS signing and notarization](https://www.electronforge.io/guides/code-signing/code-signing-macos).
- GitHub provides native arm64 and Intel macOS runners plus Windows x64 runners, releases, and build attestations: [hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), [release management](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository), and [artifact attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations).
- Electron and Apple require a distinct MAS build with App Sandbox access for user-selected files: [Electron MAS guide](https://www.electronjs.org/docs/latest/tutorial/mac-app-store-submission-guide/) and [Apple sandbox file access](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox).
- Microsoft accepts traditional installers but recommends Store-managed MSIX for trusted signing and updates: [Windows distribution paths](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/choose-distribution-path) and [Store submission](https://learn.microsoft.com/en-us/windows/apps/publish/faq/submit-your-app).

---

## Planning Contract

### Assumptions

- MIT is the intended permissive license, with copyright held by Travis Masingale and no contributor license agreement.
- Version `0.2.0-beta.1` is the first public cross-platform prerelease; the stable `0.2.0` tag remains unavailable until signing requirements pass.
- No Apple, Azure, Authenticode, or store credential is currently available to the implementation, so owner-only enrollment and secret entry cannot be completed in this goal.
- GitHub private vulnerability reporting is reserved for security vulnerabilities. A dedicated confidential conduct-reporting contact, its access boundary, and its retention and deletion rules must be supplied before public visibility.
- Direct GitHub distribution comes before either store because it can validate product demand and cross-platform behavior without changing the editor's file-access model.
- Social content will be drafted in the repository and handed to the user; posting to external accounts is not authorized.
- Travis Masingale is the repository visibility authorizer, beta release approver, live-receipt verifier, and security incident owner until another maintainer is named; the beta therefore uses explicit maintainer self-approval rather than implying independent approval.

### Key Technical Decisions

- KTD1. **Adopt the current supported desktop toolchain.** Upgrade to Electron 44.3.0, Electron Forge 7.11.2, and Vitest 5.0.0, then use targeted compatible dependency updates instead of the destructive ambiguity of `npm audit fix --force`. Revisit the exact pins when a newer supported release removes an accepted advisory or when compatibility evidence rejects these versions; do not float versions at build time.
- KTD2. **Use host-native packaging.** Build on verified GitHub-hosted arm64 macOS, Intel macOS, and Windows x64 runners; pass the target explicitly, assert host and packaged architecture, and reject cross-compilation because installer, signing, architecture, and UI behavior must be proven on the claimed host. Revisit universal or cross-built artifacts only when their actual installation and behavior can be natively tested.
- KTD3. **Verify checked-in brand assets during ordinary builds.** Keep raster regeneration as an explicit macOS maintainer task, add a checked-in ICO from the approved icon, and make package hooks run a platform-neutral integrity check. This rejects build-time platform graphics tools in ordinary builds; revisit generated assets only if a reproducible cross-platform generator can emit byte-verifiable outputs.
- KTD4. **Add a Windows platform adapter around the existing app.** Handle Squirrel startup events before normal initialization, set the Windows App User Model ID, use native title-bar behavior and menus, and render Control versus Command labels from the trusted platform value.
- KTD5. **Extend the packaged smoke instead of creating a weaker Windows test.** Split artifact inspection, install or extract lifecycle, process handling, and the shared CDP behavior suite, then reuse the behavior assertions on both platforms. Route native file selections through a main-process adapter: production always uses Electron dialogs, while packaged smoke receives a random per-run capability that unlocks only a queued path confined to that run's temporary root before executing the same post-selection code. Separate platform behavior suites are rejected because they can drift into different support definitions.
- KTD6. **Separate preview and stable trust policies.** This milestone permits prerelease tags to create clearly labeled ad-hoc-signed macOS and unsigned Windows artifacts and rejects every stable tag before packaging. A later protected stable workflow will require complete secrets before packaging and verified platform signatures before any draft or public-release mutation.
- KTD7. **Publish through a workflow-owned draft transaction.** Each native job emits canonical artifacts plus a native release receipt binding source SHA, target triplet, embedded version, per-artifact digests, signing classes, and verification results. Aggregation verifies the complete set in a draft, re-downloads it, and publishes only after approval; an exact-SHA transient rerun may repair an unpublished draft, but a published immutable version is never overwritten or retagged.
- KTD8. **Adopt `io.github.sicxz.htmlwriter` before distribution.** The owned reverse-DNS identifier becomes the application identity for direct packages and future store records instead of retaining the generic identifier. Revisit only before a store identity is reserved or signed stable release exists, because later reversal breaks installed-app continuity.
- KTD9. **Keep app stores outside the direct-build contract.** Microsoft Store work begins with MSIX after the Windows preview is proven; Mac App Store work begins with the MAS runtime and security-scoped bookmark persistence after direct macOS distribution is proven. Store-first is rejected because it mixes sandbox and listing work into the native behavior proof; revisit when direct packages are proven and owner accounts exist.
- KTD10. **Use one validated release manifest as the metadata boundary.** Product name, application ID, version, supported target triplets, required bundled resources, and canonical artifact names live in one schema-validated source consumed by Forge, finalization, smoke, workflow, and documentation checks rather than being reimplemented in YAML and scripts.
- KTD11. **Treat the build pipeline as a supply-chain boundary.** Pin third-party Actions to reviewed commit SHAs, keep default workflow permissions read-only, isolate build, attestation, and publication permissions, protect signing environments, review lockfile integrity, and configure Dependabot for npm and Actions. A high or critical advisory exception must name its ID, dependency path, reachability evidence, compensating control, owner, upstream issue, and expiry.

### High-Level Technical Design

The release flow has one source revision and three native proof paths. Intermediate Actions artifacts may exist independently, but no public GitHub release exposes a partial platform set.

```mermaid
flowchart TB
  Source[Reviewed version commit] --> Preflight[Version, audit, asset, and license preflight]
  Preflight --> MacArm[macOS arm64 build and smoke]
  Preflight --> MacIntel[macOS x64 build and smoke]
  Preflight --> WinX64[Windows x64 build and smoke]
  MacArm --> Aggregate[Verify manifests and aggregate]
  MacIntel --> Aggregate
  WinX64 --> Aggregate
  Aggregate --> Draft[Workflow-owned draft release]
  Draft --> Verify[Re-download names, hashes, SBOM, provenance, and policy]
  Verify --> Approval[Protected publication approval]
  Approval --> Release[Immutable prerelease or protected stable release]
```

Repository visibility, artifact trust, and store approval are independent gates. Store-specific packages start from verified product behavior, not from a direct-download artifact.

```mermaid
flowchart LR
  PrivateRepo[Private repository] --> PublicRepo[Public source: audit + controls]
  VerifiedBehavior[Verified native behavior] --> Preview[Ad-hoc macOS / unsigned Windows preview]
  VerifiedBehavior --> TrustedMac[Developer ID + notarized direct build]
  VerifiedBehavior --> TrustedWin[Authenticode-signed direct build]
  VerifiedBehavior --> MAS[MAS package + sandbox + App Review]
  VerifiedBehavior --> MSStore[MSIX + Partner Center approval]
```

### System-Wide Impact

- **End users:** Gain Windows and Intel Mac downloads, but preview users see normal platform trust warnings until signed releases exist.
- **Contributors:** Gain a reproducible Node 22 workflow, native build commands, project safety rules, issue templates, and automated review gates.
- **Maintainer:** Owns developer-program enrollment, signing identities, protected-environment approvals, store records, and final posting to social accounts.
- **Release infrastructure:** GitHub Actions becomes the authority for platform support claims and GitHub Releases becomes the durable binary channel.

### Risks and Mitigations

- **Build-chain advisory remains after direct upgrades.** Block release unless a time-bounded exception records the advisory ID, dependency path, reachability evidence, compensating control, owner, upstream issue, and expiry.
- **Windows GUI smoke cannot run reliably in a hosted session.** Block the Windows download and support claim until the exact candidate completes the same behavior smoke on a clean self-hosted Windows VM or runner; package inspection alone is insufficient.
- **Squirrel lifecycle tests mutate the runner profile.** Isolate installation under the ephemeral CI user and verify uninstall cleanup before the job exits.
- **Mac archives regain AppleDouble metadata.** Build outside synced folders, archive without resource forks, and inspect the final ZIP rather than trusting the staging directory.
- **Repository publication exposes overlooked content permanently.** Audit every reachable ref plus Actions history, issues, pull requests, comments, releases, wiki/discussions, metadata, screenshots, fixtures, templates, and bundled-asset provenance before visibility changes. A later private toggle is containment, not rollback; rotate exposed credentials, halt promotion, remove affected material where possible, inspect forks, and document an incident.
- **Public-only controls are unavailable or reset at visibility change.** Record a settings receipt, change visibility, immediately enable and re-read supported protections and private vulnerability reporting, and block tags/releases/announcements on any failed reconciliation.
- **A workflow creates a partial or falsely stable release.** Bind each artifact to native trust evidence, aggregate into a draft, independently verify it, require protected approval, and publish immutably. Fix binary or integrity failures forward under `0.2.0-beta.2`; never move or reuse a published tag.

---

## Implementation Units

### U0. Prove public-readiness before implementation

- **Goal:** Stop before cross-platform investment if existing repository history, hosted state, or asset ownership makes safe public release impossible.
- **Requirements:** R1, R4, R16.
- **Dependencies:** None.
- **Files:** Read-only repository and GitHub audit evidence; a local public-readiness receipt outside tracked product source.
- **Approach:** Audit all existing reachable branches, tags, remote refs, Actions logs/artifacts/caches, issues, pull requests, comments, releases, wiki/discussions, lockfile registry URLs, author email, private URLs and absolute paths, screenshots, fixtures, templates, pasted reports, client names, fonts, icons, and other bundled assets. Record ownership or license evidence for every asset and make any secret, confidential content, or unknown provenance a hard NO-GO.
- **Execution note:** This is an early irreversible-readiness gate, not a substitute for U8's final delta audit after implementation.
- **Patterns to follow:** Existing git-history and tracked-path scans plus GitHub's repository APIs; never print secret values into the receipt or workflow logs.
- **Test scenarios:**
  - A synthetic secret, private absolute path, client identifier, or unlicensed binary asset produces a NO-GO result naming the category without echoing sensitive content.
  - A clean existing history and hosted-state inventory records a GO result with scope, revision, UTC timestamp, and reviewer.
- **Verification:** The early receipt proves the existing repository can become public before U1 starts; an unresolved finding stops implementation and external publication.

### U1. Upgrade and lock the release toolchain

- **Goal:** Move the project to supported Electron, Forge, and test versions with a clean production audit and an enforceable build-chain risk gate.
- **Requirements:** R1, R10, R12.
- **Dependencies:** U0.
- **Files:** `package.json`, `package-lock.json`, `.node-version`, `.npmrc`, `tests/` where compatibility coverage is needed.
- **Approach:** Update direct dependencies deliberately, apply only compatible transitive resolutions, add version and audit scripts, set `io.github.sicxz.htmlwriter`, and bump the package to `0.2.0-beta.1`.
- **Execution note:** Run the complete existing test suite before and after the upgrade; treat an Electron major-version regression as a release blocker.
- **Patterns to follow:** Existing exact Electron pin and `npm ci` lockfile discipline.
- **Test scenarios:**
  - Install from a clean cache using the lockfile and run all current tests without source changes.
  - Compare a matching and mismatching tag against the package version and accept only the exact match.
  - Run production and full audits and fail when a high or critical advisory crosses the configured release gate.
- **Verification:** A clean checkout installs reproducibly, the baseline tests pass, and the release preflight reports the exact toolchain and version.

### U2. Build platform-neutral assets and packages

- **Goal:** Produce native macOS and Windows distributables without deleting output or invoking another platform's tooling.
- **Requirements:** R5-R7, R9, R12.
- **Dependencies:** U1.
- **Files:** `release-manifest.json`, its schema and loader, `forge.config.ts`, `scripts/run-forge.mjs`, `scripts/generate-brand-assets.mjs`, new `scripts/verify-brand-assets.mjs`, new release-artifact finalizer and tests, `assets/icon.ico`, `.gitattributes`, `.gitignore`.
- **Approach:**
  1. Verify checked-in ICNS, ICO, PNG, and DMG artwork during normal packaging.
  2. Invoke Forge through its Node entry point with pass-through arguments, an explicit supported target, and assertions that host and output architecture agree.
  3. Keep DMG and macOS ZIP behavior on Darwin, add Squirrel and portable ZIP makers on Windows, and canonicalize copied artifact names.
  4. Strip or reject AppleDouble and Finder metadata in final archives.
- **Execution note:** This unit is packaging-heavy; prefer real artifact inspection over mocked configuration assertions.
- **Patterns to follow:** Existing temporary Forge output and atomic artifact-copy approach in `forge.config.ts`.
- **Test scenarios:**
  - A macOS arm64 build emits only arm64-qualified DMG and ZIP files.
  - A macOS x64 build emits only x64-qualified DMG and ZIP files.
  - A Windows x64 build emits an x64 Squirrel installer and portable ZIP without running `sips`, `iconutil`, `xattr`, `codesign`, or `ditto`.
  - Re-running one target cannot preserve or relabel a stale artifact from another version or platform.
  - Final ZIP inspection finds no `._*`, `__MACOSX`, or `.DS_Store` entry.
- **Verification:** Native makers complete and every resulting filename, embedded version, architecture, and icon matches the validated release manifest.

### U3. Adapt the application shell to Windows

- **Goal:** Make the shared editor feel and behave native on Windows while retaining the reviewed macOS path.
- **Requirements:** R3, R5-R6.
- **Dependencies:** U1.
- **Files:** `src/main.ts`, a startup adapter and runtime platform adapter, `src/preload.ts`, `src/shared/contracts.ts`, `src/renderer.ts`, `src/index.html`, `src/styles.css`, platform helper tests, affected filesystem/session tests.
- **Approach:** Guard macOS window options and roles, add a Windows menu and App User Model ID, process Squirrel events in an adapter before startup, expose a frozen platform identifier, collapse the traffic-light spacer, and translate visible shortcut labels through a runtime platform adapter. On Windows, File contains Open File, Open Folder, Save, Save As, Export PDF, and Exit; Edit and View preserve the existing command order and live enabled or checked states with Control accelerators; Help contains About; macOS-only Services, Hide, and Window roles are absent. Audit save-path comparison, file modes, symlink tests, template install, PDF output, and Unicode/long-path behavior under Windows semantics.
- **Patterns to follow:** Existing typed preload contract, `CmdOrCtrl` accelerators, and canonical path helpers in `src/shared/security.ts`.
- **Test scenarios:**
  - On macOS, the hidden inset title bar, traffic-light spacing, application menu, and Command labels remain unchanged.
  - On Windows, native minimize/maximize/close controls remain visible, macOS roles are absent, and Control labels match accelerators.
  - The Windows hierarchy, Alt-key mnemonics, accelerators, and live command-state synchronization match the declared menu contract.
  - Each Squirrel install, update, uninstall, and obsolete argument exits through the lifecycle handler without starting a normal editor session.
  - Save As treats case-only variants of the same Windows path as the same file and preserves the external-conflict checks.
  - Windows completes backup, PDF, template install, Unicode path, long path, and escaping-path rejection scenarios.
- **Verification:** Platform-specific unit tests pass and both host applications reach an interactive editor with their native chrome and menu.

### U4. Make packaged behavioral smoke portable

- **Goal:** Prove the exact release application, not only source tests or maker completion, on every platform named in R5.
- **Requirements:** R3, R5, R8-R9.
- **Dependencies:** U2, U3.
- **Files:** `scripts/smoke-packaged.mjs`, artifact inspection, installer or extraction, and process-control support modules, fixture updates if required, support-module tests, package scripts.
- **Approach:** Separate macOS bundle and Windows PE inspection, install or extract lifecycle, and process control behind focused adapters, preserve fuse and ASAR resource checks, then reuse the current CDP editing flow. Add the capability-gated main-process dialog adapter defined by KTD5 so smoke can supply only temp-root-confined destinations for PDF and conversion output while production keeps native dialogs. A platform visibility failure blocks that platform's downloadable artifact until the exact candidate passes on a clean native VM or runner; package inspection alone cannot support a platform claim.
- **Execution note:** On Windows, install the exact Squirrel `Setup.exe` into an isolated runner profile, locate and smoke the installed executable, verify shortcut and identity behavior, and uninstall cleanly; independently extract and smoke the exact portable ZIP. On macOS, smoke the exact archived application associated with each upload.
- **Patterns to follow:** Existing isolated user-data directory, direct-file preferences fixture, CDP assertions, source-byte comparison, and backup inspection.
- **Test scenarios:**
  - Each platform launches its packaged executable and completes direct-file isolation, Preview, Edit, Find/Replace, formatting, save, and backup assertions.
  - Page-authored script, popup, permission, and unsafe-link attempts stay inert in each package.
  - Through the per-run dialog capability, PDF export and both built-in Markdown template conversions execute their production post-selection paths; the smoke validates the resulting PDF and generated HTML or Markdown outputs for each native package.
  - A package with a wrong version, architecture, fuse state, missing resource, or claimed-but-invalid signature fails before UI smoke.
- **Verification:** Exactly three native release receipts identify the version, OS, and architecture; each receipt contains one entry per emitted package with its name, digest, signing class, smoke result, and completed behavior set.

### U5. Add open-source governance and bundled notices

- **Goal:** Give contributors and users the legal, safety, privacy, and support information required for a public project.
- **Requirements:** R1-R4, R16, R18.
- **Dependencies:** U1.
- **Files:** `LICENSE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `SUPPORT.md`, `PRIVACY.md`, `THIRD_PARTY_NOTICES.md`, `third_party/licenses/`, Forge resource configuration and inspection tests, `.editorconfig`, `.github/ISSUE_TEMPLATE/`, `.github/PULL_REQUEST_TEMPLATE.md`.
- **Approach:** Use MIT, route vulnerabilities through GitHub's private reporting path, require a separately supplied confidential conduct contact with explicit access and retention rules, document the editor's non-negotiable safety invariants, disclose remote passive asset requests and local persistence precisely, and package the project/font notices alongside Electron's licenses.
- **Execution note:** Treat privacy and security claims as testable descriptions of current code, not marketing language.
- **Patterns to follow:** Security boundary and persistence behavior already documented in `README.md` and enforced by `tests/security.test.ts`, `tests/protocol.test.ts`, `tests/file-system.test.ts`, and `tests/document-session.test.ts`.
- **Test scenarios:**
  - Scan all tracked history for secrets, private keys, absolute user paths, ignored archives, and personal source content before visibility changes.
  - Compare privacy claims with remote request-header stripping, recent-workspace storage, backup behavior, and template storage.
  - Inspect each packaged target for the MIT license, third-party notices, Electron license, and Chromium license file.
- **Verification:** GitHub's community profile recognizes the license and policies, all links resolve, and final packages contain the project license, generated third-party notices, font licenses, Electron license, and Chromium notices on macOS and Windows.

### U6. Add unprivileged CI and guarded release automation

- **Goal:** Make GitHub Actions the auditable source of truth for quality checks, platform support, and release completeness.
- **Requirements:** R8-R17.
- **Dependencies:** U1-U5.
- **Files:** `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/dependabot.yml`, native receipt schema, release preflight/checksum/SBOM/draft helpers and tests, `docs/RELEASING.md`.
- **Approach:**
  1. Pin Actions to reviewed full commit SHAs and run lockfile install, audits, asset checks, typecheck, tests, and native package proof with read-only permissions and superseded-run cancellation limited to pull-request CI.
  2. Trigger release work only from exact upstream version tags and keep fork pull requests secret-free.
  3. Protect the `v*` release-tag namespace so only the release owner can create tags and nobody can update or delete them; prove a candidate tag targets the reviewed protected-`main` merge commit with required checks before any job receives `contents: write`.
  4. Require digest-bound native receipts from all targets before aggregating canonical assets, checksums, SBOM, and attestations into a workflow-owned draft.
  5. Place draft creation and publication behind the protected release environment, re-download and validate the draft, serialize mutations per version, use narrowly scoped permissions, and never auto-cancel an active release mutation.
  6. Permit only prerelease semantic versions in this milestone; reject every stable tag before packaging. The credential-activated protected stable workflow and its signature, timestamp, hardened-runtime, notarization, and stapling verification are a named follow-up track governed by R15.
- **Execution note:** First run a private, non-publishing native build and smoke rehearsal. After visibility changes, run a public preflight for attestations and public-only controls before creating a tag or draft release.
- **Patterns to follow:** Official GitHub Node CI, hosted-runner, Releases, and attestations documentation cited in the Product Contract.
- **Test scenarios:**
  - A pull request from a fork runs checks with no write token or signing material.
  - A mismatched tag stops before native jobs and creates no release.
  - Any failed build or smoke job prevents the aggregate job.
  - Duplicate filenames or missing target artifacts fail; an unpublished workflow-owned draft can resume only for the identical source SHA, while a published version can never be overwritten.
  - A prerelease tag without secrets succeeds with ad-hoc macOS and unsigned Windows classifications and cannot be marked latest.
  - Every stable tag fails before packaging with a pointer to the deferred signed-stable track, regardless of whether partial credentials happen to be present.
- **Verification:** A private rehearsal proves native build and smoke without publication; a public preflight proves attestations and public-only policy branches; each job exposes only the permissions required by its current step.

### U7. Rebuild the public-facing documentation and launch kit

- **Goal:** Make the repository understandable to users, contributors, reviewers, and future store submitters.
- **Requirements:** R2, R5, R14, R17-R21.
- **Dependencies:** U2-U6.
- **Files:** `README.md`, `CHANGELOG.md`, `docs/ARCHITECTURE.md`, `docs/DISTRIBUTION.md`, `docs/launch/launch-copy.md`, `docs/images/`, `.github/ISSUE_TEMPLATE/preview-feedback.yml`, package metadata.
- **Approach:** Lead with the user's HTML-and-token story, show an actual app screenshot, link downloads and policies, document installation warnings and known editing limits, explain native development and packaging, and give a concise prerequisite and deferral matrix for direct signing and both stores without designing the deferred submissions. Group downloads by operating system and CPU, recommend the architecture-matched DMG on macOS and Squirrel installer on Windows x64, label ZIPs as manual or portable alternatives, show checksum verification, and document scoped Gatekeeper and SmartScreen handling that never disables protection globally. Draft channel-specific launch copy against deterministic canonical names, tag URLs, and repository URLs before publication; a later live audit verifies those exact links without changing tagged source.
- **Execution note:** Use the channel-specific promotion workflow for the launch copy, then remove claims that are not supported by live CI evidence.
- **Patterns to follow:** Existing README descriptions of source mapping, conversion, and template safety; current UI and fixture for the screenshot.
- **Test scenarios:**
  - Follow the README from a clean macOS and Windows checkout and reach the documented development and package outcomes.
  - Follow each download link and verify its filename, checksum, supported architecture, and signing warning.
  - Follow the download-to-first-launch flow through installer completion or portable extraction, Start-menu or direct portable launch, the first interactive editor window, and Windows uninstall cleanup.
  - Compare every social draft with the live release and reject unsupported claims such as universal HTML editing, App Store availability, notarization, auto-update, or Windows ARM support.
- **Verification:** Documentation links pass, a reader can identify the right download without guessing, and every share draft is ready to paste after the user chooses a channel.

### U8. Publish and verify the public prerelease

- **Goal:** Land the reviewed work, open the source repository, and publish the first complete cross-platform preview without exposing private material or overstating trust.
- **Requirements:** R12-R18, R21.
- **Dependencies:** U1-U7.
- **Files:** Repository settings and release state on GitHub; no source file beyond fixes found during live verification.
- **Approach:**
  1. Review and simplify the branch, run local gates, push it, and merge only after required CI checks pass.
  2. Audit every reachable ref and repository surface, record a settings snapshot and GO/NO-GO receipt, configure every private-compatible protection, and only then switch visibility to public.
  3. Immediately enable and verify public-only vulnerability reporting, release immutability, security features, protected `main` and restricted `v*` tag rulesets, merge settings, Actions policy, environments, deploy keys, webhooks, and collaborators; a failed reconciliation blocks tagging and announcement.
  4. Tag the reviewed `0.2.0-beta.1` merge commit, wait for native release jobs, verify the workflow-owned draft, approve publication, then anonymously inspect and download the immutable prerelease.
  5. Produce a durable live receipt with repository and tag state, workflow runs, approvals, artifact names, sizes, hashes, native smoke results, signing classes, settings comparison, and UTC timestamps. If tracked claims are wrong, withdraw promotion and fix forward under a new version rather than altering source behind the released tag.
  6. Confirm the README and release route users to the preview-feedback form, then schedule a post-preview evidence review before starting the deferred signed-stable or store tracks.
- **Execution note:** Repository visibility has no confidentiality rollback: making it private again can contain exposure but cannot recall clones or public forks. A discovered leak requires immediate credential revocation, halted release and promotion, affected-ref and artifact response, fork/cache investigation, and incident documentation.
- **Patterns to follow:** Existing `main` history, GitHub pull-request review, and official draft/release guidance.
- **Test scenarios:**
  - Every reachable branch, tag, remote ref, Actions log/artifact/cache, issue, pull request, comment, release, wiki, discussion, screenshot, fixture, template, and bundled asset passes confidentiality and ownership review; any unknown secret, client content, or asset provenance is NO-GO.
  - The `main` ruleset rejects force pushes and requires the macOS and Windows checks observed on the pull request.
  - The `v*` tag ruleset restricts creation to the release owner, forbids update and deletion, and preflight proves the tag points to the checked protected-`main` merge commit before write permission is granted.
  - The tag points at the reviewed merge commit and the release assets match locally recomputed hashes.
  - Anonymous downloads on macOS arm64, macOS x64, and Windows x64 match native-receipt hashes and attestations, then pass a minimal Gatekeeper or SmartScreen first-launch check without globally disabling platform protections; the digest-bound U4 receipts remain the full behavioral proof.
- **Verification:** Anonymous checks prove the public repository, exact tag-to-merge SHA, `prerelease=true`, `latest=false`, immutable release, artifact hashes and attestations, and the current settings receipt while signed-stable and store claims remain absent.

---

## Verification Contract

| Gate | Applies to | Required outcome |
|---|---|---|
| `npm ci` | Every clean checkout and CI job | Lockfile installs without mutation on Node 22. |
| `npm run audit:production` | Pull requests and releases | No high or critical production advisory. |
| `npm run audit:build` | Releases | No high or critical build advisory unless a current exception records advisory, dependency path, reachability, compensating control, owner, upstream issue, and expiry. |
| `npm run check` | U1-U7 on macOS and Windows | Typecheck passes and the baseline plus new tests are green. |
| `npm run assets:verify` | U2, U6 | Checked-in PNG, ICNS, ICO, and DMG artwork matches the approved sources and signatures. |
| `npm run make` | Native release jobs | Host produces only the expected current-version artifacts. |
| `npm run smoke:packaged` | U4, U6-U8 | Exact upload candidate launches and completes the platform behavioral smoke. |
| Release metadata validation | U1-U8 | Schema-valid manifest is the single source for product identity, version, targets, resources, and artifact names. |
| Native release receipts | U4, U6-U8 | Exactly one receipt per target binds reviewed SHA, triplet, version, and per-package names, digests, signing classes, smoke results, and verification results. |
| Release preflight | U6-U8 | Tag, manifest, lockfile, changelog, artifacts, native receipts, signing policy, licenses, and hashes agree. |
| GitHub Actions | U6-U8 | Apple Silicon macOS, Intel macOS, and Windows x64 jobs pass before aggregation. |
| Live release audit | U8 | Anonymous downloads match checksums, native receipts, attestations, immutable release metadata, and accurate signing warnings. |

---

## Definition of Done

- Every current-release requirement is implemented; credential-gated stable signing and store work is explicitly deferred and cannot satisfy a preview-release gate.
- U0-U8 meet their verification outcomes with no skipped platform claim.
- The source tree, full Git history, release archives, workflow logs, and repository settings expose no credential or private user content.
- Production dependencies are free of high and critical advisories, and the release toolchain satisfies the documented audit gate.
- macOS arm64, macOS x64, and Windows x64 artifacts pass native packaged smoke and contain the required licenses and resources.
- The public GitHub repository has MIT license detection, contributor policies, issue templates, security reporting, dependency maintenance, every account-supported `main` protection, accurate metadata, and a complete immutable prerelease.
- Stable signing and both store submissions remain unavailable until their named owner prerequisites and acceptance tests pass.
- Launch drafts name only live features and artifacts, preserve the user's voice, and are delivered without posting.
- A durable release receipt records commit SHA, tag, workflow run IDs, approval actor, UTC timestamps, settings comparison, and each artifact's name, size, hash, signing class, attestation, and smoke result.
- Dead-end build experiments, stale artifacts, temporary credentials, scratch files, and abandoned workflow branches are removed from the final diff.

## Deferred / Open Questions

### From 2026-09-12 document review

- Before public visibility, which monitored private address should receive sensitive code-of-conduct reports? GitHub private vulnerability reporting remains reserved for software-security reports; the chosen conduct channel must document who can access reports and how evidence is retained or deleted.
