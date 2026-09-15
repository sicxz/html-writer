import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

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

const supportedTargets = new Map([
  ["darwin-arm64", { signingClass: "ad-hoc", kinds: ["dmg", "zip"] }],
  ["darwin-x64", { signingClass: "ad-hoc", kinds: ["dmg", "zip"] }],
  ["win32-x64", { signingClass: "unsigned", kinds: ["zip"] }],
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

export function validateSmokeResult(value) {
  assert(isRecord(value), "result must be an object.");
  assert(value.schemaVersion === 1, "schemaVersion must be 1.");
  const target = supportedTargets.get(value.targetId);
  assert(target, `unsupported target ${value.targetId}.`);
  assert(value.status === "passed", "status must be passed.");
  assert(
    value.signingClass === target.signingClass,
    `signingClass must be ${target.signingClass} for ${value.targetId}.`,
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
    value.packages.length === target.kinds.length,
    `target ${value.targetId} must contain ${target.kinds.length} package results.`,
  );
  const kinds = new Set();
  for (const entry of value.packages) {
    assert(isRecord(entry), "every package result must be an object.");
    assert(
      typeof entry.fileName === "string" && entry.fileName === path.basename(entry.fileName),
      "package fileName must be a base name.",
    );
    assert(target.kinds.includes(entry.kind), `unexpected package kind ${entry.kind}.`);
    assert(!kinds.has(entry.kind), `duplicate package kind ${entry.kind}.`);
    kinds.add(entry.kind);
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
        (value.targetId.startsWith("darwin-") &&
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
    target.kinds.every((kind) => kinds.has(kind)),
    `target ${value.targetId} is missing an expected package kind.`,
  );
  return value;
}

export function createSmokeResult({ targetId, signingClass, packages }) {
  return validateSmokeResult({
    schemaVersion: 1,
    targetId,
    status: "passed",
    completedBehaviors: [...COMPLETED_SMOKE_BEHAVIORS],
    signingClass,
    packages,
  });
}

export async function writeSmokeResult(resultPath, result) {
  const validated = validateSmokeResult(result);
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
