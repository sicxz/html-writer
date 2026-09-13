import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";

// Release helpers are Node ESM so workflows and tests exercise the same code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseBundleModule from "../scripts/lib/release-bundle.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as cliOptionsModule from "../scripts/lib/cli-options.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseCandidateModule from "../scripts/lib/release-candidate.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseManifestModule from "../scripts/lib/release-manifest.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseReceiptModule from "../scripts/lib/release-receipt.mjs";

interface ArtifactSpecification {
  kind: string;
  fileName: string;
}

interface TargetSpecification {
  id: string;
  platform: string;
  arch: string;
  artifacts: ArtifactSpecification[];
}

interface ReleaseManifest {
  product: {
    name: string;
    version: string;
    applicationId: string;
    artifactBaseName: string;
  };
  targets: TargetSpecification[];
}

const {
  assembleReleaseBundle,
  expectedReleaseBundleNames,
  generateCycloneDxSbom,
  generateDependencyInventory,
  validateAggregateReceipt,
  validateDraftReleaseState,
  verifyReleaseBundle,
} = releaseBundleModule;
const { validateReleaseCandidate } = releaseCandidateModule;
const { loadReleaseManifest } = releaseManifestModule;
const {
  createNativeReleaseReceipt,
  hashFile,
  nativeReceiptFileName,
  REQUIRED_SMOKE_BEHAVIORS,
  requiredPackageVerificationResults,
  validatePackagedSmokeResult,
  validateNativeReleaseReceipt,
} = releaseReceiptModule;
const { parseCliOptions } = cliOptionsModule;
const execFileAsync = promisify(execFile);

const commit = "a".repeat(40);
const repository = "sicxz/html-writer";
const createdAt = "2026-09-12T18:30:00.000Z";
const temporaryDirectories: string[] = [];

async function temporaryDirectory() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-release-automation-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

async function receiptSchemaValidators() {
  const [nativeSchema, aggregateSchema] = await Promise.all(
    [
      "config/native-release-receipt.schema.json",
      "config/release-bundle-receipt.schema.json",
    ].map(async (filePath) =>
      JSON.parse(await readFile(path.resolve(filePath), "utf8")),
    ),
  );
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  ajv.addSchema(nativeSchema);
  return {
    native: ajv.getSchema(nativeSchema.$id)!,
    aggregate: ajv.compile(aggregateSchema),
  };
}

function smokeResult(target: TargetSpecification) {
  return {
    schemaVersion: 1,
    targetId: target.id,
    status: "passed",
    signingClass: target.platform === "darwin" ? "ad-hoc" : "unsigned",
    completedBehaviors: [
      ...REQUIRED_SMOKE_BEHAVIORS,
    ],
    packages: target.artifacts.map((artifact) => ({
      fileName: artifact.fileName,
      kind: artifact.kind,
      sha256: "a".repeat(64),
      sizeBytes: 1,
      smokeStatus: "passed",
      verificationResults: requiredPackageVerificationResults(target, artifact),
    })),
  };
}

async function createNativeInputs(
  root: string,
  manifest: ReleaseManifest,
) {
  for (const [targetIndex, target] of manifest.targets.entries()) {
    const targetRoot = path.join(root, `native-${target.id}`);
    await mkdir(targetRoot, { recursive: true });
    for (const [artifactIndex, artifact] of target.artifacts.entries()) {
      await writeFile(
        path.join(targetRoot, artifact.fileName),
        `artifact ${targetIndex}-${artifactIndex}-${artifact.fileName}`,
      );
    }
    const packagedSmoke = smokeResult(target);
    for (const packageResult of packagedSmoke.packages) {
      Object.assign(
        packageResult,
        await hashFile(path.join(targetRoot, packageResult.fileName)),
      );
    }
    const receipt = await createNativeReleaseReceipt({
      manifest,
      targetId: target.id,
      commit,
      artifactDirectory: targetRoot,
      smokeResult: packagedSmoke,
      build: {
        repository,
        workflowRunId: "12345",
        workflowRunAttempt: 2,
        runnerOs: target.platform === "darwin" ? "macOS" : "Windows",
        nodeVersion: "v22.23.1",
        electronVersion: "44.3.0",
        electronForgeVersion: "7.11.2",
      },
      createdAt,
    });
    await writeFile(
      path.join(targetRoot, nativeReceiptFileName(manifest, target.id)),
      `${JSON.stringify(receipt, null, 2)}\n`,
    );
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

describe("release CLI option parsing", () => {
  it("accepts each option spelling and rejects malformed input consistently", () => {
    expect(
      parseCliOptions(
        ["--input=native", "--output", "bundle", "--json"],
        {
          valueOptions: ["--input", "--output"],
          booleanOptions: ["--json"],
        },
      ),
    ).toEqual({ input: "native", output: "bundle", json: true });

    for (const argumentsList of [
      ["--unknown"],
      ["--input"],
      ["--input="],
      ["--input", "--output"],
      ["--json=value"],
      ["--input", "native", "--input", "other"],
    ]) {
      expect(() =>
        parseCliOptions(argumentsList, {
          valueOptions: ["--input", "--output"],
          booleanOptions: ["--json"],
        }),
      ).toThrow();
    }
  });

  it("runs each fixed release entrypoint directly before reporting option errors", async () => {
    const scripts = [
      "assemble-release.mjs",
      "create-release-receipt.mjs",
      "verify-draft-release.mjs",
      "verify-release-bundle.mjs",
      "verify-release-candidate.mjs",
      "verify-release-tag-policy.mjs",
    ];
    for (const script of scripts) {
      await expect(
        execFileAsync(process.execPath, [path.join("scripts", script), "--unknown"]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Unknown option: --unknown"),
      });
    }
  });
});

describe("native release receipts", () => {
  it("binds each canonical package to its digest and full smoke proof", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const root = await temporaryDirectory();
    const target = manifest.targets[0];
    expect(target).toBeDefined();
    await createNativeInputs(root, {
      ...manifest,
      targets: [target!],
    });

    const receipt = JSON.parse(
      await readFile(
        path.join(
          root,
          `native-${target!.id}`,
          nativeReceiptFileName(manifest, target!.id),
        ),
        "utf8",
      ),
    ) as {
      source: { commit: string };
      smoke: { completedBehaviors: string[] };
      artifacts: Array<{
        sha256: string;
        sizeBytes: number;
        signingClass: string;
      }>;
    };

    expect(receipt.source.commit).toBe(commit);
    expect(receipt.smoke.completedBehaviors).toEqual(
      expect.arrayContaining(REQUIRED_SMOKE_BEHAVIORS),
    );
    expect(receipt.artifacts).toHaveLength(2);
    expect(receipt.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          sizeBytes: expect.any(Number),
          signingClass: "ad-hoc",
        }),
      ]),
    );
  });

  it("rejects partial behavior evidence and a false Windows identity claim", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const windows = manifest.targets.find((target) => target.id === "win32-x64");
    expect(windows).toBeDefined();
    const partial = smokeResult(windows!);
    partial.completedBehaviors = partial.completedBehaviors.filter(
      (behavior: string) => behavior !== "pdf-export",
    );
    expect(() =>
      validatePackagedSmokeResult(partial, manifest, windows!.id),
    ).toThrow(/omitted pdf-export/i);

    const identityMissing = smokeResult(windows!);
    const squirrel = identityMissing.packages.find(
      (entry: { kind: string }) => entry.kind === "squirrel",
    );
    squirrel!.verificationResults = squirrel!.verificationResults.filter(
      (result: string) => result !== "squirrel-aumid",
    );
    expect(() =>
      validatePackagedSmokeResult(identityMissing, manifest, windows!.id),
    ).toThrow(/squirrel-aumid/i);
  });

  it("rejects an artifact changed after its smoke evidence was recorded", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const target = manifest.targets[0];
    expect(target).toBeDefined();
    const root = await temporaryDirectory();
    for (const artifact of target!.artifacts) {
      await writeFile(path.join(root, artifact.fileName), "original bytes");
    }
    const packagedSmoke = smokeResult(target!);
    for (const packageResult of packagedSmoke.packages) {
      Object.assign(
        packageResult,
        await hashFile(path.join(root, packageResult.fileName)),
      );
    }
    await writeFile(
      path.join(root, target!.artifacts[0]!.fileName),
      "tampered bytes",
    );

    await expect(
      createNativeReleaseReceipt({
        manifest,
        targetId: target!.id,
        commit,
        artifactDirectory: root,
        smokeResult: packagedSmoke,
        build: {
          repository,
          workflowRunId: "12345",
          workflowRunAttempt: 1,
          runnerOs: "macOS",
          nodeVersion: "v22.23.1",
          electronVersion: "44.3.0",
          electronForgeVersion: "7.11.2",
        },
        createdAt,
      }),
    ).rejects.toThrow(/changed after packaged smoke.*digest mismatch/i);
  });
});

describe("release bundle", () => {
  it("assembles only the complete native set with checksums, SBOM, and receipts", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const packageLock = JSON.parse(
      await readFile(path.resolve("package-lock.json"), "utf8"),
    ) as Record<string, unknown>;
    const root = await temporaryDirectory();
    const input = path.join(root, "native");
    const output = path.join(root, "bundle");
    await mkdir(input);
    await createNativeInputs(input, manifest);

    const result = await assembleReleaseBundle({
      manifest,
      packageLock,
      inputRoot: input,
      outputRoot: output,
      repository,
      tag: "v0.2.0-beta.1",
      commit,
      workflowRunId: "67890",
      workflowRunAttempt: 1,
      actor: "release-owner",
      createdAt,
    });

    expect(result.fileNames).toEqual(expectedReleaseBundleNames(manifest));
    const verification = await verifyReleaseBundle({
      manifest,
      bundleRoot: output,
      commit,
      repository,
    });
    expect(verification.aggregateReceipt.targets).toHaveLength(3);
    expect(verification.aggregateReceipt.artifacts).toHaveLength(6);
    expect(verification.aggregateReceipt.state).toBe("assembled-candidate");
    const schemas = await receiptSchemaValidators();
    expect(
      schemas.aggregate(verification.aggregateReceipt),
      JSON.stringify(schemas.aggregate.errors),
    ).toBe(true);
    for (const nativeReceipt of verification.aggregateReceipt.targets) {
      expect(
        schemas.native(nativeReceipt),
        JSON.stringify(schemas.native.errors),
      ).toBe(true);
    }

    const emptyTargets = structuredClone(verification.aggregateReceipt);
    emptyTargets.targets = [{}, {}, {}];
    expect(schemas.aggregate(emptyTargets)).toBe(false);
    expect(() =>
      validateAggregateReceipt(emptyTargets, manifest, { commit, repository }),
    ).toThrow(/native release receipt|target/i);

    const duplicateTarget = structuredClone(verification.aggregateReceipt);
    duplicateTarget.targets[1] = structuredClone(duplicateTarget.targets[0]);
    expect(schemas.aggregate(duplicateTarget)).toBe(false);
    expect(() =>
      validateAggregateReceipt(duplicateTarget, manifest, {
        commit,
        repository,
      }),
    ).toThrow(/duplicated/i);

    const nativeReceipt = verification.aggregateReceipt.targets[0];
    const invalidNativeReceipts = [
      {
        label: "mismatched target tuple",
        mutate: (value: typeof nativeReceipt) => {
          value.target.platform = "win32";
        },
      },
      {
        label: "unknown smoke behavior",
        mutate: (value: typeof nativeReceipt) => {
          value.smoke.completedBehaviors[0] = "invented-behavior";
        },
      },
      {
        label: "missing artifact verification",
        mutate: (value: typeof nativeReceipt) => {
          value.artifacts[0].verificationResults.pop();
        },
      },
      {
        label: "Forge dependency range",
        mutate: (value: typeof nativeReceipt) => {
          value.build.electronForgeVersion = "^7.11.2";
        },
      },
    ];
    for (const fixture of invalidNativeReceipts) {
      const invalid = structuredClone(nativeReceipt);
      fixture.mutate(invalid);
      expect(schemas.native(invalid), fixture.label).toBe(false);
      expect(() =>
        validateNativeReleaseReceipt(invalid, manifest, {
          commit,
          targetId: invalid.target.id,
        }),
      ).toThrow();
    }
    const checksums = await readFile(
      path.join(output, "SHA256SUMS.txt"),
      "utf8",
    );
    expect(checksums.trim().split("\n")).toHaveLength(
      expectedReleaseBundleNames(manifest).length - 1,
    );
  });

  it("detects a modified artifact after assembly", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const packageLock = JSON.parse(
      await readFile(path.resolve("package-lock.json"), "utf8"),
    ) as Record<string, unknown>;
    const root = await temporaryDirectory();
    const input = path.join(root, "native");
    const output = path.join(root, "bundle");
    await mkdir(input);
    await createNativeInputs(input, manifest);
    await assembleReleaseBundle({
      manifest,
      packageLock,
      inputRoot: input,
      outputRoot: output,
      repository,
      tag: "v0.2.0-beta.1",
      commit,
      workflowRunId: "67890",
      workflowRunAttempt: 1,
      actor: "release-owner",
      createdAt,
    });
    const artifact = manifest.targets[0]?.artifacts[0];
    expect(artifact).toBeDefined();
    await writeFile(path.join(output, artifact!.fileName), "tampered");

    await expect(
      verifyReleaseBundle({
        manifest,
        bundleRoot: output,
        commit,
        repository,
      }),
    ).rejects.toThrow(/SHA256SUMS|digest/i);
  });

  it("refuses to aggregate when any native target receipt is missing", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const packageLock = JSON.parse(
      await readFile(path.resolve("package-lock.json"), "utf8"),
    ) as Record<string, unknown>;
    const root = await temporaryDirectory();
    const input = path.join(root, "native");
    await mkdir(input);
    await createNativeInputs(input, manifest);
    const missingTarget = manifest.targets[2];
    expect(missingTarget).toBeDefined();
    await rm(
      path.join(
        input,
        `native-${missingTarget!.id}`,
        nativeReceiptFileName(manifest, missingTarget!.id),
      ),
    );

    await expect(
      assembleReleaseBundle({
        manifest,
        packageLock,
        inputRoot: input,
        outputRoot: path.join(root, "bundle"),
        repository,
        tag: "v0.2.0-beta.1",
        commit,
        workflowRunId: "67890",
        workflowRunAttempt: 1,
        actor: "release-owner",
        createdAt,
      }),
    ).rejects.toThrow(/must appear exactly once; found 0/i);
  });

  it("generates deterministic CycloneDX and dependency inventory metadata", async () => {
    const packageLock = JSON.parse(
      await readFile(path.resolve("package-lock.json"), "utf8"),
    ) as Record<string, unknown>;
    const first = generateCycloneDxSbom(packageLock);
    const second = generateCycloneDxSbom(structuredClone(packageLock));
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      bomFormat: "CycloneDX",
      specVersion: "1.6",
      metadata: { component: { name: "html-writer", version: "0.2.0-beta.1" } },
    });
    expect(first.components.length).toBeGreaterThan(800);
    expect(first.dependencies).toHaveLength(first.components.length + 1);
    expect(
      first.components.find(
        (component: { name: string }) => component.name === "electron",
      ),
    ).toMatchObject({
      name: "electron",
      version: "44.3.0",
      scope: "required",
      properties: expect.arrayContaining([
        {
          name: "html-writer:packaged-desktop-runtime",
          value: "true",
        },
      ]),
    });
    const inventory = generateDependencyInventory(packageLock);
    expect(inventory).toContain("# Generated dependency inventory");
    expect(inventory).toContain("| electron | 44.3.0 | build | MIT |");
  });

  it("requires the draft to retain the exact canonical asset set", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const release = {
      tagName: "v0.2.0-beta.1",
      isDraft: true,
      isPrerelease: true,
      targetCommitish: commit,
      assets: expectedReleaseBundleNames(manifest).map((name: string) => ({
        name,
      })),
    };
    expect(validateDraftReleaseState(release, manifest, commit)).toBe(release);
    const resumable = { ...release, assets: release.assets.slice(0, 2) };
    expect(
      validateDraftReleaseState(resumable, manifest, commit, {
        allowIncomplete: true,
      }),
    ).toBe(resumable);
    release.assets.push({ name: "stale-build.zip" });
    expect(() =>
      validateDraftReleaseState(release, manifest, commit),
    ).toThrow(/asset set/i);
  });
});

describe("release candidate gate", () => {
  function candidateFixture(manifest: ReleaseManifest) {
    return {
      manifest,
      tag: "v0.2.0-beta.1",
      tagObject: commit,
      commit,
      repository,
      event: {
        ref: "refs/tags/v0.2.0-beta.1",
        after: commit,
        repository: { full_name: repository, fork: false },
      },
      mainRuns: {
        workflow_runs: [
          {
            id: 42,
            run_attempt: 1,
            head_sha: commit,
            head_branch: "main",
            event: "push",
            status: "completed",
            conclusion: "success",
            path: ".github/workflows/ci.yml",
            repository: { full_name: repository },
            html_url: "https://github.com/sicxz/html-writer/actions/runs/42",
          },
        ],
      },
    };
  }

  it("accepts only the exact prerelease tag after successful main CI", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    expect(validateReleaseCandidate(candidateFixture(manifest))).toEqual({
      tag: "v0.2.0-beta.1",
      commit,
      repository,
      mainCiRunId: 42,
      mainCiRunUrl: "https://github.com/sicxz/html-writer/actions/runs/42",
    });

    const failedCi = candidateFixture(manifest);
    failedCi.mainRuns.workflow_runs[0]!.conclusion = "failure";
    expect(() => validateReleaseCandidate(failedCi)).toThrow(/no successful/i);
  });

  it("hard-fails stable and mismatched tags before packaging", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const mismatch = candidateFixture(manifest);
    mismatch.tag = "v0.2.0-beta.2";
    expect(() => validateReleaseCandidate(mismatch)).toThrow(/must be exactly/i);

    const stable = candidateFixture(structuredClone(manifest));
    stable.manifest.product.version = "0.2.0";
    stable.tag = "v0.2.0";
    expect(() => validateReleaseCandidate(stable)).toThrow(
      /stable releases are disabled/i,
    );
  });
});
