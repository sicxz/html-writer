import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import {
  isSafeRelativePath,
  repositoryRoot,
} from "./release-manifest.mjs";

export { repositoryRoot };
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const GENERATED_MANIFEST = "production-dependencies.json";
export const MANIFEST_SCHEMA_VERSION = 2;
export const MAKER_PROVENANCE_SCHEMA_PATH =
  "./release-maker-provenance.schema.json";
export const MAKER_PROVENANCE_PATH = path.join(
  "config",
  "release-maker-provenance.json",
);

export const reviewedLicenseExpressions = Object.freeze([
  "Apache-2.0",
  "BSD-2-Clause",
  "ISC",
  "MIT",
  "OFL-1.1",
]);
const reviewedLicenseExpressionSet = new Set(reviewedLicenseExpressions);

export const explicitRedistributedPackages = new Map([
  [
    "node_modules/css-loader",
    { name: "css-loader", version: "7.1.4", reason: "webpack-source-map" },
  ],
  [
    "node_modules/electron",
    { name: "electron", version: "44.3.0", reason: "electron-runtime" },
  ],
  [
    "node_modules/style-loader",
    { name: "style-loader", version: "4.0.0", reason: "webpack-source-map" },
  ],
  [
    "node_modules/webpack",
    { name: "webpack", version: "5.109.0", reason: "webpack-runtime" },
  ],
]);

export function isExplicitlyRedistributedPackage(lockPath) {
  return explicitRedistributedPackages.has(lockPath);
}

export function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

export function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid production license input: ${message}`);
  }
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertExactKeys(value, expectedKeys, label) {
  assert(isRecord(value), `${label} must be an object.`);
  const actualKeys = Object.keys(value).sort(compareCodeUnits);
  const sortedExpectedKeys = [...expectedKeys].sort(compareCodeUnits);
  assert(
    JSON.stringify(actualKeys) === JSON.stringify(sortedExpectedKeys),
    `${label} must contain exactly ${sortedExpectedKeys.join(", ")}.`,
  );
}

export function assertReviewedLicenseExpression(expression, label) {
  assert(
    typeof expression === "string" &&
      reviewedLicenseExpressionSet.has(expression),
    `${label} declares ${String(expression)}, which is outside the reviewed permissive license policy (${reviewedLicenseExpressions.join(", ")}).`,
  );
  return expression;
}

export async function readJson(filePath, label) {
  let value;
  try {
    value = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${filePath}`, {
      cause: error,
    });
  }
  assert(
    value && typeof value === "object" && !Array.isArray(value),
    `${label} must be an object.`,
  );
  return value;
}

export function packageNameFromLockPath(lockPath, packageInfo) {
  if (typeof packageInfo.name === "string" && packageInfo.name.length > 0) {
    return packageInfo.name;
  }
  const marker = "node_modules/";
  const markerIndex = lockPath.lastIndexOf(marker);
  assert(markerIndex >= 0, `cannot derive a package name from ${lockPath}.`);
  const packagePath = lockPath.slice(markerIndex + marker.length);
  const segments = packagePath.split("/");
  const name = packagePath.startsWith("@")
    ? segments.slice(0, 2).join("/")
    : segments[0];
  assert(name, `cannot derive a package name from ${lockPath}.`);
  return name;
}

export function installedPackageDirectory(root, lockPath) {
  assert(
    !lockPath.includes("\\") &&
      !lockPath.includes("\0") &&
      lockPath
        .split("/")
        .every(
          (segment) => segment !== "" && segment !== "." && segment !== "..",
        ),
    `unsafe package lock path ${lockPath}.`,
  );
  const nodeModulesRoot = path.resolve(root, "node_modules");
  const candidate = path.resolve(root, ...lockPath.split("/"));
  const relative = path.relative(nodeModulesRoot, candidate);
  assert(
    relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    `package lock path escapes node_modules: ${lockPath}.`,
  );
  return candidate;
}

export function packageManifestEntriesByLockPath(licenseManifest) {
  assert(
    isRecord(licenseManifest) &&
      licenseManifest.schemaVersion === MANIFEST_SCHEMA_VERSION &&
      Array.isArray(licenseManifest.packages),
    `production license manifest must use schema version ${MANIFEST_SCHEMA_VERSION}.`,
  );
  const entries = new Map();
  for (const entry of licenseManifest.packages) {
    assert(
      isRecord(entry) &&
        typeof entry.lockPath === "string" &&
        !entries.has(entry.lockPath),
      "production license manifest package paths must be present and unique.",
    );
    assert(
      Array.isArray(entry.scopeReasons) &&
        entry.scopeReasons.length > 0 &&
        entry.scopeReasons.every(
          (reason) => typeof reason === "string" && reason.length > 0,
        ),
      `production license manifest entry ${entry.lockPath} has no scope reason.`,
    );
    entries.set(entry.lockPath, entry);
  }
  return entries;
}

export async function readContainedRegularSource(root, relativePath, label) {
  assert(isSafeRelativePath(relativePath), `${label} path is unsafe.`);
  const resolvedRoot = path.resolve(root);
  const rootDetails = await lstat(resolvedRoot);
  assert(
    rootDetails.isDirectory() && !rootDetails.isSymbolicLink(),
    `${label} root must be a real directory.`,
  );
  let candidate = resolvedRoot;
  const segments = relativePath.split("/");
  for (const [index, segment] of segments.entries()) {
    candidate = path.join(candidate, segment);
    const details = await lstat(candidate);
    const isLast = index === segments.length - 1;
    assert(
      !details.isSymbolicLink() &&
        (isLast ? details.isFile() : details.isDirectory()),
      `${label} must resolve through real directories to a regular file: ${relativePath}.`,
    );
  }
  const [canonicalRoot, canonicalCandidate] = await Promise.all([
    realpath(resolvedRoot),
    realpath(candidate),
  ]);
  const relative = path.relative(canonicalRoot, canonicalCandidate);
  assert(
    relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    `${label} escapes its expected root: ${relativePath}.`,
  );
  return readFile(candidate);
}

export async function assertContainedRealDirectory(
  root,
  relativePath,
  label,
  { allowMissingLeaf = false } = {},
) {
  assert(isSafeRelativePath(relativePath), `${label} path is unsafe.`);
  const resolvedRoot = path.resolve(root);
  const rootDetails = await lstat(resolvedRoot);
  assert(
    rootDetails.isDirectory() && !rootDetails.isSymbolicLink(),
    `${label} containment root must be a real directory.`,
  );
  const canonicalRoot = await realpath(resolvedRoot);
  let candidate = resolvedRoot;
  const segments = relativePath.split("/");
  for (const [index, segment] of segments.entries()) {
    candidate = path.join(candidate, segment);
    let details;
    try {
      details = await lstat(candidate);
    } catch (error) {
      if (
        allowMissingLeaf &&
        index === segments.length - 1 &&
        error?.code === "ENOENT"
      ) {
        return candidate;
      }
      throw error;
    }
    assert(
      details.isDirectory() && !details.isSymbolicLink(),
      `${label} must resolve through real directories: ${relativePath}.`,
    );
  }
  const canonicalCandidate = await realpath(candidate);
  const relative = path.relative(canonicalRoot, canonicalCandidate);
  assert(
    relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    `${label} resolves outside its containment root: ${relativePath}.`,
  );
  return candidate;
}
