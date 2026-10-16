import { createHash } from "node:crypto";
import {
  lstat,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
} from "node:fs/promises";
import path from "node:path";

import { sameFileIdentity } from "./file-identity.mjs";
import { isSafeRelativePath } from "./release-manifest.mjs";

export const NATIVE_APPLICATION_TREE_SCHEMA =
  "https://raw.githubusercontent.com/sicxz/html-writer/v0.2.0-beta.1/config/native-application-tree.schema.json";
export const NATIVE_BUILD_PROOF_SCHEMA =
  "https://raw.githubusercontent.com/sicxz/html-writer/v0.2.0-beta.1/config/native-build-proof.schema.json";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const TARGET_ID_PATTERN = /^(?:darwin-(?:arm64|x64)|win32-x64)$/;
const COMPILATION_PROOF_FILE_PATTERN =
  /^html-writer-compilation-proof-([a-f0-9]{64})\.json$/;
const CANONICAL_PRODUCT = Object.freeze({
  name: "HTML Writer",
  executableName: "HTML Writer",
  applicationId: "io.github.sicxz.htmlwriter",
  version: "0.2.0-beta.1",
});

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid native build proof: ${message}`);
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertExactKeys(value, expectedKeys, label) {
  assert(isRecord(value), `${label} must be an object.`);
  const actual = Object.keys(value).sort(compareCodeUnits);
  const expected = [...expectedKeys].sort(compareCodeUnits);
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} must contain exactly ${expected.join(", ")}.`,
  );
}

function normalizedTarget(target) {
  assert(isRecord(target), "target must be an object.");
  const normalized = {
    id: target.id,
    platform: target.platform,
    arch: target.arch,
  };
  assert(
    TARGET_ID_PATTERN.test(normalized.id),
    `target ID ${String(normalized.id)} is not canonical.`,
  );
  assert(
    normalized.id === `${normalized.platform}-${normalized.arch}`,
    "target ID does not match its platform and architecture.",
  );
  return normalized;
}

function normalizedSource(source) {
  assert(isRecord(source), "source identity must be an object.");
  assertExactKeys(
    source,
    [
      "commit",
      "integrityManifestFileName",
      "integrityManifestSha256",
      "integrityManifestSizeBytes",
      "tree",
    ],
    "source identity",
  );
  const normalized = {
    commit: source.commit,
    tree: source.tree,
    integrityManifestFileName: source.integrityManifestFileName,
    integrityManifestSizeBytes: source.integrityManifestSizeBytes,
    integrityManifestSha256: source.integrityManifestSha256,
  };
  assert(
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(normalized.commit),
    "source commit must be a full lowercase Git object ID.",
  );
  assert(
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(normalized.tree),
    "source tree must be a full lowercase Git object ID.",
  );
  assert(
    /^win32-x64\.source-integrity\.json$|^darwin-(?:arm64|x64)\.source-integrity\.json$/.test(
      normalized.integrityManifestFileName,
    ),
    "source integrity manifest filename must be canonical.",
  );
  assert(
    Number.isSafeInteger(normalized.integrityManifestSizeBytes) &&
      normalized.integrityManifestSizeBytes > 0,
    "source integrity manifest size must be positive.",
  );
  assert(
    SHA256_PATTERN.test(normalized.integrityManifestSha256),
    "source integrity manifest digest must be a lowercase SHA-256 digest.",
  );
  return normalized;
}

function normalizedProduct(product) {
  assert(isRecord(product), "product identity must be an object.");
  const normalized = {
    name: product.name,
    executableName: product.executableName,
    applicationId: product.applicationId,
    version: product.version,
  };
  for (const [name, value] of Object.entries(normalized)) {
    assert(
      typeof value === "string" &&
        value.length > 0 &&
        !value.includes("\0"),
      `product ${name} must be a non-empty string.`,
    );
  }
  return normalized;
}

function assertSameJson(actual, expected, message) {
  assert(JSON.stringify(actual) === JSON.stringify(expected), message);
}

function canonicalJsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function sameNativeFileIdentity(left, right) {
  return (
    sameFileIdentity(left, right) &&
    left.mode === right.mode &&
    left.ctimeNs === right.ctimeNs
  );
}

async function hashOpenedRegularFile(filePath, beforeOpen) {
  const handle = await open(filePath, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    const afterOpen = await lstat(filePath, { bigint: true });
    assert(
      opened.isFile() &&
        !opened.isSymbolicLink() &&
        sameNativeFileIdentity(beforeOpen, opened) &&
        sameNativeFileIdentity(opened, afterOpen),
      `native application file changed while it was opened: ${filePath}.`,
    );
    assert(
      opened.size <= BigInt(Number.MAX_SAFE_INTEGER),
      `native application file is too large to prove: ${filePath}.`,
    );
    const digest = createHash("sha256");
    await new Promise((resolve, reject) => {
      const input = handle.createReadStream({ autoClose: false });
      input.once("error", reject);
      input.on("data", (chunk) => digest.update(chunk));
      input.once("end", resolve);
    });
    const afterRead = await handle.stat({ bigint: true });
    const afterReadPath = await lstat(filePath, { bigint: true });
    assert(
      sameNativeFileIdentity(opened, afterRead) &&
        sameNativeFileIdentity(afterRead, afterReadPath),
      `native application file changed while it was hashed: ${filePath}.`,
    );
    return {
      sizeBytes: Number(opened.size),
      sha256: digest.digest("hex"),
    };
  } finally {
    await handle.close();
  }
}

function normalizedMode(details, platform) {
  // POSIX permission bits are security-relevant on macOS. Windows ZIP
  // extraction does not preserve POSIX modes, so the canonical value there is
  // deliberately null and only file type/content are compared.
  return platform === "darwin" ? Number(details.mode & 0o777n) : null;
}

function validateSymlinkTarget(relativePath, target) {
  assert(
    typeof target === "string" &&
      target.length > 0 &&
      !target.includes("\0") &&
      !target.includes("\\") &&
      !path.posix.isAbsolute(target),
    `symbolic link ${relativePath} has an unsafe target.`,
  );
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(relativePath), target),
  );
  assert(
    isSafeRelativePath(resolved),
    `symbolic link ${relativePath} escapes the packaged application tree.`,
  );
}

async function collectTreeEntries(root, platform) {
  const entries = [];
  const canonicalRoot = await realpath(root);

  async function visit(directory, relativeDirectory = "") {
    const beforeRead = await lstat(directory, { bigint: true });
    assert(
      beforeRead.isDirectory() && !beforeRead.isSymbolicLink(),
      `native application directory is not a real directory: ${directory}.`,
    );
    const names = (await readdir(directory)).sort(compareCodeUnits);
    for (const name of names) {
      assert(
        typeof name === "string" &&
          name.length > 0 &&
          name === path.basename(name) &&
          name.normalize("NFC") === name &&
          !name.includes("\0"),
        `native application tree contains an unsafe entry name: ${String(name)}.`,
      );
      const relativePath = path.posix.join(relativeDirectory, name);
      assert(
        isSafeRelativePath(relativePath),
        `native application tree contains an unsafe path: ${relativePath}.`,
      );
      const candidate = path.join(directory, name);
      const details = await lstat(candidate, { bigint: true });
      if (details.isSymbolicLink()) {
        const target = await readlink(candidate);
        const afterRead = await lstat(candidate, { bigint: true });
        assert(
          sameNativeFileIdentity(details, afterRead),
          `native application symbolic link changed while read: ${relativePath}.`,
        );
        validateSymlinkTarget(relativePath, target);
        const canonicalTarget = await realpath(candidate);
        const targetRelative = path.relative(canonicalRoot, canonicalTarget);
        assert(
          targetRelative.length > 0 &&
            targetRelative !== ".." &&
            !targetRelative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(targetRelative),
          `symbolic link ${relativePath} resolves outside the packaged application tree.`,
        );
        entries.push({ relativePath, type: "symlink", target });
        continue;
      }
      if (details.isDirectory()) {
        entries.push({
          relativePath,
          type: "directory",
          mode: normalizedMode(details, platform),
        });
        await visit(candidate, relativePath);
        continue;
      }
      assert(
        details.isFile(),
        `native application tree contains a special file: ${relativePath}.`,
      );
      entries.push({
        relativePath,
        type: "file",
        mode: normalizedMode(details, platform),
        ...(await hashOpenedRegularFile(candidate, details)),
      });
    }
    const afterRead = await lstat(directory, { bigint: true });
    assert(
      sameNativeFileIdentity(beforeRead, afterRead),
      `native application directory changed while enumerated: ${directory}.`,
    );
  }

  await visit(root);
  return entries.sort((left, right) =>
    compareCodeUnits(left.relativePath, right.relativePath),
  );
}

function validateEntry(entry, index, platform, previousPath) {
  const label = `entries[${index}]`;
  assert(isRecord(entry), `${label} must be an object.`);
  assert(
    isSafeRelativePath(entry.relativePath) &&
      entry.relativePath.normalize("NFC") === entry.relativePath,
    `${label}.relativePath must be a canonical safe relative path.`,
  );
  assert(
    previousPath === undefined ||
      compareCodeUnits(previousPath, entry.relativePath) < 0,
    "entries must be uniquely sorted by relativePath.",
  );
  if (entry.type === "symlink") {
    assertExactKeys(entry, ["relativePath", "target", "type"], label);
    validateSymlinkTarget(entry.relativePath, entry.target);
    return entry.relativePath;
  }
  if (entry.type === "directory") {
    assertExactKeys(entry, ["mode", "relativePath", "type"], label);
  } else {
    assert(entry.type === "file", `${label}.type is unsupported.`);
    assertExactKeys(
      entry,
      ["mode", "relativePath", "sha256", "sizeBytes", "type"],
      label,
    );
    assert(
      Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes >= 0,
      `${label}.sizeBytes must be a non-negative safe integer.`,
    );
    assert(
      SHA256_PATTERN.test(entry.sha256),
      `${label}.sha256 must be a lowercase SHA-256 digest.`,
    );
  }
  if (platform === "darwin") {
    assert(
      Number.isInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o777,
      `${label}.mode must contain exact macOS permission bits.`,
    );
  } else {
    assert(
      entry.mode === null,
      `${label}.mode must be null for normalized Windows ZIP extraction.`,
    );
  }
  return entry.relativePath;
}

export function validateNativeApplicationTree(value, options = {}) {
  assertExactKeys(
    value,
    [
      "$schema",
      "applicationRootMode",
      "applicationRootName",
      "entries",
      "product",
      "schemaVersion",
      "target",
    ],
    "native application tree",
  );
  assert(
    value.$schema === NATIVE_APPLICATION_TREE_SCHEMA,
    "native application tree $schema is not canonical.",
  );
  assert(
    value.schemaVersion === 1,
    "native application tree schemaVersion must be 1.",
  );
  const target = normalizedTarget(value.target);
  const product = normalizedProduct(value.product);
  assertSameJson(
    product,
    CANONICAL_PRODUCT,
    "native application tree product identity is not canonical for this schema.",
  );
  assertExactKeys(value.target, ["arch", "id", "platform"], "tree target");
  assertExactKeys(
    value.product,
    ["applicationId", "executableName", "name", "version"],
    "tree product",
  );
  const expectedRootName =
    target.platform === "darwin" ? `${product.name}.app` : ".";
  assert(
    value.applicationRootName === expectedRootName,
    `applicationRootName must be ${expectedRootName}.`,
  );
  if (target.platform === "darwin") {
    assert(
      Number.isInteger(value.applicationRootMode) &&
        value.applicationRootMode >= 0 &&
        value.applicationRootMode <= 0o777,
      "applicationRootMode must contain exact macOS permission bits.",
    );
  } else {
    assert(
      value.applicationRootMode === null,
      "applicationRootMode must be null for normalized Windows ZIP extraction.",
    );
  }
  assert(
    Array.isArray(value.entries) && value.entries.length > 0,
    "native application tree entries cannot be empty.",
  );
  let previousPath;
  for (const [index, entry] of value.entries.entries()) {
    previousPath = validateEntry(entry, index, target.platform, previousPath);
  }
  if (options.expectedTarget) {
    assertSameJson(
      target,
      normalizedTarget(options.expectedTarget),
      "native application tree target differs from the requested release target.",
    );
  }
  if (options.expectedProduct) {
    assertSameJson(
      product,
      normalizedProduct(options.expectedProduct),
      "native application tree product differs from the release manifest.",
    );
  }
  return value;
}

export async function captureNativeApplicationTree({
  applicationRoot,
  target,
  product,
}) {
  assert(
    typeof applicationRoot === "string" &&
      path.isAbsolute(applicationRoot) &&
      !applicationRoot.includes("\0"),
    "application root must be an absolute path.",
  );
  const normalizedReleaseTarget = normalizedTarget(target);
  const normalizedReleaseProduct = normalizedProduct(product);
  const expectedRootName =
    normalizedReleaseTarget.platform === "darwin"
      ? `${normalizedReleaseProduct.name}.app`
      : ".";
  if (normalizedReleaseTarget.platform === "darwin") {
    assert(
      path.basename(applicationRoot) === expectedRootName,
      `macOS application root must be named ${expectedRootName}.`,
    );
  }
  const rootDetails = await lstat(applicationRoot, { bigint: true });
  assert(
    rootDetails.isDirectory() && !rootDetails.isSymbolicLink(),
    "application root must be a real directory.",
  );
  const entries = await collectTreeEntries(
    applicationRoot,
    normalizedReleaseTarget.platform,
  );
  const afterCapture = await lstat(applicationRoot, { bigint: true });
  assert(
    sameNativeFileIdentity(rootDetails, afterCapture),
    "application root changed while its native tree was captured.",
  );
  return validateNativeApplicationTree({
    $schema: NATIVE_APPLICATION_TREE_SCHEMA,
    schemaVersion: 1,
    target: normalizedReleaseTarget,
    product: normalizedReleaseProduct,
    applicationRootName: expectedRootName,
    applicationRootMode: normalizedMode(
      rootDetails,
      normalizedReleaseTarget.platform,
    ),
    entries,
  });
}

export function serializeNativeApplicationTree(value) {
  return canonicalJsonBytes(validateNativeApplicationTree(value));
}

export async function assertNativeApplicationTree({
  applicationRoot,
  target,
  product,
  expected,
}) {
  validateNativeApplicationTree(expected, {
    expectedTarget: target,
    expectedProduct: product,
  });
  const actual = await captureNativeApplicationTree({
    applicationRoot,
    target,
    product,
  });
  assertSameJson(
    actual,
    expected,
    "native application tree differs from the post-package compiler/native proof.",
  );
}

export function nativeTreeManifestFileName(targetId) {
  assert(
    TARGET_ID_PATTERN.test(targetId),
    "a canonical target is required for the native-tree filename.",
  );
  return `${targetId}.native-application-tree.json`;
}

export function createNativeTreeManifestRecord(targetId, bytes) {
  assert(Buffer.isBuffer(bytes), "native application tree bytes are required.");
  return {
    fileName: nativeTreeManifestFileName(targetId),
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function validateAssetRecords(records, label, { carriers = false } = {}) {
  assert(Array.isArray(records), `${label} must be an array.`);
  const seen = new Set();
  let previous;
  for (const [index, record] of records.entries()) {
    const recordLabel = `${label}[${index}]`;
    assertExactKeys(
      record,
      ["relativePath", "sha256", "sizeBytes"],
      recordLabel,
    );
    assert(
      isSafeRelativePath(record.relativePath),
      `${recordLabel}.relativePath must be safe.`,
    );
    assert(
      Number.isSafeInteger(record.sizeBytes) && record.sizeBytes >= 0,
      `${recordLabel}.sizeBytes must be a non-negative safe integer.`,
    );
    assert(
      SHA256_PATTERN.test(record.sha256),
      `${recordLabel}.sha256 must be a lowercase SHA-256 digest.`,
    );
    assert(
      !seen.has(record.relativePath) &&
        (previous === undefined ||
          compareCodeUnits(previous, record.relativePath) < 0),
      `${label} must be uniquely sorted by relativePath.`,
    );
    if (carriers) {
      const match = COMPILATION_PROOF_FILE_PATTERN.exec(
        path.posix.basename(record.relativePath),
      );
      assert(
        match?.[1] === record.sha256,
        `${recordLabel} must use the canonical compiler-proof filename for its serialized bytes.`,
      );
    }
    seen.add(record.relativePath);
    previous = record.relativePath;
  }
  assert(records.length > 0, `${label} cannot be empty.`);
  return records;
}

export function validateNativeBuildProof(value, options = {}) {
  assertExactKeys(
    value,
    [
      "$schema",
      "compiler",
      "nativeApplicationTree",
      "schemaVersion",
      "source",
      "target",
    ],
    "build proof",
  );
  assert(
    value.$schema === NATIVE_BUILD_PROOF_SCHEMA,
    "build proof $schema is not canonical.",
  );
  assert(value.schemaVersion === 1, "build proof schemaVersion must be 1.");
  const target = normalizedTarget(value.target);
  const source = normalizedSource(value.source);
  assert(
    source.integrityManifestFileName === `${target.id}.source-integrity.json`,
    "source integrity manifest filename differs from the build target.",
  );
  assertExactKeys(value.target, ["arch", "id", "platform"], "build target");
  assertExactKeys(
    value.compiler,
    ["assets", "carriers", "schemaVersion"],
    "build compiler proof",
  );
  assert(
    value.compiler.schemaVersion === 1,
    "build compiler proof schemaVersion must be 1.",
  );
  validateAssetRecords(value.compiler.assets, "build compiler assets");
  validateAssetRecords(value.compiler.carriers, "build compiler carriers", {
    carriers: true,
  });
  assertExactKeys(
    value.nativeApplicationTree,
    ["fileName", "sha256", "sizeBytes"],
    "native application tree record",
  );
  assert(
    value.nativeApplicationTree.fileName ===
      nativeTreeManifestFileName(target.id),
    "native application tree record has a non-canonical filename.",
  );
  assert(
    Number.isSafeInteger(value.nativeApplicationTree.sizeBytes) &&
      value.nativeApplicationTree.sizeBytes > 0,
    "native application tree record sizeBytes must be positive.",
  );
  assert(
    SHA256_PATTERN.test(value.nativeApplicationTree.sha256),
    "native application tree record sha256 is invalid.",
  );
  if (options.expectedTarget) {
    assertSameJson(
      target,
      normalizedTarget(options.expectedTarget),
      "build proof target differs from the requested release target.",
    );
  }
  if (options.expectedSourceCommit) {
    assert(
      source.commit === options.expectedSourceCommit,
      "build proof source commit differs from the expected immutable commit.",
    );
  }
  if (options.expectedSourceIntegritySha256) {
    assert(
      source.integrityManifestSha256 ===
        options.expectedSourceIntegritySha256,
      "build proof source integrity digest differs from the immutable snapshot.",
    );
  }
  return value;
}

export function createNativeBuildProof({ target, source, compiler, treeRecord }) {
  const normalizedReleaseTarget = normalizedTarget(target);
  return validateNativeBuildProof({
    $schema: NATIVE_BUILD_PROOF_SCHEMA,
    schemaVersion: 1,
    target: normalizedReleaseTarget,
    source: normalizedSource(source),
    compiler: {
      schemaVersion: compiler.schemaVersion,
      assets: [...compiler.assets],
      carriers: [...compiler.carriers],
    },
    nativeApplicationTree: { ...treeRecord },
  });
}

export function serializeNativeBuildProof(value) {
  return canonicalJsonBytes(validateNativeBuildProof(value));
}

async function readStableRegularFile(filePath, label) {
  const beforeOpen = await lstat(filePath, { bigint: true });
  assert(
    beforeOpen.isFile() && !beforeOpen.isSymbolicLink(),
    `${label} must be a regular file.`,
  );
  const handle = await open(filePath, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    const afterOpen = await lstat(filePath, { bigint: true });
    assert(
      sameNativeFileIdentity(beforeOpen, opened) &&
        sameNativeFileIdentity(opened, afterOpen),
      `${label} changed while opened.`,
    );
    const bytes = await readFile(handle);
    const afterRead = await handle.stat({ bigint: true });
    const afterReadPath = await lstat(filePath, { bigint: true });
    assert(
      sameNativeFileIdentity(opened, afterRead) &&
        sameNativeFileIdentity(afterRead, afterReadPath),
      `${label} changed while read.`,
    );
    return bytes;
  } finally {
    await handle.close();
  }
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`Invalid native build proof: ${label} is not valid JSON.`, {
      cause: error,
    });
  }
}

async function assertContainedProofPath(confinementRoot, filePath, label) {
  const [canonicalRoot, canonicalFile] = await Promise.all([
    realpath(confinementRoot),
    realpath(filePath),
  ]);
  const relative = path.relative(canonicalRoot, canonicalFile);
  assert(
    relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    `${label} escapes its confined proof directory.`,
  );
}

export async function loadNativeBuildProofFile({
  buildProofPath,
  buildProofSha256,
  expectedTarget,
  expectedSourceCommit,
  expectedSourceIntegritySha256,
  confinementRoot = path.dirname(buildProofPath),
}) {
  assert(
    typeof buildProofPath === "string" && path.isAbsolute(buildProofPath),
    "build proof path must be absolute.",
  );
  assert(
    typeof confinementRoot === "string" && path.isAbsolute(confinementRoot),
    "proof confinement root must be absolute.",
  );
  assert(
    SHA256_PATTERN.test(buildProofSha256),
    "build proof needs an immutable expected SHA-256 digest.",
  );
  await assertContainedProofPath(
    confinementRoot,
    buildProofPath,
    "build proof file",
  );
  const buildProofBytes = await readStableRegularFile(
    buildProofPath,
    "build proof file",
  );
  assert(
    createHash("sha256").update(buildProofBytes).digest("hex") ===
      buildProofSha256,
    "build proof differs from its immutable workflow artifact identity.",
  );
  const buildProof = validateNativeBuildProof(
    parseJson(buildProofBytes, "build proof file"),
    {
      expectedTarget,
      expectedSourceCommit,
      expectedSourceIntegritySha256,
    },
  );
  assert(
    buildProofBytes.equals(serializeNativeBuildProof(buildProof)),
    "build proof file does not use canonical serialized bytes.",
  );
  await assertContainedProofPath(
    confinementRoot,
    buildProofPath,
    "build proof file",
  );
  return buildProof;
}

export async function loadNativeBuildProofFiles({
  buildProofPath,
  buildProofSha256,
  nativeTreePath,
  nativeTreeSha256,
  expectedTarget,
  expectedProduct,
  expectedSourceCommit,
  expectedSourceIntegritySha256,
  confinementRoot = path.dirname(buildProofPath),
}) {
  assert(
    typeof nativeTreePath === "string" && path.isAbsolute(nativeTreePath),
    "native-tree path must be absolute.",
  );
  assert(
    typeof confinementRoot === "string" && path.isAbsolute(confinementRoot),
    "proof confinement root must be absolute.",
  );
  assert(
    SHA256_PATTERN.test(nativeTreeSha256),
    "native-tree proof needs an immutable expected SHA-256 digest.",
  );
  assert(
    path.dirname(buildProofPath) === path.dirname(nativeTreePath),
    "build proof and native-tree sidecar must share one confined directory.",
  );
  const buildProof = await loadNativeBuildProofFile({
    buildProofPath,
    buildProofSha256,
    expectedTarget,
    expectedSourceCommit,
    expectedSourceIntegritySha256,
    confinementRoot,
  });
  await assertContainedProofPath(
    confinementRoot,
    nativeTreePath,
    "native-tree sidecar",
  );
  assert(
    path.basename(nativeTreePath) === buildProof.nativeApplicationTree.fileName,
    "native-tree sidecar does not use its canonical native-tree filename.",
  );
  assert(
    nativeTreeSha256 === buildProof.nativeApplicationTree.sha256,
    "native-tree digest differs from the compiler/native build proof.",
  );
  const nativeTreeBytes = await readStableRegularFile(
    nativeTreePath,
    "native-tree sidecar",
  );
  assert(
    nativeTreeBytes.length === buildProof.nativeApplicationTree.sizeBytes,
    "native-tree sidecar size differs from the compiler/native build proof.",
  );
  assert(
    createHash("sha256").update(nativeTreeBytes).digest("hex") ===
      nativeTreeSha256,
    "native-tree sidecar digest differs from its immutable workflow artifact identity.",
  );
  const nativeTreeManifest = validateNativeApplicationTree(
    parseJson(nativeTreeBytes, "native-tree sidecar"),
    { expectedTarget, expectedProduct },
  );
  assert(
    nativeTreeBytes.equals(
      serializeNativeApplicationTree(nativeTreeManifest),
    ),
    "native-tree sidecar does not use canonical serialized bytes.",
  );
  await Promise.all([
    assertContainedProofPath(confinementRoot, buildProofPath, "build proof file"),
    assertContainedProofPath(confinementRoot, nativeTreePath, "native-tree sidecar"),
  ]);
  return { buildProof, nativeTreeManifest };
}
