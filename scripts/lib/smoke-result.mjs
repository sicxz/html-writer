import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  getReleaseTarget,
  releaseTargetSigningClass,
} from "./release-manifest.mjs";

export const REQUIRED_SMOKE_BEHAVIORS = Object.freeze([
  "package-inspection",
  "direct-file-isolation",
  "preview",
  "edit",
  "find-replace",
  "formatting",
  "save",
  "backup",
  "script-blocking",
  "popup-blocking",
  "permission-blocking",
  "unsafe-link-blocking",
  "pdf-export",
  "markdown-export",
  "markdown-import",
]);

export const COMPLETED_SMOKE_BEHAVIORS = Object.freeze([
  ...REQUIRED_SMOKE_BEHAVIORS,
  "restart-persistence",
]);

const digestPattern = /^[a-f0-9]{64}$/;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid packaged smoke result: ${message}`);
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateSmokeResult(value, manifest) {
  assert(isRecord(value), "result must be an object.");
  assert(isRecord(manifest), "release manifest is required.");
  assert(value.schemaVersion === 1, "schemaVersion must be 1.");
  const target = getReleaseTarget(manifest, value.targetId);
  const signingClass = releaseTargetSigningClass(target);
  const artifactsByKind = new Map(
    target.artifacts.map((artifact) => [artifact.kind, artifact]),
  );
  assert(value.status === "passed", "status must be passed.");
  assert(
    value.signingClass === signingClass,
    `signingClass must be ${signingClass} for ${value.targetId}.`,
  );
  assert(
    Array.isArray(value.completedBehaviors),
    "completedBehaviors must be an array.",
  );
  assert(
    new Set(value.completedBehaviors).size === value.completedBehaviors.length &&
      value.completedBehaviors.every(
        (behavior) => typeof behavior === "string" && behavior.length > 0,
      ),
    "completed behavior IDs must be unique non-empty strings.",
  );
  const missingBehaviors = REQUIRED_SMOKE_BEHAVIORS.filter(
    (behavior) => !value.completedBehaviors.includes(behavior),
  );
  assert(
    missingBehaviors.length === 0,
    `missing completed behavior evidence: ${missingBehaviors.join(", ")}.`,
  );
  assert(
    value.completedBehaviors.length === COMPLETED_SMOKE_BEHAVIORS.length,
    "completedBehaviors contains an unexpected behavior ID.",
  );
  assert(Array.isArray(value.packages), "packages must be an array.");
  assert(
    value.packages.length === target.artifacts.length,
    `target ${value.targetId} must contain ${target.artifacts.length} package results.`,
  );
  const kinds = new Set();
  for (const entry of value.packages) {
    assert(isRecord(entry), "every package result must be an object.");
    assert(
      typeof entry.fileName === "string" && entry.fileName === path.basename(entry.fileName),
      "package fileName must be a base name.",
    );
    const artifact = artifactsByKind.get(entry.kind);
    assert(artifact, `unexpected package kind ${entry.kind}.`);
    assert(!kinds.has(entry.kind), `duplicate package kind ${entry.kind}.`);
    kinds.add(entry.kind);
    assert(
      entry.fileName === artifact.fileName,
      `package ${entry.kind} must use canonical file name ${artifact.fileName}.`,
    );
    assert(
      digestPattern.test(entry.sha256),
      `package ${entry.fileName} needs a lowercase SHA-256 digest.`,
    );
    assert(
      Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0,
      `package ${entry.fileName} needs a positive byte size.`,
    );
    assert(entry.smokeStatus === "passed", "every package smokeStatus must be passed.");
    assert(
      isRecord(entry.visibilityEvidence),
      `package ${entry.fileName} needs explicit visibility evidence.`,
    );
    assert(
      entry.visibilityEvidence.nativeWindowVisible === true,
      `package ${entry.fileName} must not certify hidden native windows.`,
    );
    assert(
      entry.visibilityEvidence.displayVisibility === "visible" ||
        (target.platform === "darwin" &&
          entry.visibilityEvidence.displayVisibility === "screen-locked"),
      `package ${entry.fileName} has invalid display visibility evidence.`,
    );
    assert(
      Array.isArray(entry.verificationResults) &&
        entry.verificationResults.length > 0 &&
        new Set(entry.verificationResults).size === entry.verificationResults.length &&
        entry.verificationResults.every(
          (result) => typeof result === "string" && result.length > 0,
        ),
      `package ${entry.fileName} needs unique verificationResults.`,
    );
  }
  assert(
    target.artifacts.every((artifact) => kinds.has(artifact.kind)),
    `target ${value.targetId} is missing an expected package kind.`,
  );
  return value;
}

export function createSmokeResult({ targetId, packages }, manifest) {
  const target = getReleaseTarget(manifest, targetId);
  return validateSmokeResult({
    schemaVersion: 1,
    targetId,
    status: "passed",
    completedBehaviors: [...COMPLETED_SMOKE_BEHAVIORS],
    signingClass: releaseTargetSigningClass(target),
    packages,
  }, manifest);
}

export async function writeSmokeResult(resultPath, result, manifest) {
  const validated = validateSmokeResult(result, manifest);
  const parent = path.dirname(resultPath);
  const temporaryPath = path.join(
    parent,
    `.${path.basename(resultPath)}.${randomUUID()}.tmp`,
  );
  await mkdir(parent, { recursive: true });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await rename(temporaryPath, resultPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}
