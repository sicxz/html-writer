import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { extractFile, listPackage, statFile } from "@electron/asar";
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";

import { sha256File } from "./file-identity.mjs";
import { repositoryRoot } from "./release-manifest.mjs";
import {
  assertContainedRealDirectory,
  isWebpackCompilationProofPath,
} from "../production-licenses.mjs";

const EXPECTED_FUSE_WIRE = "010011001";
const ACTIVE_RUNTIME_ARCHIVE_PATH = /\.(?:cjs|mjs|js|html?|node|wasm)$/i;
const SOURCE_MAP_ARCHIVE_PATH = /\.map$/i;
const WEBPACK_ARCHIVE_PREFIX = "/.webpack/";
const UNSAFE_WINDOWS_ASAR_SEGMENT = /[<>:"|?*\u0000-\u001f]/u;
const RESERVED_WINDOWS_ASAR_BASENAME =
  /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$|clock\$)$/u;

function isSafeWindowsAsarSegment(segment) {
  if (UNSAFE_WINDOWS_ASAR_SEGMENT.test(segment) || /[ .]$/u.test(segment)) {
    return false;
  }
  const baseName = segment
    .split(".", 1)[0]
    .replace(/[ .]+$/u, "")
    .normalize("NFC")
    .toLowerCase();
  return !RESERVED_WINDOWS_ASAR_BASENAME.test(baseName);
}

function safeProductionLicenseRelativePath(filePath) {
  const prefix = "third_party/licenses/";
  assert(
    typeof filePath === "string" &&
      filePath.startsWith(prefix) &&
      !filePath.includes("\\") &&
      !filePath.includes("\0"),
    `The production license manifest contains an unsafe path: ${String(filePath)}.`,
  );
  const relativePath = filePath.slice(prefix.length);
  assert(
    relativePath.length > 0 &&
      relativePath
        .split("/")
        .every(
          (segment) => segment !== "" && segment !== "." && segment !== "..",
        ),
    `The production license manifest contains an unsafe path: ${filePath}.`,
  );
  return relativePath;
}

async function listRegularResourceFiles(root, relativeDirectory = "") {
  const files = [];
  const directory = path.join(
    root,
    ...relativeDirectory.split("/").filter(Boolean),
  );
  const entries = (await readdir(directory, { withFileTypes: true })).sort(
    (left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    assert(
      !entry.isSymbolicLink(),
      `A packaged legal resource cannot be a symbolic link: ${relativePath}.`,
    );
    if (entry.isDirectory()) {
      files.push(...(await listRegularResourceFiles(root, relativePath)));
      continue;
    }
    assert(
      entry.isFile(),
      `A packaged legal resource must be a regular file: ${relativePath}.`,
    );
    files.push(relativePath);
  }
  return files;
}

export async function assertPackagedProductionLicenses(resourcesPath) {
  const relativeLicenseRoot = "third_party/licenses";
  const sourceLicenseRoot = await assertContainedRealDirectory(
    repositoryRoot,
    relativeLicenseRoot,
    "source production license directory",
  );
  const packagedLicenseRoot = await assertContainedRealDirectory(
    resourcesPath,
    relativeLicenseRoot,
    "packaged production license directory",
  );
  const manifestPath = path.join(
    sourceLicenseRoot,
    "production-dependencies.json",
  );
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.schemaVersion, 2);
  assert(
    Array.isArray(manifest.packages),
    "Production license packages are missing.",
  );
  assert.equal(manifest.packageCount, manifest.packages.length);
  assert.equal(
    manifest.generatedFrom?.lockfileSha256,
    await sha256File(path.join(repositoryRoot, "package-lock.json")),
    "The production license manifest does not match package-lock.json.",
  );
  const makerContractPath = path.join(
    repositoryRoot,
    "config",
    "release-maker-provenance.json",
  );
  assert.equal(
    manifest.generatedFrom?.makerProvenanceSha256,
    await sha256File(makerContractPath),
    "The production license manifest does not match the maker provenance contract.",
  );
  assert.deepEqual(
    manifest.makerProvenance,
    JSON.parse(await readFile(makerContractPath, "utf8")),
    "The production license manifest does not carry the exact maker provenance contract.",
  );

  const mappedLicenseFiles = new Set();
  const sourceLicenseDigests = new Map();
  for (const packageEntry of manifest.packages) {
    assert(
      Array.isArray(packageEntry.scopeReasons) &&
        packageEntry.scopeReasons.length > 0,
      `Production dependency ${String(packageEntry.name)} has no scope reason.`,
    );
    assert(
      Array.isArray(packageEntry.licenseFiles) &&
        packageEntry.licenseFiles.length > 0,
      `Production dependency ${String(packageEntry.name)} has no mapped license file.`,
    );
    for (const licenseFile of packageEntry.licenseFiles) {
      const relativePath = safeProductionLicenseRelativePath(licenseFile.path);
      assert.match(
        licenseFile.sha256,
        /^[0-9a-f]{64}$/,
        `Production license ${relativePath} has no valid SHA-256.`,
      );
      let sourceDigest = sourceLicenseDigests.get(relativePath);
      if (!sourceDigest) {
        sourceDigest = await sha256File(
          path.join(sourceLicenseRoot, ...relativePath.split("/")),
        );
        sourceLicenseDigests.set(relativePath, sourceDigest);
      }
      assert.equal(
        sourceDigest,
        licenseFile.sha256,
        `Production license ${relativePath} does not match its manifest digest.`,
      );
      mappedLicenseFiles.add(relativePath);
    }
  }
  assert.equal(
    mappedLicenseFiles.size,
    manifest.uniqueLicenseTextCount,
    "The production license manifest's unique-license count is incorrect.",
  );

  const sourceFiles = await listRegularResourceFiles(sourceLicenseRoot);
  const packagedFiles = await listRegularResourceFiles(packagedLicenseRoot);
  assert.deepEqual(
    packagedFiles,
    sourceFiles,
    "The packaged production license inventory differs from the repository.",
  );
  const expectedMappedFiles = sourceFiles.filter(
    (relativePath) => relativePath !== "production-dependencies.json",
  );
  assert.deepEqual(
    [...mappedLicenseFiles].sort(),
    expectedMappedFiles,
    "The production license manifest does not map the complete notice inventory.",
  );
  for (const relativePath of sourceFiles) {
    let sourceDigest = sourceLicenseDigests.get(relativePath);
    if (!sourceDigest) {
      sourceDigest = await sha256File(
        path.join(sourceLicenseRoot, ...relativePath.split("/")),
      );
      sourceLicenseDigests.set(relativePath, sourceDigest);
    }
    assert.equal(
      await sha256File(
        path.join(packagedLicenseRoot, ...relativePath.split("/")),
      ),
      sourceDigest,
      `The packaged production license ${relativePath} differs from the repository.`,
    );
  }
}

export async function assertPackagedResources(resourcesPath) {
  await Promise.all([
    access(path.join(resourcesPath, "app.asar")),
    access(
      path.join(
        resourcesPath,
        "templates",
        "builtin",
        "foundry",
        "html-writer-template.json",
      ),
    ),
    access(
      path.join(
        resourcesPath,
        "templates",
        "builtin",
        "plain",
        "html-writer-template.json",
      ),
    ),
    access(path.join(resourcesPath, "LICENSE")),
    access(path.join(resourcesPath, "THIRD_PARTY_NOTICES.md")),
    access(path.join(resourcesPath, "runtime-notices", "LICENSE")),
    access(
      path.join(resourcesPath, "runtime-notices", "LICENSES.chromium.html"),
    ),
  ]);
  await assertPackagedProductionLicenses(resourcesPath);
  const projectNoticePairs = [
    ["LICENSE", "LICENSE"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
  ];
  for (const [packagedPath, sourcePath] of projectNoticePairs) {
    assert.equal(
      await sha256File(path.join(resourcesPath, packagedPath)),
      await sha256File(path.join(repositoryRoot, sourcePath)),
      `The packaged project notice ${packagedPath} does not match the repository source.`,
    );
  }
  const noticePairs = [
    [
      "LICENSE",
      path.join(repositoryRoot, "node_modules", "electron", "LICENSE"),
    ],
    [
      "LICENSES.chromium.html",
      path.join(
        repositoryRoot,
        "out",
        "runtime-notices",
        "LICENSES.chromium.html",
      ),
    ],
  ];
  for (const [name, sourcePath] of noticePairs) {
    assert.equal(
      await sha256File(path.join(resourcesPath, "runtime-notices", name)),
      await sha256File(sourcePath),
      `The packaged Electron runtime notice ${name} does not match the pinned distribution.`,
    );
  }
}

export function assertPackagedWebpackAssetBytes(
  readAsset,
  compilerAuditedRuntimeAssets,
) {
  for (const asset of compilerAuditedRuntimeAssets) {
    const packaged = readAsset(asset.relativePath);
    assert(
      Buffer.isBuffer(packaged),
      `The packaged webpack asset ${asset.relativePath} could not be read as bytes.`,
    );
    assert.equal(
      packaged.length,
      asset.sizeBytes,
      `The packaged webpack asset ${asset.relativePath} has a different size from the compiler-audited build.`,
    );
    assert.equal(
      createHash("sha256").update(packaged).digest("hex"),
      asset.sha256,
      `The packaged webpack asset ${asset.relativePath} differs from the compiler-audited build.`,
    );
  }
}

export function assertPackagedPackageMetadata(
  packagedBytes,
  reviewedBytes,
  expectedProduct,
) {
  assert(
    Buffer.isBuffer(packagedBytes) && Buffer.isBuffer(reviewedBytes),
    "Packaged and reviewed package metadata must be byte buffers.",
  );
  let packagedMetadata;
  let reviewedMetadata;
  try {
    packagedMetadata = JSON.parse(packagedBytes.toString("utf8"));
    reviewedMetadata = JSON.parse(reviewedBytes.toString("utf8"));
  } catch (error) {
    throw new Error(
      "The packaged or reviewed package metadata is not valid JSON.",
      {
        cause: error,
      },
    );
  }
  assert(
    expectedProduct &&
      typeof expectedProduct.productName === "string" &&
      typeof expectedProduct.version === "string",
    "Expected package identity is incomplete.",
  );
  assert.equal(
    packagedMetadata.name,
    expectedProduct.productName.toLowerCase().replaceAll(" ", "-"),
    "The packaged metadata name does not match the normalized release identity.",
  );
  assert.equal(
    packagedMetadata.name,
    reviewedMetadata.name,
    "The packaged metadata name differs from reviewed source.",
  );
  assert.equal(
    packagedMetadata.productName,
    expectedProduct.productName,
    "The packaged metadata productName does not match the release manifest.",
  );
  assert.equal(
    packagedMetadata.version,
    expectedProduct.version,
    "The packaged metadata version does not match the release manifest.",
  );
  assert.equal(
    packagedMetadata.main,
    ".webpack/main/index.cjs",
    "The packaged metadata main must remain .webpack/main/index.cjs.",
  );
  assert(
    packagedBytes.equals(reviewedBytes),
    "The packaged metadata bytes do not exactly match reviewed package.json.",
  );
  return packagedMetadata;
}

export function normalizeListedAsarEntries(
  listedEntries,
  platform = process.platform,
) {
  assert(Array.isArray(listedEntries), "The ASAR listing must be an array.");
  const windows = platform === "win32";
  const rootSeparator = windows ? "\\" : "/";
  const forbiddenSeparator = windows ? "/" : "\\";
  const aliases = new Set();

  return listedEntries.map((listedEntry) => {
    assert(
      typeof listedEntry === "string" &&
        listedEntry.length > 1 &&
        listedEntry.startsWith(rootSeparator) &&
        !listedEntry.startsWith(rootSeparator.repeat(2)) &&
        !listedEntry.includes(forbiddenSeparator) &&
        !listedEntry.includes("\0"),
      `The package contains an unsafe ASAR path: ${String(listedEntry)}.`,
    );
    const canonicalPath = windows
      ? listedEntry.replaceAll("\\", "/")
      : listedEntry;
    const segments = canonicalPath.slice(1).split("/");
    assert(
      canonicalPath.startsWith("/") &&
        path.posix.normalize(canonicalPath) === canonicalPath &&
        segments.every(
          (segment) =>
            segment !== "" &&
            segment !== "." &&
            segment !== ".." &&
            (!windows || isSafeWindowsAsarSegment(segment)),
        ),
      `The package contains an unsafe ASAR path: ${listedEntry}.`,
    );
    const alias = windows
      ? `/${segments
          .map((segment) =>
            segment.normalize("NFC").replace(/[ .]+$/u, "").toLowerCase(),
          )
          .join("/")}`
      : canonicalPath;
    assert(
      !aliases.has(alias),
      `The package contains a duplicate or aliased ASAR path: ${canonicalPath}.`,
    );
    aliases.add(alias);
    return {
      canonicalPath,
      lookupPath: listedEntry.slice(1),
    };
  });
}

export async function assertAsarContents(
  archivePath,
  expectedProduct,
  webpackProof,
) {
  const listedEntries = normalizeListedAsarEntries(listPackage(archivePath));
  const entries = new Set(
    listedEntries.map(({ canonicalPath }) => canonicalPath),
  );
  const lookupPaths = new Map(
    listedEntries.map(({ canonicalPath, lookupPath }) => [
      canonicalPath,
      lookupPath,
    ]),
  );
  const fileEntries = listedEntries
    .filter(({ lookupPath }) => {
      const metadata = statFile(archivePath, lookupPath);
      return !metadata.files;
    })
    .map(({ canonicalPath }) => canonicalPath);
  const extractCanonicalEntry = (canonicalPath) => {
    const lookupPath = lookupPaths.get(canonicalPath);
    assert(
      lookupPath,
      `The package is missing ${canonicalPath}.`,
    );
    return extractFile(archivePath, lookupPath);
  };
  for (const entry of [
    "/.webpack/main/index.cjs",
    "/.webpack/main/conversionWorker.cjs",
    "/.webpack/renderer/main_window/index.html",
    "/.webpack/renderer/main_window/preload.cjs",
    "/.webpack/renderer/document_view/preload.cjs",
    "/package.json",
  ]) {
    assert(entries.has(entry), `The package is missing ${entry}.`);
  }
  assertPackagedPackageMetadata(
    extractCanonicalEntry("/package.json"),
    await readFile(path.join(repositoryRoot, "package.json")),
    {
      productName: expectedProduct.name,
      version: expectedProduct.version,
    },
  );
  const compilerAuditedRuntimeAssets = assertPackagedWebpackArchiveAssets(
    [...entries],
    webpackProof.compilationAssets,
    fileEntries,
  );
  const packagedProofFiles = fileEntries
    .filter(
      (entry) =>
        entry.startsWith("/.webpack/") && isWebpackCompilationProofPath(entry),
    )
    .map((entry) => entry.slice("/.webpack/".length))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  assertPackagedWebpackAssetBytes(
    (relativePath) =>
      extractCanonicalEntry(`/.webpack/${relativePath}`),
    compilerAuditedRuntimeAssets,
  );
  assert.deepEqual(
    packagedProofFiles,
    webpackProof.compilationProofFiles.map(({ relativePath }) => relativePath),
    "The packaged webpack compilation-proof inventory differs from the compiler-audited build.",
  );
  for (const proofFile of webpackProof.compilationProofFiles) {
    const packaged = extractCanonicalEntry(
      `/.webpack/${proofFile.relativePath}`,
    );
    assert.equal(
      packaged.length,
      proofFile.sizeBytes,
      `The packaged webpack proof ${proofFile.relativePath} has a different size from the compiler-audited build.`,
    );
    assert.equal(
      createHash("sha256").update(packaged).digest("hex"),
      proofFile.sha256,
      `The packaged webpack proof ${proofFile.relativePath} differs from the compiler-audited build.`,
    );
  }
}

export function assertPackagedWebpackArchiveAssets(
  archiveEntries,
  compilationAssets,
  archiveFileEntries = undefined,
) {
  const archiveDirectories = new Set();
  for (const entry of archiveEntries) {
    let directory = path.posix.dirname(entry);
    while (directory !== "/" && directory !== ".") {
      archiveDirectories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  const fileEntries =
    archiveFileEntries ??
    archiveEntries.filter((entry) => !archiveDirectories.has(entry));
  const packagedSourceMaps = fileEntries
    .filter((entry) => SOURCE_MAP_ARCHIVE_PATH.test(entry))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  assert.deepEqual(
    packagedSourceMaps,
    [],
    "The packaged ASAR must omit compiler source maps from every archive location because maps remain immutable smoke evidence only.",
  );
  const activeRuntimeAssets = fileEntries.filter((entry) =>
    ACTIVE_RUNTIME_ARCHIVE_PATH.test(entry),
  );
  const unexpectedActiveRuntimeAssets = activeRuntimeAssets
    .filter(
      (entry) =>
        !entry.startsWith(WEBPACK_ARCHIVE_PREFIX) ||
        entry.includes("\0") ||
        entry.includes("\\") ||
        path.posix.normalize(entry) !== entry,
    )
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  assert.deepEqual(
    unexpectedActiveRuntimeAssets,
    [],
    "The packaged ASAR contains an active runtime asset outside the canonical compiler-audited Webpack bundle.",
  );
  const unexpectedOutsideWebpackFiles = fileEntries
    .filter(
      (entry) =>
        entry !== "/package.json" && !entry.startsWith(WEBPACK_ARCHIVE_PREFIX),
    )
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  assert.deepEqual(
    unexpectedOutsideWebpackFiles,
    [],
    "The packaged ASAR contains an unexpected file outside the compiler-audited Webpack runtime; only package.json is allowed.",
  );
  const packagedRuntimeAssets = fileEntries
    .filter(
      (entry) =>
        entry.startsWith(WEBPACK_ARCHIVE_PREFIX) &&
        !SOURCE_MAP_ARCHIVE_PATH.test(entry) &&
        !isWebpackCompilationProofPath(entry),
    )
    .map((entry) => entry.slice(WEBPACK_ARCHIVE_PREFIX.length))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const compilerAuditedRuntimeAssets = compilationAssets
    .filter(({ relativePath }) => !SOURCE_MAP_ARCHIVE_PATH.test(relativePath))
    .sort((left, right) =>
      left.relativePath < right.relativePath
        ? -1
        : left.relativePath > right.relativePath
          ? 1
          : 0,
    );
  assert.deepEqual(
    packagedRuntimeAssets,
    compilerAuditedRuntimeAssets.map(({ relativePath }) => relativePath),
    "The packaged webpack runtime asset inventory differs from the compiler-audited build.",
  );
  return compilerAuditedRuntimeAssets;
}

export async function assertFuses(fuseTarget) {
  const wire = await getCurrentFuseWire(fuseTarget);
  const state = Array.from(
    { length: EXPECTED_FUSE_WIRE.length },
    (_value, index) => String.fromCharCode(wire[index] ?? 0),
  ).join("");
  assert.equal(
    state,
    EXPECTED_FUSE_WIRE,
    "The packaged Electron security fuses do not match release policy.",
  );
  assert.equal(
    wire[FuseV1Options.LoadBrowserProcessSpecificV8Snapshot],
    "0".charCodeAt(0),
  );
}
