import {
  mkdtemp,
  mkdir,
  open,
  readFile,
  rename,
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
  RELEASE_BUNDLE_RECEIPT_SCHEMA,
  validateAggregateReceipt,
  validateDraftReleaseState,
  verifyReleaseBundle,
} = releaseBundleModule;
const { validateReleaseCandidate } = releaseCandidateModule;
const { loadReleaseManifest, releaseTargetSigningClass } =
  releaseManifestModule;
const {
  createNativeReleaseReceipt,
  hashFile,
  NATIVE_RECEIPT_SCHEMA,
  nativeReceiptFileName,
  REQUIRED_SMOKE_BEHAVIORS,
  requiredPackageVerificationResults,
  validatePackagedSmokeResult,
  validateNativeReleaseReceipt,
  verifyNativeReceiptArtifactFacts,
} = releaseReceiptModule;
const { parseCliOptions } = cliOptionsModule;
const execFileAsync = promisify(execFile);

const commit = "a".repeat(40);
const repository = "sicxz/html-writer";
const createdAt = "2026-09-12T18:30:00.000Z";
const fixtureElectronForgeVersion = "1.2.3";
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
    signingClass: releaseTargetSigningClass(target),
    completedBehaviors: [...REQUIRED_SMOKE_BEHAVIORS],
    packages: target.artifacts.map((artifact) => ({
      fileName: artifact.fileName,
      kind: artifact.kind,
      sha256: "a".repeat(64),
      sizeBytes: 1,
      smokeStatus: "passed",
      visibilityEvidence: {
        displayVisibility:
          target.platform === "darwin" ? "screen-locked" : "visible",
        nativeWindowVisible: true,
      },
      verificationResults: requiredPackageVerificationResults(target, artifact),
    })),
  };
}

function nativeBuildProof(target: TargetSpecification) {
  const carrierDigest = "b".repeat(64);
  return {
    $schema:
      "https://raw.githubusercontent.com/sicxz/html-writer/v0.2.0-beta.1/config/native-build-proof.schema.json",
    schemaVersion: 1,
    source: {
      commit,
      tree: "c".repeat(40),
      integrityManifestFileName: `${target.id}.source-integrity.json`,
      integrityManifestSizeBytes: 1,
      integrityManifestSha256: "d".repeat(64),
    },
    target: {
      id: target.id,
      platform: target.platform,
      arch: target.arch,
    },
    compiler: {
      schemaVersion: 1,
      assets: [
        {
          relativePath: "main/index.cjs",
          sha256: "a".repeat(64),
          sizeBytes: 1,
        },
      ],
      carriers: [
        {
          relativePath: `main/html-writer-compilation-proof-${carrierDigest}.json`,
          sha256: carrierDigest,
          sizeBytes: 1,
        },
      ],
    },
    nativeApplicationTree: {
      fileName: `${target.id}.native-application-tree.json`,
      sha256: "e".repeat(64),
      sizeBytes: 1,
    },
  };
}

async function createNativeInputs(
  root: string,
  manifest: ReleaseManifest,
  workflowRunId = "67890",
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
      buildProof: nativeBuildProof(target),
      artifactDirectory: targetRoot,
      smokeResult: packagedSmoke,
      build: {
        repository,
        workflowRunId,
        workflowRunAttempt: 2,
        runnerOs: target.platform === "darwin" ? "macOS" : "Windows",
        nodeVersion: "v22.23.1",
        electronVersion: "44.7.2",
        electronForgeVersion: fixtureElectronForgeVersion,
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
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("release CLI option parsing", () => {
  it("accepts each option spelling and rejects malformed input consistently", () => {
    expect(
      parseCliOptions(["--input=native", "--output", "bundle", "--json"], {
        valueOptions: ["--input", "--output"],
        booleanOptions: ["--json"],
      }),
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
        execFileAsync(process.execPath, [
          path.join("scripts", script),
          "--unknown",
        ]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Unknown option: --unknown"),
      });
    }
  });
});

describe("release receipt schema identity", () => {
  it("pins public receipt schemas to the immutable release tag", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const base = `https://raw.githubusercontent.com/sicxz/html-writer/v${manifest.product.version}/config/`;
    const nativeSchema = JSON.parse(
      await readFile(
        path.resolve("config/native-release-receipt.schema.json"),
        "utf8",
      ),
    );
    const bundleSchema = JSON.parse(
      await readFile(
        path.resolve("config/release-bundle-receipt.schema.json"),
        "utf8",
      ),
    );
    const manifestSchema = JSON.parse(
      await readFile(
        path.resolve("config/release-manifest.schema.json"),
        "utf8",
      ),
    );

    expect(manifestSchema.$id).toBe(`${base}release-manifest.schema.json`);
    expect(NATIVE_RECEIPT_SCHEMA).toBe(
      `${base}native-release-receipt.schema.json`,
    );
    expect(RELEASE_BUNDLE_RECEIPT_SCHEMA).toBe(
      `${base}release-bundle-receipt.schema.json`,
    );
    expect(nativeSchema.$id).toBe(NATIVE_RECEIPT_SCHEMA);
    expect(bundleSchema.$id).toBe(RELEASE_BUNDLE_RECEIPT_SCHEMA);
    expect(
      JSON.stringify([manifestSchema, nativeSchema, bundleSchema]),
    ).not.toContain("/main/");
  });
});

describe("native release receipts", () => {
  it("hashes and sizes one opened file identity across an A-to-B-to-A path swap", async () => {
    const root = await temporaryDirectory();
    const sourcePath = path.join(root, "candidate.zip");
    const alternatePath = path.join(root, "alternate.zip");
    const heldPath = path.join(root, "held.zip");
    const original = Buffer.from("original artifact");
    const alternate = Buffer.from("replacement artifact with another size");
    await Promise.all([
      writeFile(sourcePath, original),
      writeFile(alternatePath, alternate),
    ]);
    let opens = 0;

    await expect(
      hashFile(sourcePath, {
        openFile: async (...arguments_: Parameters<typeof open>) => {
          await rename(sourcePath, heldPath);
          await rename(alternatePath, sourcePath);
          const handle = await open(...arguments_);
          await rename(sourcePath, alternatePath);
          await rename(heldPath, sourcePath);
          opens += 1;
          return handle;
        },
      }),
    ).rejects.toThrow(/changed while being hashed/i);

    expect(opens).toBe(1);
    await expect(readFile(sourcePath)).resolves.toEqual(original);
  });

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
        visibilityEvidence: {
          displayVisibility: string;
          nativeWindowVisible: boolean;
        };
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
          visibilityEvidence: {
            displayVisibility: "screen-locked",
            nativeWindowVisible: true,
          },
        }),
      ]),
    );
  });

  it("preserves exact per-package visibility proof in schema-valid native receipts", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const root = await temporaryDirectory();
    await createNativeInputs(root, manifest);
    const schemas = await receiptSchemaValidators();

    for (const target of manifest.targets) {
      const receipt = JSON.parse(
        await readFile(
          path.join(
            root,
            `native-${target.id}`,
            nativeReceiptFileName(manifest, target.id),
          ),
          "utf8",
        ),
      );
      expect(schemas.native(receipt), JSON.stringify(schemas.native.errors)).toBe(
        true,
      );
      expect(receipt.artifacts).toHaveLength(target.artifacts.length);
      for (const artifact of receipt.artifacts) {
        expect(artifact.visibilityEvidence).toEqual({
          displayVisibility:
            target.platform === "darwin" ? "screen-locked" : "visible",
          nativeWindowVisible: true,
        });
      }

      const hidden = structuredClone(receipt);
      hidden.artifacts[0].visibilityEvidence.nativeWindowVisible = false;
      expect(() => validateNativeReleaseReceipt(hidden, manifest)).toThrow(
        /native window.*visible/i,
      );
      expect(schemas.native(hidden)).toBe(false);

      const spoofed = structuredClone(receipt);
      spoofed.artifacts[0].visibilityEvidence.extra = true;
      expect(() => validateNativeReleaseReceipt(spoofed, manifest)).toThrow(
        /visibility evidence.*exactly/i,
      );
      expect(schemas.native(spoofed)).toBe(false);

      if (target.platform !== "darwin") {
        const lockedWindows = structuredClone(receipt);
        lockedWindows.artifacts[0].visibilityEvidence.displayVisibility =
          "screen-locked";
        expect(() =>
          validateNativeReleaseReceipt(lockedWindows, manifest),
        ).toThrow(/display visibility/i);
        expect(schemas.native(lockedWindows)).toBe(false);
      }
    }
  });

  it("rejects partial behavior evidence and legacy installer proof", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const windows = manifest.targets.find(
      (target) => target.id === "win32-x64",
    );
    expect(windows).toBeDefined();
    const partial = smokeResult(windows!);
    partial.completedBehaviors = partial.completedBehaviors.filter(
      (behavior: string) => behavior !== "pdf-export",
    );
    expect(() =>
      validatePackagedSmokeResult(partial, manifest, windows!.id),
    ).toThrow(/omitted pdf-export/i);

    const legacyInstallerClaim = smokeResult(windows!);
    legacyInstallerClaim.packages[0]!.verificationResults.push(
      "squirrel-aumid",
    );
    expect(() =>
      validatePackagedSmokeResult(legacyInstallerClaim, manifest, windows!.id),
    ).toThrow(/unexpected verification result/i);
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
        buildProof: nativeBuildProof(target!),
        artifactDirectory: root,
        smokeResult: packagedSmoke,
        build: {
          repository,
          workflowRunId: "12345",
          workflowRunAttempt: 1,
          runnerOs: "macOS",
          nodeVersion: "v22.23.1",
          electronVersion: "44.7.2",
          electronForgeVersion: fixtureElectronForgeVersion,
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
    expect(verification.aggregateReceipt.artifacts).toHaveLength(5);
    expect(verification.aggregateReceipt.state).toBe("assembled-candidate");

    const hashCalls = new Map<string, number>();
    await verifyReleaseBundle({
      manifest,
      bundleRoot: output,
      commit,
      repository,
      hashFileOperation: async (filePath: string) => {
        const fileName = path.basename(filePath);
        hashCalls.set(fileName, (hashCalls.get(fileName) ?? 0) + 1);
        return hashFile(filePath);
      },
    });
    expect([...hashCalls.keys()].sort()).toEqual(
      expectedReleaseBundleNames(manifest)
        .filter((fileName: string) => fileName !== "SHA256SUMS.txt")
        .sort(),
    );
    expect(new Set(hashCalls.values())).toEqual(new Set([1]));

    const firstReceipt = verification.aggregateReceipt.targets[0];
    const mismatchedFacts = new Map<
      string,
      { sha256: string; sizeBytes: number }
    >(
      firstReceipt.artifacts.map(
        (artifact: { fileName: string; sha256: string; sizeBytes: number }) => [
          artifact.fileName,
          { sha256: artifact.sha256, sizeBytes: artifact.sizeBytes },
        ] as [string, { sha256: string; sizeBytes: number }],
      ),
    );
    const firstArtifact = firstReceipt.artifacts[0];
    mismatchedFacts.set(firstArtifact.fileName, {
      ...mismatchedFacts.get(firstArtifact.fileName)!,
      sha256: "0".repeat(64),
    });
    expect(() =>
      verifyNativeReceiptArtifactFacts({
        receipt: firstReceipt,
        manifest,
        artifactFacts: mismatchedFacts,
        commit,
      }),
    ).toThrow(/digest does not match its receipt/i);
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

    const canonicalNativeReceipt = verification.aggregateReceipt.targets[0];
    const substitutedProduct = structuredClone(canonicalNativeReceipt);
    substitutedProduct.product = {
      name: "Another Writer",
      version: "9.9.9",
      applicationId: "org.example.another-writer",
    };
    expect(schemas.native(substitutedProduct)).toBe(false);
    expect(() =>
      validateNativeReleaseReceipt(substitutedProduct, manifest, {
        commit,
        targetId: substitutedProduct.target.id,
      }),
    ).toThrow(/product name|version|application ID/i);

    const renamedNativeArtifact = structuredClone(canonicalNativeReceipt);
    renamedNativeArtifact.artifacts[0].fileName =
      "HTML-Writer-0.2.0-beta.1-macOS-arm64-renamed.dmg";
    expect(schemas.native(renamedNativeArtifact)).toBe(false);
    expect(() =>
      validateNativeReleaseReceipt(renamedNativeArtifact, manifest, {
        commit,
        targetId: renamedNativeArtifact.target.id,
      }),
    ).toThrow(/artifact receipt omitted/i);

    const substitutedAggregateVersion = structuredClone(
      verification.aggregateReceipt,
    );
    substitutedAggregateVersion.source.tag = "v9.9.9";
    substitutedAggregateVersion.source.version = "9.9.9";
    expect(schemas.aggregate(substitutedAggregateVersion)).toBe(false);
    expect(() =>
      validateAggregateReceipt(substitutedAggregateVersion, manifest, {
        commit,
        repository,
      }),
    ).toThrow(/version differs|tag differs/i);

    const renamedAggregateArtifact = structuredClone(
      verification.aggregateReceipt,
    );
    renamedAggregateArtifact.artifacts[0].fileName =
      "HTML-Writer-0.2.0-beta.1-renamed.zip";
    expect(schemas.aggregate(renamedAggregateArtifact)).toBe(false);
    expect(() =>
      validateAggregateReceipt(renamedAggregateArtifact, manifest, {
        commit,
        repository,
      }),
    ).toThrow(/aggregate artifacts differ/i);

    const incompleteAggregateVerification = structuredClone(
      verification.aggregateReceipt,
    );
    incompleteAggregateVerification.artifacts[0].verificationResults.pop();
    expect(schemas.aggregate(incompleteAggregateVerification)).toBe(false);
    expect(() =>
      validateAggregateReceipt(incompleteAggregateVerification, manifest, {
        commit,
        repository,
      }),
    ).toThrow(/aggregate artifacts differ/i);

    const renamedAggregateMaterial = structuredClone(
      verification.aggregateReceipt,
    );
    renamedAggregateMaterial.materials[0].fileName =
      "HTML-Writer-0.2.0-beta.1-renamed.cdx.json";
    expect(schemas.aggregate(renamedAggregateMaterial)).toBe(false);
    expect(() =>
      validateAggregateReceipt(renamedAggregateMaterial, manifest, {
        commit,
        repository,
      }),
    ).toThrow(/not a canonical material/i);

    const reversedMacReceipt = structuredClone(
      verification.aggregateReceipt.targets.find(
        (receipt: { target: { id: string } }) =>
          receipt.target.id === "darwin-arm64",
      ),
    );
    expect(reversedMacReceipt).toBeDefined();
    reversedMacReceipt.artifacts.reverse();
    expect(schemas.native(reversedMacReceipt)).toBe(false);
    expect(() =>
      validateNativeReleaseReceipt(reversedMacReceipt, manifest, {
        commit,
        targetId: "darwin-arm64",
      }),
    ).toThrow(/canonical order dmg, zip/i);
    const windowsReceipt = verification.aggregateReceipt.targets.find(
      (receipt: { target: { id: string } }) =>
        receipt.target.id === "win32-x64",
    );
    expect(windowsReceipt).toBeDefined();
    expect(windowsReceipt.artifacts).toEqual([
      expect.objectContaining({
        kind: "zip",
        fileName: "HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip",
      }),
    ]);
    const legacyWindowsReceipt = structuredClone(windowsReceipt);
    legacyWindowsReceipt.artifacts.unshift({
      ...legacyWindowsReceipt.artifacts[0],
      kind: "squirrel",
      fileName: "HTML-Writer-0.2.0-beta.1-Windows-x64-Setup.exe",
    });
    expect(schemas.native(legacyWindowsReceipt)).toBe(false);
    expect(() =>
      validateNativeReleaseReceipt(legacyWindowsReceipt, manifest, {
        commit,
        targetId: "win32-x64",
      }),
    ).toThrow(/artifacts must match/i);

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
        label: "unknown root claim",
        mutate: (value: typeof nativeReceipt & Record<string, unknown>) => {
          value.unreviewedClaim = true;
        },
      },
      {
        label: "unknown source claim",
        mutate: (value: typeof nativeReceipt) => {
          (value.source as Record<string, unknown>).branchProtected = true;
        },
      },
      {
        label: "unknown target claim",
        mutate: (value: typeof nativeReceipt) => {
          (value.target as Record<string, unknown>).signed = true;
        },
      },
      {
        label: "mismatched target tuple",
        mutate: (value: typeof nativeReceipt) => {
          value.target.platform = "win32";
        },
      },
      {
        label: "mismatched target runner",
        mutate: (value: typeof nativeReceipt) => {
          value.build.runnerOs = "Windows";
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
          value.build.electronForgeVersion =
            `^${fixtureElectronForgeVersion}`;
        },
      },
      {
        label: "unknown signing claim",
        mutate: (value: typeof nativeReceipt & Record<string, unknown>) => {
          (value.build as Record<string, unknown>).developerIdSigned = true;
        },
      },
      {
        label: "unknown smoke claim",
        mutate: (value: typeof nativeReceipt) => {
          (value.smoke as Record<string, unknown>).visibilityWaived = true;
        },
      },
      {
        label: "unknown artifact signing claim",
        mutate: (value: typeof nativeReceipt) => {
          (value.artifacts[0] as Record<string, unknown>).notarized = true;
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

    for (const invalidTimestamp of [0, "2026-09-15"]) {
      const invalidNativeTimestamp = structuredClone(nativeReceipt);
      invalidNativeTimestamp.createdAt = invalidTimestamp;
      expect(schemas.native(invalidNativeTimestamp)).toBe(false);
      expect(() =>
        validateNativeReleaseReceipt(invalidNativeTimestamp, manifest, {
          commit,
          targetId: invalidNativeTimestamp.target.id,
        }),
      ).toThrow(/createdAt/i);

      const invalidAggregateTimestamp = structuredClone(
        verification.aggregateReceipt,
      );
      invalidAggregateTimestamp.createdAt = invalidTimestamp;
      expect(schemas.aggregate(invalidAggregateTimestamp)).toBe(false);
      expect(() =>
        validateAggregateReceipt(invalidAggregateTimestamp, manifest, {
          commit,
          repository,
        }),
      ).toThrow(/createdAt/i);
    }

    const numericNativeRunId = structuredClone(nativeReceipt);
    numericNativeRunId.build.workflowRunId = 12345;
    expect(schemas.native(numericNativeRunId)).toBe(false);
    expect(() =>
      validateNativeReleaseReceipt(numericNativeRunId, manifest, {
        commit,
        targetId: numericNativeRunId.target.id,
      }),
    ).toThrow(/workflow run ID/i);

    const numericAggregateRunId = structuredClone(
      verification.aggregateReceipt,
    );
    numericAggregateRunId.workflow.runId = 12345;
    expect(schemas.aggregate(numericAggregateRunId)).toBe(false);
    expect(() =>
      validateAggregateReceipt(numericAggregateRunId, manifest, {
        commit,
        repository,
      }),
    ).toThrow(/workflow run ID/i);

    const forgeBuildMetadata = structuredClone(nativeReceipt);
    forgeBuildMetadata.build.electronForgeVersion = "1.2.3+build.1";
    expect(schemas.native(forgeBuildMetadata)).toBe(true);
    expect(() =>
      validateNativeReleaseReceipt(forgeBuildMetadata, manifest, {
        commit,
        targetId: forgeBuildMetadata.target.id,
      }),
    ).not.toThrow();

    const forgeLeadingZero = structuredClone(nativeReceipt);
    forgeLeadingZero.build.electronForgeVersion = "01.2.3";
    expect(schemas.native(forgeLeadingZero)).toBe(false);
    expect(() =>
      validateNativeReleaseReceipt(forgeLeadingZero, manifest, {
        commit,
        targetId: forgeLeadingZero.target.id,
      }),
    ).toThrow(/exact version/i);
    const aggregateUnknownKeyFixtures = [
      {
        label: "root",
        mutate: (value: Record<string, unknown>) => {
          value.notarized = true;
        },
      },
      {
        label: "source",
        mutate: (value: Record<string, unknown>) => {
          (value.source as Record<string, unknown>).protected = true;
        },
      },
      {
        label: "workflow",
        mutate: (value: Record<string, unknown>) => {
          (value.workflow as Record<string, unknown>).rerun = true;
        },
      },
      {
        label: "artifact",
        mutate: (value: Record<string, unknown>) => {
          ((value.artifacts as Record<string, unknown>[])[0]!).notarized = true;
        },
      },
      {
        label: "material",
        mutate: (value: Record<string, unknown>) => {
          ((value.materials as Record<string, unknown>[])[0]!).attested = true;
        },
      },
    ];
    for (const fixture of aggregateUnknownKeyFixtures) {
      const invalid = structuredClone(verification.aggregateReceipt) as Record<string, unknown>;
      fixture.mutate(invalid);
      expect(() =>
        validateAggregateReceipt(invalid, manifest, { commit, repository }),
      ).toThrow(/exactly/i);
    }
    const checksums = await readFile(
      path.join(output, "SHA256SUMS.txt"),
      "utf8",
    );
    expect(checksums.trim().split("\n")).toHaveLength(
      expectedReleaseBundleNames(manifest).length - 1,
    );
  });

  it("binds native receipts to the aggregate workflow run and target runner", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const packageLock = JSON.parse(
      await readFile(path.resolve("package-lock.json"), "utf8"),
    ) as Record<string, unknown>;
    const root = await temporaryDirectory();
    const input = path.join(root, "native");
    await mkdir(input);
    await createNativeInputs(input, manifest, "12345");

    await expect(
      assembleReleaseBundle({
        manifest,
        packageLock,
        inputRoot: input,
        outputRoot: path.join(root, "foreign-run-bundle"),
        repository,
        tag: "v0.2.0-beta.1",
        commit,
        workflowRunId: "67890",
        workflowRunAttempt: 1,
        actor: "release-owner",
        createdAt,
      }),
    ).rejects.toThrow(/workflow run ID does not match/i);

    const macReceiptPath = path.join(
      input,
      "native-darwin-arm64",
      nativeReceiptFileName(manifest, "darwin-arm64"),
    );
    const macReceipt = JSON.parse(await readFile(macReceiptPath, "utf8"));
    macReceipt.build.runnerOs = "Windows";
    await writeFile(macReceiptPath, `${JSON.stringify(macReceipt)}\n`);

    await expect(
      assembleReleaseBundle({
        manifest,
        packageLock,
        inputRoot: input,
        outputRoot: path.join(root, "wrong-runner-bundle"),
        repository,
        tag: "v0.2.0-beta.1",
        commit,
        workflowRunId: "12345",
        workflowRunAttempt: 1,
        actor: "release-owner",
        createdAt,
      }),
    ).rejects.toThrow(/runner OS does not match/i);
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
    expect(first.components).toHaveLength(
      Object.keys(
        packageLock.packages as Record<string, unknown>,
      ).filter(Boolean).length,
    );
    expect(first.dependencies).toHaveLength(first.components.length + 1);
    expect(
      first.components.find(
        (component: { name: string }) => component.name === "electron",
      ),
    ).toMatchObject({
      name: "electron",
      version: "44.7.2",
      scope: "required",
      properties: expect.arrayContaining([
        {
          name: "html-writer:packaged-desktop-runtime",
          value: "true",
        },
      ]),
    });
    const applicationDependencies = first.dependencies.find(
      (entry: { ref: string }) =>
        entry.ref === first.metadata.component["bom-ref"],
    );
    expect(applicationDependencies).toBeDefined();
    for (const name of ["electron", "css-loader", "style-loader", "webpack"]) {
      const component = first.components.find(
        (candidate: {
          name: string;
          properties: Array<{ name: string; value: string }>;
        }) =>
          candidate.name === name &&
          candidate.properties.some(
            (property) =>
              property.name === "npm:lock-path" &&
              property.value === `node_modules/${name}`,
          ),
      );
      expect(component).toMatchObject({ scope: "required" });
      expect(applicationDependencies.dependsOn).toContain(component["bom-ref"]);
    }
    const inventory = generateDependencyInventory(packageLock);
    expect(inventory).toContain("# Generated dependency inventory");
    expect(inventory).toContain("| electron | 44.7.2 | build | MIT |");
  });

  it("requires the draft to retain the exact canonical asset set", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const expectedTitle = "HTML Writer 0.2.0-beta.1";
    const expectedBody = "Canonical release notes.\n";
    const release = {
      tagName: "v0.2.0-beta.1",
      name: expectedTitle,
      body: expectedBody,
      isDraft: true,
      isPrerelease: true,
      targetCommitish: commit,
      assets: expectedReleaseBundleNames(manifest).map((name: string) => ({
        name,
      })),
    };
    expect(
      validateDraftReleaseState(release, manifest, commit, {
        expectedTitle,
        expectedBody,
      }),
    ).toBe(release);
    const resumable = { ...release, assets: release.assets.slice(0, 2) };
    expect(
      validateDraftReleaseState(resumable, manifest, commit, {
        allowIncomplete: true,
        expectedTitle,
        expectedBody,
      }),
    ).toBe(resumable);
    expect(() =>
      validateDraftReleaseState(
        { ...resumable, name: "Stale title" },
        manifest,
        commit,
        { allowIncomplete: true, expectedTitle, expectedBody },
      ),
    ).toThrow(/title/i);
    expect(() =>
      validateDraftReleaseState(
        { ...resumable, body: "Stale notes.\n" },
        manifest,
        commit,
        { allowIncomplete: true, expectedTitle, expectedBody },
      ),
    ).toThrow(/notes/i);
    release.assets.push({ name: "stale-build.zip" });
    expect(() => validateDraftReleaseState(release, manifest, commit)).toThrow(
      /asset set/i,
    );
  });
});

describe("release candidate gate", () => {
  function candidateFixture(manifest: ReleaseManifest) {
    return {
      manifest,
      tag: "v0.2.0-beta.1",
      tagObject: "b".repeat(40),
      tagObjectType: "tag",
      commit,
      mainCommitBefore: commit,
      mainCommitAfter: commit,
      repository,
      event: {
        ref: "refs/tags/v0.2.0-beta.1",
        before: "0".repeat(40),
        after: "b".repeat(40),
        created: true,
        deleted: false,
        forced: false,
        head_commit: { id: commit },
        repository: { full_name: repository, fork: false },
      },
      tagRef: {
        ref: "refs/tags/v0.2.0-beta.1",
        object: { sha: "b".repeat(40), type: "tag" },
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

  async function gitOutput(root: string, argumentsList: string[]) {
    const { stdout } = await execFileAsync("git", argumentsList, { cwd: root });
    return stdout.trim();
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

    const wrongEventObject = candidateFixture(manifest);
    wrongEventObject.event.after = "c".repeat(40);
    expect(() => validateReleaseCandidate(wrongEventObject)).toThrow(
      /event ref does not match/i,
    );

    const updatedTag = candidateFixture(manifest);
    updatedTag.event.before = "c".repeat(40);
    updatedTag.event.created = false;
    expect(() => validateReleaseCandidate(updatedTag)).toThrow(
      /did not create/i,
    );

    const staleMainBeforeLookup = candidateFixture(manifest);
    staleMainBeforeLookup.mainCommitBefore = "c".repeat(40);
    expect(() => validateReleaseCandidate(staleMainBeforeLookup)).toThrow(
      /before the CI lookup/i,
    );

    const mainMovedDuringLookup = candidateFixture(manifest);
    mainMovedDuringLookup.mainCommitAfter = "c".repeat(40);
    expect(() => validateReleaseCandidate(mainMovedDuringLookup)).toThrow(
      /changed during the CI lookup/i,
    );
  });

  it("binds GitHub's annotated tag push commit and tag ref object independently", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const githubPush = candidateFixture(manifest);
    expect(validateReleaseCandidate(githubPush)).toMatchObject({ commit });

    const substitutedEventObject = candidateFixture(manifest);
    substitutedEventObject.event.after = "c".repeat(40);
    expect(() => validateReleaseCandidate(substitutedEventObject)).toThrow(
      /event ref does not match/i,
    );

    const substitutedEventCommit = candidateFixture(manifest);
    substitutedEventCommit.event.head_commit.id = "c".repeat(40);
    expect(() => validateReleaseCandidate(substitutedEventCommit)).toThrow(
      /did not peel/i,
    );

    const substitutedRef = candidateFixture(manifest);
    substitutedRef.tagRef.object.sha = "c".repeat(40);
    expect(() => validateReleaseCandidate(substitutedRef)).toThrow(
      /tag ref object does not match/i,
    );
  });

  it("samples protected main on both sides of the CI run lookup", async () => {
    const source = await readFile(
      path.resolve(".github/workflows/release.yml"),
      "utf8",
    );
    const beforeIndex = source.indexOf('main_commit_before="$(gh api');
    const runsIndex = source.indexOf('> "${RUNNER_TEMP}/main-ci-runs.json"');
    const afterIndex = source.indexOf('main_commit_after="$(gh api');
    const validatorIndex = source.indexOf(
      "node scripts/verify-release-candidate.mjs",
    );

    expect(beforeIndex).toBeGreaterThanOrEqual(0);
    expect(runsIndex).toBeGreaterThan(beforeIndex);
    expect(afterIndex).toBeGreaterThan(runsIndex);
    expect(validatorIndex).toBeGreaterThan(afterIndex);
    expect(source).toContain('--main-commit-before "${main_commit_before}"');
    expect(source).toContain('--main-commit-after "${main_commit_after}"');
    expect(source).toContain('--tag-ref "${RUNNER_TEMP}/tag-ref.json"');
  });

  it("hard-fails stable and mismatched tags before packaging", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const mismatch = candidateFixture(manifest);
    mismatch.tag = "v0.2.0-beta.2";
    expect(() => validateReleaseCandidate(mismatch)).toThrow(
      /must be exactly/i,
    );

    const stable = candidateFixture(structuredClone(manifest));
    stable.manifest.product.version = "0.2.0";
    stable.tag = "v0.2.0";
    expect(() => validateReleaseCandidate(stable)).toThrow(
      /stable releases are disabled/i,
    );
  });

  it("accepts a real annotated tag and rejects the same ref as a lightweight tag", async () => {
    const manifest = (await loadReleaseManifest()) as ReleaseManifest;
    const root = await temporaryDirectory();
    await gitOutput(root, ["init"]);
    await gitOutput(root, ["config", "user.name", "HTML Writer Release Test"]);
    await gitOutput(root, [
      "config",
      "user.email",
      "release-test@example.invalid",
    ]);
    await writeFile(
      path.join(root, "candidate.txt"),
      "reviewed release candidate\n",
    );
    await gitOutput(root, ["add", "candidate.txt"]);
    await gitOutput(root, ["commit", "-m", "test: create release candidate"]);

    const tag = "v0.2.0-beta.1";
    await gitOutput(root, ["tag", "-a", tag, "-m", "HTML Writer 0.2.0-beta.1"]);
    const annotated = candidateFixture(manifest);
    annotated.tagObject = await gitOutput(root, ["rev-parse", `${tag}^{tag}`]);
    annotated.tagObjectType = await gitOutput(root, [
      "cat-file",
      "-t",
      annotated.tagObject,
    ]);
    annotated.commit = await gitOutput(root, [
      "rev-parse",
      `refs/tags/${tag}^{commit}`,
    ]);
    annotated.mainCommitBefore = annotated.commit;
    annotated.mainCommitAfter = annotated.commit;
    annotated.event.after = annotated.tagObject;
    annotated.event.head_commit.id = annotated.commit;
    annotated.tagRef.object.sha = annotated.tagObject;
    annotated.mainRuns.workflow_runs[0]!.head_sha = annotated.commit;

    expect(validateReleaseCandidate(annotated)).toMatchObject({
      tag,
      commit: annotated.commit,
    });

    await gitOutput(root, ["tag", "-d", tag]);
    await gitOutput(root, ["tag", tag]);
    await expect(
      gitOutput(root, ["rev-parse", `${tag}^{tag}`]),
    ).rejects.toBeDefined();
    const lightweight = candidateFixture(manifest);
    lightweight.tagObject = await gitOutput(root, [
      "rev-parse",
      `refs/tags/${tag}`,
    ]);
    lightweight.tagObjectType = await gitOutput(root, [
      "cat-file",
      "-t",
      `refs/tags/${tag}`,
    ]);
    lightweight.commit = await gitOutput(root, [
      "rev-parse",
      `refs/tags/${tag}^{commit}`,
    ]);
    lightweight.mainCommitBefore = lightweight.commit;
    lightweight.mainCommitAfter = lightweight.commit;
    lightweight.event.after = lightweight.tagObject;
    lightweight.event.head_commit.id = lightweight.commit;
    lightweight.mainRuns.workflow_runs[0]!.head_sha = lightweight.commit;

    expect(() => validateReleaseCandidate(lightweight)).toThrow(
      /annotated tag/i,
    );
  });
});
