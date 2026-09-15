import { lstat, readFile, realpath } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

export const releaseManifestPath = path.join(
  repositoryRoot,
  "release-manifest.json",
);

const supportedTargetIds = ["darwin-arm64", "darwin-x64", "win32-x64"];
const supportedArtifactKinds = new Set(["dmg", "zip"]);
const releaseArtifactBaseName = "HTML-Writer";
const releaseVersion = "0.2.0-beta.1";
const safeIdentifier = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,}$/;
const safeArtifactBaseName = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const sha256 = /^[0-9a-f]{64}$/;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid release manifest: ${message}`);
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSafeRelativePath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return value.split("/").every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== "..",
  );
}

function isStrictlyBelow(rootPath, candidatePath) {
  const relativePath = path.relative(rootPath, candidatePath);
  return (
    relativePath.length > 0 &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  );
}

function expectedArtifactName(manifest, target, kind) {
  const prefix = `${manifest.product.artifactBaseName}-${manifest.product.version}-${target.platformLabel}-${target.arch}`;
  if (kind === "dmg") {
    return `${prefix}.dmg`;
  }
  return target.platform === "win32" ? `${prefix}-portable.zip` : `${prefix}.zip`;
}

export function validateReleaseManifest(manifest) {
  assert(isObject(manifest), "the document must be an object.");
  assert(manifest.schemaVersion === 1, "schemaVersion must be 1.");
  assert(
    manifest.$schema === "./config/release-manifest.schema.json",
    "$schema must point to config/release-manifest.schema.json.",
  );
  assert(isObject(manifest.product), "product must be an object.");
  assert(
    typeof manifest.product.name === "string" && manifest.product.name.length > 0,
    "product.name is required.",
  );
  assert(
    typeof manifest.product.executableName === "string" &&
      manifest.product.executableName.length > 0,
    "product.executableName is required.",
  );
  assert(
    safeArtifactBaseName.test(manifest.product.artifactBaseName),
    "product.artifactBaseName is not safe.",
  );
  assert(
    manifest.product.artifactBaseName === releaseArtifactBaseName,
    `product.artifactBaseName must be ${releaseArtifactBaseName}.`,
  );
  assert(
    safeIdentifier.test(manifest.product.applicationId),
    "product.applicationId must be a reverse-DNS identifier.",
  );
  assert(semver.test(manifest.product.version), "product.version must be SemVer.");
  assert(
    manifest.product.version === releaseVersion,
    `product.version must be ${releaseVersion}.`,
  );

  assert(Array.isArray(manifest.targets), "targets must be an array.");
  assert(
    manifest.targets.length === supportedTargetIds.length,
    `targets must define exactly ${supportedTargetIds.join(", ")}.`,
  );
  const targetIds = new Set();
  const publicNames = new Set();
  for (const target of manifest.targets) {
    assert(isObject(target), "every target must be an object.");
    assert(supportedTargetIds.includes(target.id), `unsupported target ${target.id}.`);
    assert(!targetIds.has(target.id), `target ${target.id} is duplicated.`);
    targetIds.add(target.id);
    assert(target.id === `${target.platform}-${target.arch}`, `target ${target.id} does not match its platform and architecture.`);
    assert(
      (target.platform === "darwin" && target.platformLabel === "macOS") ||
        (target.platform === "win32" && target.platformLabel === "Windows"),
      `target ${target.id} has an invalid platform label.`,
    );
    const expectedKinds =
      target.platform === "darwin" ? ["dmg", "zip"] : ["zip"];
    assert(
      Array.isArray(target.artifacts) &&
        target.artifacts.length === expectedKinds.length,
      `target ${target.id} must define exactly ${expectedKinds.join(" and ")}.`,
    );
    const targetKinds = new Set();
    for (const artifact of target.artifacts) {
      assert(isObject(artifact), `target ${target.id} contains an invalid artifact.`);
      assert(supportedArtifactKinds.has(artifact.kind), `target ${target.id} has unsupported artifact kind ${artifact.kind}.`);
      assert(!targetKinds.has(artifact.kind), `target ${target.id} duplicates artifact kind ${artifact.kind}.`);
      targetKinds.add(artifact.kind);
      assert(
        artifact.fileName === expectedArtifactName(manifest, target, artifact.kind),
        `artifact ${artifact.fileName} is not the canonical name for ${target.id} ${artifact.kind}.`,
      );
      assert(!publicNames.has(artifact.fileName), `artifact file name ${artifact.fileName} is duplicated.`);
      publicNames.add(artifact.fileName);
    }
    assert(
      expectedKinds.every((kind) => targetKinds.has(kind)),
      `target ${target.id} is missing a canonical artifact kind.`,
    );
    assert(
      target.artifacts.every(
        (artifact, index) => artifact.kind === expectedKinds[index],
      ),
      `target ${target.id} artifacts must use canonical order ${expectedKinds.join(", ")}.`,
    );
  }
  assert(
    supportedTargetIds.every((targetId) => targetIds.has(targetId)),
    "one or more supported targets are missing.",
  );

  assert(Array.isArray(manifest.requiredResources), "requiredResources must be an array.");
  for (const resource of manifest.requiredResources) {
    assert(isObject(resource), "every required resource must be an object.");
    assert(isSafeRelativePath(resource.path), `${resource.path} is not a safe relative path.`);
    assert(resource.kind === "file" || resource.kind === "directory", `${resource.path} has an invalid resource kind.`);
  }

  assert(Array.isArray(manifest.brandAssets), "brandAssets must be an array.");
  const assetIds = new Set();
  for (const asset of manifest.brandAssets) {
    assert(isObject(asset), "every brand asset must be an object.");
    assert(typeof asset.id === "string" && !assetIds.has(asset.id), `brand asset id ${asset.id} is invalid or duplicated.`);
    assetIds.add(asset.id);
    assert(isSafeRelativePath(asset.path), `${asset.path} is not a safe relative path.`);
    assert(["png", "icns", "ico"].includes(asset.format), `${asset.path} has an unsupported format.`);
    assert(sha256.test(asset.sha256), `${asset.path} has an invalid SHA-256 digest.`);
  }
  return manifest;
}

export function loadReleaseManifestSync(manifestPath = releaseManifestPath) {
  return validateReleaseManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
}

export async function loadReleaseManifest(manifestPath = releaseManifestPath) {
  return validateReleaseManifest(JSON.parse(await readFile(manifestPath, "utf8")));
}

export function getReleaseTarget(manifest, targetId) {
  const target = manifest.targets.find((candidate) => candidate.id === targetId);
  if (!target) {
    throw new Error(`Release manifest does not define target ${targetId}.`);
  }
  return target;
}

export function releaseTargetSigningClass(target) {
  if (target.platform === "darwin") {
    return "ad-hoc";
  }
  if (target.platform === "win32") {
    return "unsigned";
  }
  throw new Error(`Target ${target.id} has no supported signing class.`);
}

export function canonicalArtifactName(manifest, targetId, kind) {
  const target = getReleaseTarget(manifest, targetId);
  const artifact = target.artifacts.find((candidate) => candidate.kind === kind);
  if (!artifact) {
    throw new Error(`Target ${targetId} does not define artifact kind ${kind}.`);
  }
  return artifact.fileName;
}

export async function verifyRequiredResources(manifest, root = repositoryRoot) {
  const canonicalRoot = await realpath(root);
  for (const resource of manifest.requiredResources) {
    if (!isSafeRelativePath(resource.path)) {
      throw new Error(
        `Required packaged resource has an unsafe relative path: ${resource.path}`,
      );
    }
    const resourcePath = path.resolve(canonicalRoot, resource.path);
    let details;
    try {
      details = await lstat(resourcePath);
    } catch (error) {
      if (
        error?.code !== "ENOENT" &&
        error?.code !== "ENOTDIR"
      ) {
        throw error;
      }
      throw new Error(`Required packaged resource is missing: ${resource.path}`);
    }
    if (details.isSymbolicLink()) {
      throw new Error(
        `Required packaged resource cannot be a symbolic link: ${resource.path}`,
      );
    }
    const canonicalResourcePath = await realpath(resourcePath);
    if (!isStrictlyBelow(canonicalRoot, canonicalResourcePath)) {
      throw new Error(
        `Required packaged resource is outside the repository root: ${resource.path}`,
      );
    }
    const valid = resource.kind === "file" ? details.isFile() : details.isDirectory();
    if (!valid) {
      throw new Error(`Required packaged resource has the wrong type: ${resource.path}`);
    }
  }
}
