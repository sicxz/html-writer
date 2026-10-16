import { createHash } from "node:crypto";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import { sameFileIdentity } from "./file-identity.mjs";
import { validateNativeBuildProof } from "./native-build-proof.mjs";
import {
  getReleaseTarget,
  releaseTargetSigningClass,
} from "./release-manifest.mjs";
import { COMPLETED_SMOKE_BEHAVIORS } from "./smoke-result.mjs";

export const NATIVE_RECEIPT_SCHEMA =
  "https://raw.githubusercontent.com/sicxz/html-writer/v0.2.0-beta.1/config/native-release-receipt.schema.json";

export const REQUIRED_SMOKE_BEHAVIORS = COMPLETED_SMOKE_BEHAVIORS;

export const REQUIRED_PACKAGE_VERIFICATIONS = Object.freeze([
  "artifact-digest",
  "canonical-name",
  "native-tree",
  "architecture",
  "version",
  "resources",
  "licenses",
  "runtime-notices",
  "fuses",
  "signature-class",
  "exact-package-launch",
  "behavior-suite",
]);

const REQUIRED_ARCHIVE_PACKAGE_VERIFICATIONS = Object.freeze([
  "archive-metadata",
  "zip-extraction",
]);

const REQUIRED_DMG_PACKAGE_VERIFICATIONS = Object.freeze([
  "application-id",
  "dmg-checksum",
  "dmg-mounted-readonly",
]);

export function requiredPackageVerificationResults(target, artifact) {
  const kindSpecific =
    artifact.kind === "dmg"
      ? REQUIRED_DMG_PACKAGE_VERIFICATIONS
      : artifact.kind === "zip"
        ? [
            ...REQUIRED_ARCHIVE_PACKAGE_VERIFICATIONS,
            ...(target.platform === "darwin" ? ["application-id"] : []),
          ]
        : undefined;
  assert(kindSpecific, `unsupported package kind ${artifact.kind}.`);
  return [...REQUIRED_PACKAGE_VERIFICATIONS, ...kindSpecific];
}

const shaPattern = /^[a-f0-9]{40,64}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const positiveIntegerString = /^[1-9][0-9]*$/;
const exactVersionPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const canonicalReceiptDateTimePattern =
  /^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid native release receipt: ${message}`);
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isCanonicalReceiptDateTime(value) {
  if (
    typeof value !== "string" ||
    !canonicalReceiptDateTimePattern.test(value)
  ) {
    return false;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function assertExactKeys(value, expectedKeys, label) {
  assert(isObject(value), `${label} must be an object.`);
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} must contain exactly ${expected.join(", ")}.`,
  );
}

function validateUniqueStrings(value, label) {
  assert(Array.isArray(value), `${label} must be an array.`);
  assert(
    value.every((entry) => typeof entry === "string" && entry.length > 0),
    `${label} must contain only non-empty strings.`,
  );
  assert(new Set(value).size === value.length, `${label} must be unique.`);
  return value;
}

function validateVisibilityEvidence(value, target, label) {
  assertExactKeys(
    value,
    ["displayVisibility", "nativeWindowVisible"],
    `${label} visibility evidence`,
  );
  assert(
    value.nativeWindowVisible === true,
    `${label} native window must be visible.`,
  );
  const allowedDisplayVisibility =
    target.platform === "darwin"
      ? ["visible", "screen-locked"]
      : ["visible"];
  assert(
    allowedDisplayVisibility.includes(value.displayVisibility),
    `${label} display visibility is invalid for ${target.id}.`,
  );
  return value;
}

function expectedRunnerOs(target) {
  return target.platformLabel;
}

export function nativeReceiptFileName(manifest, targetId) {
  getReleaseTarget(manifest, targetId);
  return `${manifest.product.artifactBaseName}-${manifest.product.version}-${targetId}-receipt.json`;
}

export async function hashFile(filePath, { openFile = open } = {}) {
  const beforeOpen = await lstat(filePath, { bigint: true });
  if (!beforeOpen.isFile() || beforeOpen.isSymbolicLink()) {
    throw new Error(`Release input must be a regular file: ${filePath}`);
  }
  if (beforeOpen.size < 1n) {
    throw new Error(`Release input is empty: ${filePath}`);
  }
  if (beforeOpen.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Release input is too large: ${filePath}`);
  }

  const inputFile = await openFile(filePath, "r");
  try {
    const opened = await inputFile.stat({ bigint: true });
    const afterOpen = await lstat(filePath, { bigint: true });
    if (
      !sameFileIdentity(beforeOpen, opened) ||
      !sameFileIdentity(opened, afterOpen)
    ) {
      throw new Error(`Release input changed while being hashed: ${filePath}`);
    }

    const digest = createHash("sha256");
    await new Promise((resolve, reject) => {
      const input = inputFile.createReadStream({ autoClose: false });
      input.once("error", reject);
      input.on("data", (chunk) => digest.update(chunk));
      input.once("end", resolve);
    });

    const afterRead = await inputFile.stat({ bigint: true });
    const afterReadPath = await lstat(filePath, { bigint: true });
    if (
      !sameFileIdentity(opened, afterRead) ||
      !sameFileIdentity(afterRead, afterReadPath)
    ) {
      throw new Error(`Release input changed while being hashed: ${filePath}`);
    }
    return {
      sha256: digest.digest("hex"),
      sizeBytes: Number(opened.size),
    };
  } finally {
    await inputFile.close();
  }
}

export function validatePackagedSmokeResult(smokeResult, manifest, targetId) {
  const target = getReleaseTarget(manifest, targetId);
  const signingClass = releaseTargetSigningClass(target);
  assert(isObject(smokeResult), "packaged smoke result must be an object.");
  assert(smokeResult.schemaVersion === 1, "packaged smoke schemaVersion must be 1.");
  assert(smokeResult.targetId === targetId, "packaged smoke target does not match.");
  assert(smokeResult.status === "passed", "packaged smoke did not pass.");
  assert(
    smokeResult.signingClass === signingClass,
    `packaged smoke signingClass must be ${signingClass}.`,
  );
  const behaviors = validateUniqueStrings(
    smokeResult.completedBehaviors,
    "packaged smoke completedBehaviors",
  );
  for (const behavior of REQUIRED_SMOKE_BEHAVIORS) {
    assert(behaviors.includes(behavior), `packaged smoke omitted ${behavior}.`);
  }
  assert(
    behaviors.length === REQUIRED_SMOKE_BEHAVIORS.length,
    "packaged smoke contains an unexpected completed behavior.",
  );

  assert(
    Array.isArray(smokeResult.packages) &&
      smokeResult.packages.length === target.artifacts.length,
    "packaged smoke must contain one result per canonical artifact.",
  );
  const packages = new Map();
  for (const packageResult of smokeResult.packages) {
    assert(isObject(packageResult), "packaged smoke contains an invalid package.");
    assert(
      typeof packageResult.fileName === "string" &&
        !packages.has(packageResult.fileName),
      "packaged smoke package names must be present and unique.",
    );
    packages.set(packageResult.fileName, packageResult);
  }
  for (const artifact of target.artifacts) {
    const packageResult = packages.get(artifact.fileName);
    assert(packageResult, `packaged smoke omitted ${artifact.fileName}.`);
    assert(
      packageResult.kind === artifact.kind,
      `packaged smoke kind does not match ${artifact.fileName}.`,
    );
    assert(
      digestPattern.test(packageResult.sha256),
      `packaged smoke digest is invalid for ${artifact.fileName}.`,
    );
    assert(
      Number.isSafeInteger(packageResult.sizeBytes) &&
        packageResult.sizeBytes > 0,
      `packaged smoke size is invalid for ${artifact.fileName}.`,
    );
    assert(
      packageResult.smokeStatus === "passed",
      `packaged smoke did not pass ${artifact.fileName}.`,
    );
    validateVisibilityEvidence(
      packageResult.visibilityEvidence,
      target,
      `packaged smoke package ${artifact.fileName}`,
    );
    const results = validateUniqueStrings(
      packageResult.verificationResults,
      `${artifact.fileName} verificationResults`,
    );
    const expectedResults = requiredPackageVerificationResults(target, artifact);
    for (const result of expectedResults) {
      assert(results.includes(result), `${artifact.fileName} omitted ${result}.`);
    }
    assert(
      results.length === expectedResults.length,
      `${artifact.fileName} contains an unexpected verification result.`,
    );
  }
  return smokeResult;
}

export function validateNativeReleaseReceipt(receipt, manifest, options = {}) {
  assertExactKeys(receipt, ["$schema", "schemaVersion", "product", "source", "target", "build", "smoke", "artifacts", "createdAt"], "document");
  assert(receipt.$schema === NATIVE_RECEIPT_SCHEMA, "$schema is not canonical.");
  assert(receipt.schemaVersion === 1, "schemaVersion must be 1.");
  assertExactKeys(receipt.product, ["name", "version", "applicationId"], "product");
  assert(receipt.product.name === manifest.product.name, "product name differs from the manifest.");
  assert(receipt.product.version === manifest.product.version, "version differs from the manifest.");
  assert(receipt.product.applicationId === manifest.product.applicationId, "application ID differs from the manifest.");
  assertExactKeys(receipt.source, ["commit"], "source");
  assert(shaPattern.test(receipt.source.commit), "source commit must be a full hexadecimal SHA.");
  if (options.commit) {
    assert(receipt.source.commit === options.commit, "source commit does not match.");
  }

  assertExactKeys(receipt.target, ["id", "platform", "arch", "signingClass"], "target");
  const target = getReleaseTarget(manifest, receipt.target.id);
  if (options.targetId) {
    assert(receipt.target.id === options.targetId, "target ID does not match.");
  }
  const signingClass = releaseTargetSigningClass(target);
  assert(receipt.target.platform === target.platform, "target platform differs from the manifest.");
  assert(receipt.target.arch === target.arch, "target architecture differs from the manifest.");
  assert(receipt.target.signingClass === signingClass, "target signing class is invalid.");

  assertExactKeys(receipt.build, ["repository", "workflowRunId", "workflowRunAttempt", "runnerOs", "nodeVersion", "electronVersion", "electronForgeVersion"], "build");
  assert(/^[^/]+\/[^/]+$/.test(receipt.build.repository), "build repository is invalid.");
  assert(
    typeof receipt.build.workflowRunId === "string" &&
      positiveIntegerString.test(receipt.build.workflowRunId),
    "workflow run ID is invalid.",
  );
  if (options.workflowRunId !== undefined) {
    assert(receipt.build.workflowRunId === String(options.workflowRunId), "workflow run ID does not match.");
  }
  assert(Number.isInteger(receipt.build.workflowRunAttempt) && receipt.build.workflowRunAttempt > 0, "workflow attempt is invalid.");
  for (const key of ["runnerOs", "nodeVersion", "electronVersion", "electronForgeVersion"]) {
    assert(typeof receipt.build[key] === "string" && receipt.build[key].length > 0, `build ${key} is required.`);
  }
  assert(receipt.build.runnerOs === expectedRunnerOs(target), "runner OS does not match the target.");
  assert(
    exactVersionPattern.test(receipt.build.electronForgeVersion),
    "build electronForgeVersion must be an exact version.",
  );

  assertExactKeys(receipt.smoke, ["status", "completedBehaviors"], "smoke");
  assert(receipt.smoke.status === "passed", "smoke status must be passed.");
  const completedBehaviors = validateUniqueStrings(receipt.smoke.completedBehaviors, "smoke completedBehaviors");
  for (const behavior of REQUIRED_SMOKE_BEHAVIORS) {
    assert(completedBehaviors.includes(behavior), `smoke omitted ${behavior}.`);
  }
  assert(
    completedBehaviors.length === REQUIRED_SMOKE_BEHAVIORS.length,
    "smoke contains an unexpected completed behavior.",
  );

  assert(Array.isArray(receipt.artifacts) && receipt.artifacts.length === target.artifacts.length, "artifacts must match the target manifest.");
  const expectedArtifactKinds = target.artifacts.map((artifact) => artifact.kind);
  assert(
    receipt.artifacts.every(
      (artifact, index) => artifact?.kind === expectedArtifactKinds[index],
    ),
    `artifacts for ${target.id} must use canonical order ${expectedArtifactKinds.join(", ")}.`,
  );
  const artifactReceipts = new Map();
  for (const artifact of receipt.artifacts) {
    assertExactKeys(artifact, ["kind", "fileName", "sha256", "sizeBytes", "signingClass", "smokeStatus", "visibilityEvidence", "verificationResults"], "artifact receipt");
    assert(typeof artifact.fileName === "string" && !artifactReceipts.has(artifact.fileName), "artifact names must be present and unique.");
    assert(digestPattern.test(artifact.sha256), `${artifact.fileName} has an invalid SHA-256 digest.`);
    assert(Number.isSafeInteger(artifact.sizeBytes) && artifact.sizeBytes > 0, `${artifact.fileName} has an invalid size.`);
    assert(artifact.signingClass === signingClass, `${artifact.fileName} has an invalid signing class.`);
    assert(artifact.smokeStatus === "passed", `${artifact.fileName} did not pass smoke.`);
    validateVisibilityEvidence(
      artifact.visibilityEvidence,
      target,
      `artifact ${artifact.fileName}`,
    );
    const results = validateUniqueStrings(artifact.verificationResults, `${artifact.fileName} verificationResults`);
    for (const result of REQUIRED_PACKAGE_VERIFICATIONS) {
      assert(results.includes(result), `${artifact.fileName} omitted ${result}.`);
    }
    artifactReceipts.set(artifact.fileName, artifact);
  }
  for (const artifact of target.artifacts) {
    const artifactReceipt = artifactReceipts.get(artifact.fileName);
    assert(artifactReceipt, `artifact receipt omitted ${artifact.fileName}.`);
    assert(artifactReceipt.kind === artifact.kind, `${artifact.fileName} has the wrong kind.`);
    const expectedResults = requiredPackageVerificationResults(target, artifact);
    for (const result of expectedResults) {
      assert(
        artifactReceipt.verificationResults.includes(result),
        `${artifact.fileName} omitted ${result}.`,
      );
    }
    assert(
      artifactReceipt.verificationResults.length === expectedResults.length,
      `${artifact.fileName} contains an unexpected verification result.`,
    );
  }
  assert(
    isCanonicalReceiptDateTime(receipt.createdAt),
    "createdAt must be a canonical UTC ISO date-time.",
  );
  return receipt;
}

export async function createNativeReleaseReceipt({
  manifest,
  targetId,
  buildProof,
  artifactDirectory,
  smokeResult,
  build,
  createdAt = new Date().toISOString(),
}) {
  const target = getReleaseTarget(manifest, targetId);
  const verifiedBuildProof = validateNativeBuildProof(buildProof, {
    expectedTarget: target,
  });
  const commit = verifiedBuildProof.source.commit;
  validatePackagedSmokeResult(smokeResult, manifest, targetId);
  const signingClass = releaseTargetSigningClass(target);
  const artifacts = [];
  for (const artifact of target.artifacts) {
    const filePath = path.join(artifactDirectory, artifact.fileName);
    const facts = await hashFile(filePath);
    const smokePackage = smokeResult.packages.find(
      (candidate) => candidate.fileName === artifact.fileName,
    );
    assert(
      smokePackage.sha256 === facts.sha256,
      `${artifact.fileName} changed after packaged smoke (digest mismatch).`,
    );
    assert(
      smokePackage.sizeBytes === facts.sizeBytes,
      `${artifact.fileName} changed after packaged smoke (size mismatch).`,
    );
    artifacts.push({
      kind: artifact.kind,
      fileName: artifact.fileName,
      ...facts,
      signingClass,
      smokeStatus: smokePackage.smokeStatus,
      visibilityEvidence: {
        displayVisibility: smokePackage.visibilityEvidence.displayVisibility,
        nativeWindowVisible: smokePackage.visibilityEvidence.nativeWindowVisible,
      },
      verificationResults: [...smokePackage.verificationResults],
    });
  }
  const receipt = {
    $schema: NATIVE_RECEIPT_SCHEMA,
    schemaVersion: 1,
    product: {
      name: manifest.product.name,
      version: manifest.product.version,
      applicationId: manifest.product.applicationId,
    },
    source: { commit },
    target: {
      id: target.id,
      platform: target.platform,
      arch: target.arch,
      signingClass,
    },
    build: {
      repository: build.repository,
      workflowRunId: String(build.workflowRunId),
      workflowRunAttempt: Number(build.workflowRunAttempt),
      runnerOs: build.runnerOs,
      nodeVersion: build.nodeVersion,
      electronVersion: build.electronVersion,
      electronForgeVersion: build.electronForgeVersion,
    },
    smoke: {
      status: "passed",
      completedBehaviors: [...smokeResult.completedBehaviors],
    },
    artifacts,
    createdAt,
  };
  return validateNativeReleaseReceipt(receipt, manifest, { commit, targetId });
}

export async function verifyNativeReceiptArtifacts({
  receipt,
  manifest,
  artifactPaths,
  commit,
  workflowRunId,
}) {
  validateNativeReleaseReceipt(receipt, manifest, {
    commit,
    targetId: receipt.target.id,
    workflowRunId,
  });
  const pathsByName = new Map(
    artifactPaths.map((filePath) => [path.basename(filePath), filePath]),
  );
  assert(pathsByName.size === artifactPaths.length, "artifact paths contain duplicate file names.");
  const artifactFacts = new Map();
  for (const artifact of receipt.artifacts) {
    const filePath = pathsByName.get(artifact.fileName);
    assert(filePath, `local artifact ${artifact.fileName} is missing.`);
    artifactFacts.set(artifact.fileName, await hashFile(filePath));
  }
  assert(pathsByName.size === receipt.artifacts.length, "local artifact set contains an unexpected file.");
  assertNativeReceiptArtifactFacts(receipt, artifactFacts);
  return receipt;
}

export function verifyNativeReceiptArtifactFacts({
  receipt,
  manifest,
  artifactFacts,
  commit,
  workflowRunId,
}) {
  validateNativeReleaseReceipt(receipt, manifest, {
    commit,
    targetId: receipt.target.id,
    workflowRunId,
  });
  assertNativeReceiptArtifactFacts(receipt, artifactFacts);
  return receipt;
}

function assertNativeReceiptArtifactFacts(receipt, artifactFacts) {
  assert(artifactFacts instanceof Map, "artifact facts must be a map.");
  for (const artifact of receipt.artifacts) {
    const actual = artifactFacts.get(artifact.fileName);
    assert(actual, `local artifact ${artifact.fileName} is missing.`);
    assert(actual.sha256 === artifact.sha256, `${artifact.fileName} digest does not match its receipt.`);
    assert(actual.sizeBytes === artifact.sizeBytes, `${artifact.fileName} size does not match its receipt.`);
  }
  assert(artifactFacts.size === receipt.artifacts.length, "local artifact set contains an unexpected file.");
}
