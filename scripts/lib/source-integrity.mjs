import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { sameFileIdentity } from "./file-identity.mjs";

const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const GIT_FILE_MODES = new Set(["100644", "100755"]);
const GENERATED_ROOTS = new Set([
  ".git",
  ".lazyweb",
  ".private-release-receipts",
  ".webpack",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "summer-work-safeguards",
]);
const GENERATED_SUBTREES = new Set(["assets/icon.iconset"]);

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid source integrity snapshot: ${message}`);
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertExactKeys(value, keys, label) {
  assert(isRecord(value), `${label} must be an object.`);
  const actual = Object.keys(value).sort(compareCodeUnits);
  const expected = [...keys].sort(compareCodeUnits);
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} must contain exactly ${expected.join(", ")}.`,
  );
}

function isSafeGitPath(relativePath) {
  return (
    typeof relativePath === "string" &&
    relativePath.length > 0 &&
    relativePath === relativePath.normalize("NFC") &&
    !relativePath.includes("\0") &&
    !relativePath.includes("\\") &&
    !relativePath.startsWith("/") &&
    !relativePath
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  );
}

function objectIdPattern(objectFormat) {
  return objectFormat === "sha1"
    ? /^[a-f0-9]{40}$/
    : /^[a-f0-9]{64}$/;
}

function gitBlobObjectId(bytes, objectFormat) {
  return createHash(objectFormat)
    .update(`blob ${bytes.length}\0`, "utf8")
    .update(bytes)
    .digest("hex");
}

function runGit(repositoryRoot, arguments_, { buffer = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      arguments_,
      {
        cwd: repositoryRoot,
        encoding: buffer ? null : "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `Could not read committed source with git ${arguments_.join(" ")}: ${String(stderr).trim()}`,
              { cause: error },
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function parseGitTreeListing(listingOutput) {
  const listing = Buffer.from(listingOutput);
  const records = listing
    .subarray(0, Math.max(0, listing.length - 1))
    .toString("utf8")
    .split("\0");
  assert(
    Buffer.from(`${records.join("\0")}\0`, "utf8").equals(listing),
    "Git paths must be valid UTF-8.",
  );
  return records.map((record) => {
    const match = /^(\d{6}) ([^ ]+) ([a-f0-9]+)\t([\s\S]+)$/.exec(record);
    assert(match, "git ls-tree returned a malformed record.");
    const [, mode, type, objectId, relativePath] = match;
    assert(type === "blob", `tracked ${relativePath} is not a regular blob.`);
    assert(
      GIT_FILE_MODES.has(mode),
      `tracked ${relativePath} uses unsupported mode ${mode}.`,
    );
    assert(isSafeGitPath(relativePath), `tracked path ${relativePath} is unsafe.`);
    return { mode, objectId, relativePath };
  });
}

export function validateSourceIntegrityManifest(value) {
  assertExactKeys(
    value,
    ["commit", "files", "objectFormat", "schemaVersion", "tree"],
    "document",
  );
  assert(value.schemaVersion === 1, "schemaVersion must be 1.");
  assert(
    value.objectFormat === "sha1" || value.objectFormat === "sha256",
    "objectFormat must be sha1 or sha256.",
  );
  const expectedObjectId = objectIdPattern(value.objectFormat);
  assert(
    expectedObjectId.test(value.commit),
    "commit must be a full lowercase Git object ID.",
  );
  assert(
    expectedObjectId.test(value.tree),
    "tree must be a full lowercase Git object ID.",
  );
  assert(Array.isArray(value.files) && value.files.length > 0, "files cannot be empty.");
  let previousPath;
  const files = value.files.map((file, index) => {
    const label = `files[${index}]`;
    assertExactKeys(
      file,
      ["mode", "objectId", "relativePath", "sha256", "sizeBytes"],
      label,
    );
    assert(isSafeGitPath(file.relativePath), `${label}.relativePath is unsafe.`);
    assert(
      previousPath === undefined ||
        compareCodeUnits(previousPath, file.relativePath) < 0,
      "files must be uniquely sorted by relativePath.",
    );
    assert(GIT_FILE_MODES.has(file.mode), `${label}.mode is unsupported.`);
    assert(
      expectedObjectId.test(file.objectId),
      `${label}.objectId is invalid.`,
    );
    assert(
      Number.isSafeInteger(file.sizeBytes) && file.sizeBytes >= 0,
      `${label}.sizeBytes must be a non-negative safe integer.`,
    );
    assert(DIGEST_PATTERN.test(file.sha256), `${label}.sha256 is invalid.`);
    previousPath = file.relativePath;
    return {
      relativePath: file.relativePath,
      mode: file.mode,
      objectId: file.objectId,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    };
  });
  return {
    schemaVersion: 1,
    objectFormat: value.objectFormat,
    commit: value.commit,
    tree: value.tree,
    files,
  };
}

export function serializeSourceIntegrityManifest(value) {
  return Buffer.from(
    `${JSON.stringify(validateSourceIntegrityManifest(value), null, 2)}\n`,
    "utf8",
  );
}

export async function captureSourceIntegrityManifest({
  repositoryRoot,
  commit,
}) {
  const canonicalRoot = await realpath(repositoryRoot);
  const [objectFormatOutput, commitOutput] = await Promise.all([
    runGit(canonicalRoot, ["rev-parse", "--show-object-format"]),
    runGit(canonicalRoot, ["rev-parse", "--verify", `${commit}^{commit}`]),
  ]);
  const objectFormat = String(objectFormatOutput).trim();
  const resolvedCommit = String(commitOutput).trim();
  const [treeOutput, listingOutput] = await Promise.all([
    runGit(canonicalRoot, ["rev-parse", `${resolvedCommit}^{tree}`]),
    runGit(canonicalRoot, [
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      resolvedCommit,
    ], { buffer: true }),
  ]);
  const files = [];
  for (const { mode, objectId, relativePath } of parseGitTreeListing(
    listingOutput,
  )) {
    const bytes = Buffer.from(
      await runGit(canonicalRoot, ["cat-file", "blob", objectId], {
        buffer: true,
      }),
    );
    assert(
      gitBlobObjectId(bytes, objectFormat) === objectId,
      `tracked ${relativePath} does not match Git object ${objectId}.`,
    );
    files.push({
      relativePath,
      mode,
      objectId,
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  files.sort((left, right) =>
    compareCodeUnits(left.relativePath, right.relativePath),
  );
  return validateSourceIntegrityManifest({
    schemaVersion: 1,
    objectFormat,
    commit: resolvedCommit,
    tree: String(treeOutput).trim(),
    files,
  });
}

async function readStableTrackedFile(filePath, relativePath) {
  const canonicalPath = await realpath(filePath).catch(() => undefined);
  assert(
    canonicalPath === filePath,
    `${relativePath} resolves through a symbolic link or is missing.`,
  );
  const beforeOpen = await lstat(filePath, { bigint: true });
  assert(
    beforeOpen.isFile() && !beforeOpen.isSymbolicLink(),
    `${relativePath} must be a regular file.`,
  );
  const handle = await open(filePath, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    const afterOpen = await lstat(filePath, { bigint: true });
    assert(
      sameFileIdentity(beforeOpen, opened) &&
        sameFileIdentity(opened, afterOpen),
      `${relativePath} changed while it was opened.`,
    );
    const bytes = await readFile(handle);
    const afterRead = await handle.stat({ bigint: true });
    const afterReadPath = await lstat(filePath, { bigint: true });
    assert(
      sameFileIdentity(opened, afterRead) &&
        sameFileIdentity(afterRead, afterReadPath),
      `${relativePath} changed while it was read.`,
    );
    return { bytes, details: opened };
  } finally {
    await handle.close();
  }
}

async function assertNoUnexpectedBuildInputs(repositoryRoot, files) {
  const trackedFiles = new Set(files.map((file) => file.relativePath));
  const trackedDirectories = new Set();
  for (const relativePath of trackedFiles) {
    const segments = relativePath.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      trackedDirectories.add(segments.slice(0, index).join("/"));
    }
  }

  async function inspectDirectory(relativeDirectory = "") {
    const directoryPath = relativeDirectory
      ? path.join(repositoryRoot, ...relativeDirectory.split("/"))
      : repositoryRoot;
    const entries = await readdir(directoryPath, { withFileTypes: true });
    entries.sort((left, right) => compareCodeUnits(left.name, right.name));
    for (const entry of entries) {
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      const topLevelName = relativePath.split("/", 1)[0];
      if (
        GENERATED_ROOTS.has(topLevelName) ||
        GENERATED_SUBTREES.has(relativePath) ||
        entry.name === ".DS_Store" ||
        entry.name.endsWith(".log")
      ) {
        continue;
      }
      if (trackedFiles.has(relativePath)) {
        continue;
      }
      assert(
        trackedDirectories.has(relativePath) && entry.isDirectory(),
        `unexpected build input ${relativePath} is not present in the captured Git tree.`,
      );
      await inspectDirectory(relativePath);
    }
  }

  await inspectDirectory();
}

export async function verifySourceIntegrityManifest({
  manifest,
  repositoryRoot,
  expectedManifestSha256,
  expectedCommit,
}) {
  assert(
    DIGEST_PATTERN.test(expectedManifestSha256),
    "expected snapshot digest is invalid.",
  );
  const normalized = validateSourceIntegrityManifest(manifest);
  const bytes = serializeSourceIntegrityManifest(normalized);
  const manifestSha256 = createHash("sha256").update(bytes).digest("hex");
  assert(
    manifestSha256 === expectedManifestSha256,
    "snapshot digest differs from the pre-install identity.",
  );
  assert(
    normalized.commit === expectedCommit,
    "source commit differs from the expected immutable commit.",
  );
  const canonicalRoot = await realpath(repositoryRoot);
  const [commitOutput, treeOutput, listingOutput] = await Promise.all([
    runGit(canonicalRoot, [
      "rev-parse",
      "--verify",
      `${normalized.commit}^{commit}`,
    ]),
    runGit(canonicalRoot, ["rev-parse", `${normalized.commit}^{tree}`]),
    runGit(
      canonicalRoot,
      ["ls-tree", "-r", "-z", "--full-tree", normalized.commit],
      { buffer: true },
    ),
  ]);
  assert(
    String(commitOutput).trim() === normalized.commit &&
      String(treeOutput).trim() === normalized.tree,
    "source commit or tree differs from the captured Git objects.",
  );
  const gitEntries = parseGitTreeListing(listingOutput).sort((left, right) =>
    compareCodeUnits(left.relativePath, right.relativePath),
  );
  assert(
    gitEntries.length === normalized.files.length &&
      gitEntries.every((entry, index) => {
        const file = normalized.files[index];
        return (
          entry.relativePath === file.relativePath &&
          entry.mode === file.mode &&
          entry.objectId === file.objectId
        );
      }),
    "snapshot file set differs from the captured Git tree.",
  );
  await assertNoUnexpectedBuildInputs(canonicalRoot, normalized.files);
  for (const file of normalized.files) {
    const filePath = path.join(canonicalRoot, ...file.relativePath.split("/"));
    const { bytes: fileBytes, details } = await readStableTrackedFile(
      filePath,
      file.relativePath,
    );
    assert(
      fileBytes.length === file.sizeBytes &&
        createHash("sha256").update(fileBytes).digest("hex") === file.sha256 &&
        gitBlobObjectId(fileBytes, normalized.objectFormat) === file.objectId,
      `${file.relativePath} differs from the captured Git object.`,
    );
    if (process.platform !== "win32") {
      const executable = Number(details.mode & 0o111n) !== 0;
      assert(
        executable === (file.mode === "100755"),
        `${file.relativePath} executable mode differs from the captured Git object.`,
      );
    }
  }
  return {
    commit: normalized.commit,
    tree: normalized.tree,
    integrityManifestSha256: manifestSha256,
  };
}

export async function loadAndVerifySourceIntegrityManifest({
  manifestPath,
  repositoryRoot,
  expectedManifestSha256,
  expectedCommit,
}) {
  const bytes = await readFile(manifestPath);
  const manifest = JSON.parse(bytes.toString("utf8"));
  assert(
    bytes.equals(serializeSourceIntegrityManifest(manifest)),
    "snapshot file does not use canonical serialized bytes.",
  );
  const source = await verifySourceIntegrityManifest({
    manifest,
    repositoryRoot,
    expectedManifestSha256,
    expectedCommit,
  });
  return { manifest: validateSourceIntegrityManifest(manifest), source };
}
