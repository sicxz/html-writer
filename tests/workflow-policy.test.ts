import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";
import YAML from "yaml";

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  needs?: string | string[];
  environment?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  "runs-on"?: string;
  strategy?: {
    matrix?: {
      include?: Array<{ target?: string; arch?: string; runner?: string }>;
    };
  };
  steps?: WorkflowStep[];
}

interface WorkflowDocument {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: {
    group?: string;
    "cancel-in-progress"?: boolean | string;
  };
  jobs: Record<string, WorkflowJob>;
}

async function workflow(fileName: string) {
  return YAML.parse(
    await readFile(path.resolve(".github/workflows", fileName), "utf8"),
  ) as WorkflowDocument;
}

function actionReferences(document: WorkflowDocument) {
  return Object.values(document.jobs).flatMap((job) =>
    (job.steps ?? []).flatMap((step) => (step.uses ? [step.uses] : [])),
  );
}

function jobRuns(job: WorkflowJob) {
  return (job.steps ?? []).flatMap((step) => (step.run ? [step.run] : []));
}

describe("GitHub Actions policy", () => {
  it("pins every action to a full immutable commit SHA", async () => {
    const documents = await Promise.all([workflow("ci.yml"), workflow("release.yml")]);
    const references = documents.flatMap(actionReferences);
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) {
      expect(reference).toMatch(/^[^@\s]+@[a-f0-9]{40}$/);
    }
  });

  it("keeps pull-request CI secret-free, read-only, and cancellable only for PRs", async () => {
    const source = await readFile(
      path.resolve(".github/workflows/ci.yml"),
      "utf8",
    );
    const ci = YAML.parse(source) as WorkflowDocument;
    expect(ci.on).toHaveProperty("pull_request");
    expect(ci.on).not.toHaveProperty("pull_request_target");
    expect(source).not.toContain("secrets.");
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(ci.concurrency?.["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
    for (const job of Object.values(ci.jobs)) {
      const permissions = job.permissions ?? { contents: "read" };
      expect(permissions.contents).toBe("read");
      expect(Object.values(permissions).every((access) => access === "read"))
        .toBe(true);
    }
  });

  it("uses exactly the three native runner and architecture pairs", async () => {
    const expected = [
      { target: "darwin-arm64", arch: "arm64", runner: "macos-15" },
      { target: "darwin-x64", arch: "x64", runner: "macos-15-intel" },
      { target: "win32-x64", arch: "x64", runner: "windows-2025" },
    ];
    for (const document of await Promise.all([
      workflow("ci.yml"),
      workflow("release.yml"),
    ])) {
      expect(document.jobs["native-package"]?.strategy?.matrix?.include).toEqual(
        expected,
      );
      expect(document.jobs["native-build"]?.strategy?.matrix?.include).toEqual(
        expected,
      );
      expect(jobRuns(document.jobs["native-package"]!).join("\n")).toContain(
        "scripts/smoke-packaged.mjs",
      );
    }
  });

  it("carries compiler assets, carrier identities, and the native tree across an immutable fresh-job handoff", async () => {
    for (const document of await Promise.all([
      workflow("ci.yml"),
      workflow("release.yml"),
    ])) {
      const build = document.jobs["native-build"]!;
      const smoke = document.jobs["native-package"]!;
      const buildCommands = jobRuns(build).join("\n");
      const smokeCommands = jobRuns(smoke).join("\n");
      const frozenUpload = build.steps?.find((step) =>
        step.name?.includes("Freeze the compiler/native-bound"),
      );
      const exactDownload = smoke.steps?.find((step) =>
        step.name?.includes("Download the immutable compiler/native-bound"),
      );

      expect(frozenUpload?.name).toBe(
        "Freeze the compiler/native-bound candidates",
      );
      expect(exactDownload?.name).toBe(
        "Download the immutable compiler/native-bound candidates",
      );
      expect(buildCommands).toContain("--compiler-proof-result=");
      expect(buildCommands).toContain("--source-integrity-manifest=");
      expect(buildCommands).toContain("--source-integrity-sha256=");
      expect(String(frozenUpload?.with?.name)).toContain(
        "${{ steps.build.outputs.compiler-proof-sha256 }}",
      );
      expect(String(frozenUpload?.with?.name)).toContain(
        "${{ steps.build.outputs.native-tree-sha256 }}",
      );
      expect(String(frozenUpload?.with?.name)).toContain(
        "${{ steps.build.outputs.source-integrity-sha256 }}",
      );
      expect(frozenUpload?.with?.overwrite).toBe(true);
      expect(String(frozenUpload?.with?.path)).toContain(
        "out/release/${{ matrix.target }}/",
      );
      expect(String(frozenUpload?.with?.path)).toContain(
        "out/compiler-proof/${{ matrix.target }}.json",
      );
      expect(String(frozenUpload?.with?.path)).toContain(
        "out/compiler-proof/${{ matrix.target }}.native-application-tree.json",
      );
      expect(String(frozenUpload?.with?.path)).toContain(
        "out/compiler-proof/${{ matrix.target }}.source-integrity.json",
      );
      expect(String(frozenUpload?.with?.path)).toContain(
        ".webpack/${{ matrix.arch }}/",
      );
      expect(frozenUpload?.with?.["include-hidden-files"]).toBe(true);
      expect(smoke.needs).toContain("native-build");
      expect(exactDownload?.with?.name).toBe(
        "${{ steps.compiler-proof.outputs.artifact-name }}",
      );
      expect(smokeCommands).toContain(
        '--artifact-dir "out/native-build/out/release/${{ matrix.target }}"',
      );
      expect(smokeCommands).toContain(
        '--compiler-proof-file "out/native-build/out/compiler-proof/${{ matrix.target }}.json"',
      );
      expect(smokeCommands).toContain(
        '--webpack-bundle-dir "out/native-build/.webpack/${{ matrix.arch }}"',
      );
      expect(smokeCommands).toContain("--compiler-proof-sha256");
      expect(smokeCommands).toContain(
        '--native-tree-file "out/native-build/out/compiler-proof/${{ matrix.target }}.native-application-tree.json"',
      );
      expect(smokeCommands).toContain("--native-tree-sha256");
    }
  });

  it("recreates the exact runtime-notice oracle inside every fresh smoke job", async () => {
    for (const document of await Promise.all([
      workflow("ci.yml"),
      workflow("release.yml"),
    ])) {
      const steps = document.jobs["native-package"]?.steps ?? [];
      const installIndex = steps.findIndex(
        (step) => step.run === "npm ci --ignore-scripts",
      );
      const runtimeIndex = steps.findIndex(
        (step) => step.name === "Prepare the allowlisted smoke runtime",
      );
      const noticeIndex = steps.findIndex(
        (step) => step.name === "Prepare exact runtime notices for package inspection",
      );
      const verifyIndex = steps.findIndex(
        (step) => step.name === "Verify tracked source after smoke runtime preparation",
      );
      const smokeIndex = steps.findIndex((step) =>
        step.run?.includes("scripts/smoke-packaged.mjs"),
      );

      expect(runtimeIndex).toBeGreaterThan(installIndex);
      expect(noticeIndex).toBeGreaterThan(runtimeIndex);
      expect(verifyIndex).toBeGreaterThan(noticeIndex);
      expect(smokeIndex).toBeGreaterThan(verifyIndex);
      expect(steps[runtimeIndex]?.run).toContain(
        "prepare-release-dependencies.mjs --profile test",
      );
      expect(steps[noticeIndex]?.run).toBe(
        "node scripts/prepare-runtime-notices.mjs",
      );
      expect(steps[verifyIndex]?.run).toContain("source-integrity.mjs verify");
    }
  });

  it("makes workflow reruns replace stable artifacts and pins Node in the release mutation job", async () => {
    const documents = await Promise.all([
      workflow("ci.yml"),
      workflow("release.yml"),
    ]);

    for (const document of documents) {
      const stableUploads = Object.values(document.jobs).flatMap((job) =>
        (job.steps ?? []).filter(
          (step) =>
            step.uses?.startsWith("actions/upload-artifact@") &&
            typeof step.with?.name === "string" &&
            /^(?:ci-native|release-native|release-bundle)-/.test(
              step.with.name,
            ),
        ),
      );
      expect(stableUploads.length).toBeGreaterThan(0);
      for (const upload of stableUploads) {
        expect(upload.with?.overwrite).toBe(true);
        expect(String(upload.with?.name)).not.toContain(
          "${{ github.run_attempt }}",
        );
      }
    }

    const release = documents[1]!;
    expect(
      release.jobs["verified-draft"]?.steps?.some((step) =>
        step.uses?.startsWith("actions/setup-node@"),
      ),
    ).toBe(true);
  });

  it("holds compiler/native proof in the trusted Forge parent until the build exits", async () => {
    const [orchestration, forgeConfig, packageDocument, lockDocument] = await Promise.all([
      readFile(path.resolve("scripts/run-forge.mjs"), "utf8"),
      readFile(path.resolve("forge.config.ts"), "utf8"),
      readFile(path.resolve("package.json"), "utf8").then(JSON.parse),
      readFile(path.resolve("package-lock.json"), "utf8").then(JSON.parse),
    ]);
    expect(orchestration).toContain('await import("@electron-forge/core")');
    expect(packageDocument.devDependencies["@electron-forge/core"]).toBe(
      "^8.0.1",
    );
    expect(lockDocument.packages[""].devDependencies["@electron-forge/core"])
      .toBe("^8.0.1");
    expect(lockDocument.packages["node_modules/@electron-forge/core"].version)
      .toBe("8.0.1");
    expect(packageDocument.devDependencies["node-gyp"]).toBe("12.4.0");
    expect(lockDocument.packages[""].devDependencies["node-gyp"]).toBe(
      "12.4.0",
    );
    expect(lockDocument.packages["node_modules/node-gyp"].version).toBe(
      "12.4.0",
    );
    expect(orchestration).toContain("await forgeApi[command]");
    expect(orchestration).toContain(
      "process.on(COMPILER_PROOF_MESSAGE_TYPE, proofListener)",
    );
    expect(orchestration).toContain("delete process.env[name]");
    for (const environmentName of [
      "GITHUB_OUTPUT",
      "GITHUB_ENV",
      "GITHUB_PATH",
      "GITHUB_STEP_SUMMARY",
      "ACTIONS_RUNTIME_TOKEN",
      "ACTIONS_RUNTIME_URL",
      "ACTIONS_RESULTS_URL",
      "ACTIONS_CACHE_URL",
    ]) {
      expect(orchestration).toContain(`"${environmentName}"`);
    }
    expect(orchestration).not.toContain("COMPILER_PROOF_SOCKET");
    expect(orchestration).not.toContain("createServer");
    expect(forgeConfig).toContain("Reflect.apply(process.emit, process");
    expect(forgeConfig).toContain("if (!received)");

    const forgeCompletion = orchestration.indexOf("await forgeApi[command]");
    const treeWrite = orchestration.indexOf(
      "await writeFile(nativeTreePath",
    );
    const proofWrite = orchestration.indexOf(
      "await writeFile(effectiveCompilerProofPath",
    );
    const outputWrite = orchestration.indexOf("await appendFile(", proofWrite);
    expect(forgeCompletion).toBeGreaterThanOrEqual(0);
    expect(treeWrite).toBeGreaterThan(forgeCompletion);
    expect(proofWrite).toBeGreaterThan(forgeCompletion);
    expect(proofWrite).toBeGreaterThan(treeWrite);
    expect(outputWrite).toBeGreaterThan(proofWrite);
  });

  it("grants write permission only to the environment-gated draft job", async () => {
    const release = await workflow("release.yml");
    expect(release.permissions).toEqual({ contents: "read" });
    expect(release.concurrency?.["cancel-in-progress"]).toBe(false);

    for (const [jobName, job] of Object.entries(release.jobs)) {
      const writePermissions = Object.entries(job.permissions ?? {}).filter(
        ([, access]) => access === "write",
      );
      if (jobName === "attest") {
        expect(writePermissions.map(([permission]) => permission).sort()).toEqual([
          "attestations",
          "id-token",
        ]);
      } else if (jobName === "verified-draft") {
        expect(writePermissions).toEqual([["contents", "write"]]);
        expect(job.environment).toBe("release-preview");
      } else {
        expect(writePermissions).toEqual([]);
      }
    }

    const draftNeeds = release.jobs["verified-draft"]?.needs;
    expect(draftNeeds).toEqual([
      "candidate-gate",
      "native-package",
      "aggregate",
      "attest",
    ]);
    const draftCommands = jobRuns(release.jobs["verified-draft"]!).join("\n");
    expect(draftCommands).toContain("--draft");
    expect(draftCommands).toContain("--prerelease");
    expect(draftCommands).toContain("--latest=false");
    expect(draftCommands).toContain('gh release edit "${RELEASE_TAG}"');
    expect(draftCommands).toContain(
      "--json tagName,name,body,isDraft,isPrerelease,targetCommitish,assets,url",
    );
    expect(release.jobs["verified-draft"]?.env).toEqual({
      RELEASE_TITLE: "HTML Writer 0.2.0-beta.1",
    });
    expect(draftCommands).toContain('--title "${RELEASE_TITLE}"');
    expect(draftCommands).toContain('--notes-file "${notes_file}"');
    expect(draftCommands).toContain(
      '--notes-file "${RUNNER_TEMP}/release-notes.md"',
    );
    expect(draftCommands).toContain("This is a public preview.");
    expect(draftCommands).toContain("Before installing");
    for (const releaseNoteLine of [
      "HTML Writer is a local desktop editor for changing text in finished HTML files while keeping the rendered CSS and layout visible. This preview includes direct-file and folder editing, mapped formatting and find/replace, conflict-aware saves with backups, PDF export, and reviewed HTML/Markdown conversion.",
      "There are five application downloads for three native targets: each Mac architecture has a DMG and a manual-extraction ZIP, while Windows x64 has one portable ZIP. Choose the one file for your operating system, CPU, and preferred Mac format; you do not need all five.",
      "This is a public preview. macOS builds are ad-hoc signed and Windows builds are unsigned, so Gatekeeper or SmartScreen may show a warning. Do not disable platform protections globally.",
      "Before installing, read the platform-specific guidance in the README and verify the download against SHA256SUMS.txt. Native receipts, the CycloneDX SBOM, dependency inventory, and GitHub attestations document how these artifacts were built and tested.",
      "[download and first-launch guide](https://github.com/sicxz/html-writer/blob/v0.2.0-beta.1/README.md#downloads-and-system-requirements)",
      "[changelog](https://github.com/sicxz/html-writer/blob/v0.2.0-beta.1/CHANGELOG.md)",
      "[current limits](https://github.com/sicxz/html-writer/blob/v0.2.0-beta.1/README.md#current-limits)",
    ]) {
      expect(draftCommands).toContain(releaseNoteLine);
    }
    expect(draftCommands).not.toContain("before publishing this draft");
    expect(draftCommands).not.toMatch(/--draft=false|--prerelease=false/);
  });

  it("rejects release tags before dependency setup and never references credentials", async () => {
    const source = await readFile(
      path.resolve(".github/workflows/release.yml"),
      "utf8",
    );
    const release = YAML.parse(source) as WorkflowDocument;
    expect(release.on.push).toEqual({ tags: ["v*"] });
    expect(source).not.toContain("secrets.");
    const gateSteps = release.jobs["candidate-gate"]?.steps ?? [];
    const policyIndex = gateSteps.findIndex((step) =>
      step.run?.includes("verify-release-tag-policy.mjs"),
    );
    const installIndex = gateSteps.findIndex(
      (step) => step.run === "npm ci --ignore-scripts",
    );
    expect(policyIndex).toBeGreaterThanOrEqual(0);
    expect(policyIndex).toBeLessThan(installIndex);
  });

  it("disables dependency lifecycle hooks and proves source integrity at install and build boundaries", async () => {
    for (const document of await Promise.all([
      workflow("ci.yml"),
      workflow("release.yml"),
    ])) {
      for (const [jobName, job] of Object.entries(document.jobs)) {
        const steps = job.steps ?? [];
        const installIndexes = steps
          .map((step, index) => ({ step, index }))
          .filter(({ step }) => step.run?.startsWith("npm ci"));
        for (const { step, index } of installIndexes) {
          expect(step.run, `${jobName} install`).toBe("npm ci --ignore-scripts");
          const before = steps
            .slice(0, index)
            .some((candidate) => candidate.run?.includes("source-integrity.mjs capture"));
          const after = steps
            .slice(index + 1)
            .some((candidate) => candidate.run?.includes("source-integrity.mjs verify"));
          expect(before, `${jobName} captures source before install`).toBe(true);
          expect(after, `${jobName} verifies source after install`).toBe(true);
        }
        for (const preparation of steps.filter((step) =>
          step.run?.includes("prepare-release-dependencies.mjs"),
        )) {
          expect(preparation.run).toContain(
            '--source-integrity-manifest "${{ runner.temp }}/html-writer-source-integrity.json"',
          );
          expect(preparation.run).not.toContain("${RUNNER_TEMP}");
          expect(preparation.run).toContain("--source-integrity-sha256");
          expect(preparation.run).toContain("--source-commit");
        }
      }

      const nativeBuild = document.jobs["native-build"]!;
      const buildSteps = nativeBuild.steps ?? [];
      const prepareIndex = buildSteps.findIndex((step) =>
        step.run?.includes("prepare-release-dependencies.mjs --profile native-build"),
      );
      const buildIndex = buildSteps.findIndex((step) =>
        step.run?.includes("npm run make"),
      );
      expect(prepareIndex).toBeGreaterThanOrEqual(0);
      expect(buildIndex).toBeGreaterThan(prepareIndex);
      expect(buildSteps[buildIndex]?.run).toContain(
        '--source-integrity-manifest="${{ runner.temp }}/html-writer-source-integrity.json"',
      );
      expect(buildSteps[buildIndex]?.run).not.toContain("${RUNNER_TEMP}");
      expect(
        buildSteps
          .slice(prepareIndex + 1, buildIndex)
          .some((step) => step.run?.includes("source-integrity.mjs verify")),
      ).toBe(true);
      expect(
        buildSteps
          .slice(buildIndex + 1)
          .some((step) => step.run?.includes("source-integrity.mjs verify")),
      ).toBe(true);

      const receiptCommands =
        document.jobs["native-package"]!.steps?.find((step) =>
          step.run?.includes("create-release-receipt.mjs"),
        )?.run ?? "";
      expect(receiptCommands).toContain("--compiler-proof");
      expect(receiptCommands).toContain("--compiler-proof-sha256");
      expect(receiptCommands).toContain("--expected-commit");
      expect(receiptCommands).toContain("--source-integrity-sha256");
      expect(receiptCommands).not.toMatch(/(?:^|\s)--commit(?:\s|=)/);
    }
  });

  it("configures Electron's real Linux sandbox before Chromium-backed tests", async () => {
    const workflowJobs = [
      ["ci.yml", "quality"],
      ["release.yml", "candidate-gate"],
    ] as const;

    for (const [fileName, jobName] of workflowJobs) {
      const document = await workflow(fileName);
      const steps = document.jobs[jobName]?.steps ?? [];
      const preparationIndex = steps.findIndex((step) =>
        step.run?.includes("prepare-release-dependencies.mjs"),
      );
      const sandboxIndex = steps.findIndex(
        (step) => step.name === "Configure the downloaded Electron sandbox helper",
      );
      const checkIndex = steps.findIndex((step) =>
        step.run?.includes("npm run check"),
      );
      const sandboxCommand = steps[sandboxIndex]?.run ?? "";

      expect(document.jobs[jobName]?.["runs-on"]).toBe("ubuntu-24.04");
      expect(preparationIndex, `${fileName} prepares Electron`).toBeGreaterThanOrEqual(0);
      expect(sandboxIndex, `${fileName} configures Electron sandbox`).toBeGreaterThan(
        preparationIndex,
      );
      expect(checkIndex, `${fileName} runs tests after sandbox setup`).toBeGreaterThan(
        sandboxIndex,
      );
      expect(sandboxCommand).toContain('sandbox="node_modules/electron/dist/chrome-sandbox"');
      expect(sandboxCommand).toContain('test -f "${sandbox}"');
      expect(sandboxCommand).toContain('test ! -L "${sandbox}"');
      expect(sandboxCommand).toContain('sudo chown root:root -- "${sandbox}"');
      expect(sandboxCommand).toContain('sudo chmod 4755 -- "${sandbox}"');
      expect(sandboxCommand.match(/test -f "\$\{sandbox\}"/g)).toHaveLength(2);
      expect(sandboxCommand.match(/test ! -L "\$\{sandbox\}"/g)).toHaveLength(2);
      expect(sandboxCommand).toContain(
        'test "$(stat -c \'%u:%g:%a\' -- "${sandbox}")" = "0:0:4755"',
      );
    }
  });

  it("configures weekly npm and Actions dependency updates", async () => {
    const document = YAML.parse(
      await readFile(path.resolve(".github/dependabot.yml"), "utf8"),
    ) as {
      version: number;
      updates: Array<{
        "package-ecosystem": string;
        schedule: { interval: string };
      }>;
    };
    expect(document.version).toBe(2);
    expect(
      document.updates.map((entry) => [
        entry["package-ecosystem"],
        entry.schedule.interval,
      ]),
    ).toEqual([
      ["npm", "weekly"],
      ["github-actions", "weekly"],
    ]);
  });
});
