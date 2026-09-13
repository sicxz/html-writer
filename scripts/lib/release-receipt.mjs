import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";

import { getReleaseTarget } from "./release-manifest.mjs";
import { COMPLETED_SMOKE_BEHAVIORS } from "./smoke-result.mjs";

export const NATIVE_RECEIPT_SCHEMA =
  "https://raw.githubusercontent.com/sicxz/html-writer/main/config/native-release-receipt.schema.json";

export const REQUIRED_SMOKE_BEHAVIORS = COMPLETED_SMOKE_BEHAVIORS;

export const REQUIRED_PACKAGE_VERIFICATIONS = Object.freeze([
  "artifact-digest",
  "canonical-name",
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

export const REQUIRED_SQUIRREL_PACKAGE_VERIFICATIONS = Object.freeze([
  "installer-signature-class",
  "squirrel-installed",
  "start-menu-shortcut",
  "desktop-shortcut",
  "squirrel-aumid",
  "squirrel-uninstalled",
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
      : artifact.kind === "squirrel"
        ? REQUIRED_SQUIRREL_PACKAGE_VERIFICATIONS
        : artifact.kind === "zip"
          ? [
              ...REQUIRED_ARCHIVE_PACKAGE_VERIFICATIONS,
              ...(target.platform === "darwin" ? ["application-id"] : []),
            ]
          : [];
  return [...REQUIRED_PACKAGE_VERIFICATIONS, ...kindSpecific];
}

const shaPattern = /^[a-f0-9]{40,64}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const positiveIntegerString = /^[1-9][0-9]*$/;
const exactVersionPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid native release receipt: ${message}`);
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function expectedSigningClass(target) {
  return target.platform === "darwin" ? "ad-hoc" : "unsigned";
}

export function nativeReceiptFileName(manifest, targetId) {
  getReleaseTarget(manifest, targetId);
  return `${manifest.product.artifactBaseName}-${manifest.product.version}-${targetId}-receipt.json`;
}

export async function hashFile(filePath) {
  const details = await lstat(filePath);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`Release input must be a regular file: ${filePath}`);
  }
  if (details.size < 1) {
    throw new Error(`Release input is empty: ${filePath}`);
  }
  const digest = createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = createReadStream(filePath);
    input.once("error", reject);
    input.on("data", (chunk) => digest.update(chunk));
    input.once("end", resolve);
  });
  return { sha256: digest.digest("hex"), sizeBytes: details.size };
}

export function validatePackagedSmokeResult(smokeResult, manifest, targetId) {
  const target = getReleaseTarget(manifest, targetId);
  const signingClass = expectedSigningClass(target);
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
  assert(isObject(receipt), "document must be an object.");
  assert(receipt.$schema === NATIVE_RECEIPT_SCHEMA, "$schema is not canonical.");
  assert(receipt.schemaVersion === 1, "schemaVersion must be 1.");
  assert(isObject(receipt.product), "product must be an object.");
  assert(receipt.product.name === manifest.product.name, "product name differs from the manifest.");
  assert(receipt.product.version === manifest.product.version, "version differs from the manifest.");
  assert(receipt.product.applicationId === manifest.product.applicationId, "application ID differs from the manifest.");
  assert(isObject(receipt.source), "source must be an object.");
  assert(shaPattern.test(receipt.source.commit), "source commit must be a full hexadecimal SHA.");
  if (options.commit) {
    assert(receipt.source.commit === options.commit, "source commit does not match.");
  }

  assert(isObject(receipt.target), "target must be an object.");
  const target = getReleaseTarget(manifest, receipt.target.id);
  if (options.targetId) {
    assert(receipt.target.id === options.targetId, "target ID does not match.");
  }
  const signingClass = expectedSigningClass(target);
  assert(receipt.target.platform === target.platform, "target platform differs from the manifest.");
  assert(receipt.target.arch === target.arch, "target architecture differs from the manifest.");
  assert(receipt.target.signingClass === signingClass, "target signing class is invalid.");

  assert(isObject(receipt.build), "build must be an object.");
  assert(/^[^/]+\/[^/]+$/.test(receipt.build.repository), "build repository is invalid.");
  assert(positiveIntegerString.test(receipt.build.workflowRunId), "workflow run ID is invalid.");
  assert(Number.isInteger(receipt.build.workflowRunAttempt) && receipt.build.workflowRunAttempt > 0, "workflow attempt is invalid.");
  for (const key of ["runnerOs", "nodeVersion", "electronVersion", "electronForgeVersion"]) {
    assert(typeof receipt.build[key] === "string" && receipt.build[key].length > 0, `build ${key} is required.`);
  }
  assert(
    exactVersionPattern.test(receipt.build.electronForgeVersion),
    "build electronForgeVersion must be an exact version.",
  );

  assert(isObject(receipt.smoke), "smoke must be an object.");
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
  const artifactReceipts = new Map();
  for (const artifact of receipt.artifacts) {
    assert(isObject(artifact), "artifact receipt must be an object.");
    assert(typeof artifact.fileName === "string" && !artifactReceipts.has(artifact.fileName), "artifact names must be present and unique.");
    assert(digestPattern.test(artifact.sha256), `${artifact.fileName} has an invalid SHA-256 digest.`);
    assert(Number.isSafeInteger(artifact.sizeBytes) && artifact.sizeBytes > 0, `${artifact.fileName} has an invalid size.`);
    assert(artifact.signingClass === signingClass, `${artifact.fileName} has an invalid signing class.`);
    assert(artifact.smokeStatus === "passed", `${artifact.fileName} did not pass smoke.`);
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
  assert(!Number.isNaN(Date.parse(receipt.createdAt)), "createdAt must be an ISO date-time.");
  return receipt;
}

export async function createNativeReleaseReceipt({
  manifest,
  targetId,
  commit,
  artifactDirectory,
  smokeResult,
  build,
  createdAt = new Date().toISOString(),
}) {
  const target = getReleaseTarget(manifest, targetId);
  if (!shaPattern.test(commit)) {
    throw new Error("Source commit must be a full lowercase hexadecimal SHA.");
  }
  validatePackagedSmokeResult(smokeResult, manifest, targetId);
  const signingClass = expectedSigningClass(target);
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
}) {
  validateNativeReleaseReceipt(receipt, manifest, {
    commit,
    targetId: receipt.target.id,
  });
  const pathsByName = new Map(
    artifactPaths.map((filePath) => [path.basename(filePath), filePath]),
  );
  assert(pathsByName.size === artifactPaths.length, "artifact paths contain duplicate file names.");
  for (const artifact of receipt.artifacts) {
    const filePath = pathsByName.get(artifact.fileName);
    assert(filePath, `local artifact ${artifact.fileName} is missing.`);
    const actual = await hashFile(filePath);
    assert(actual.sha256 === artifact.sha256, `${artifact.fileName} digest does not match its receipt.`);
    assert(actual.sizeBytes === artifact.sizeBytes, `${artifact.fileName} size does not match its receipt.`);
  }
  assert(pathsByName.size === receipt.artifacts.length, "local artifact set contains an unexpected file.");
  return receipt;
}
