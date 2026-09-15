import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  verifyMakerPayloadInputs,
  validateMakerProvenanceContract,
} from "./production-licenses-maker-provenance.mjs";
import {
  GENERATED_MANIFEST,
  MAKER_PROVENANCE_PATH,
  MANIFEST_SCHEMA_VERSION,
  SHA256_PATTERN,
  assert,
  assertContainedRealDirectory,
  assertReviewedLicenseExpression,
  compareCodeUnits,
  explicitRedistributedPackages,
  installedPackageDirectory,
  packageNameFromLockPath,
  readJson,
  repositoryRoot,
  reviewedLicenseExpressions,
  sha256,
} from "./production-licenses-shared.mjs";

const LICENSE_TEXT_PATTERN = /^(?:licen[cs]e|copying)(?:[._-].*)?$/i;
const NOTICE_FILE_PATTERN = /^notice(?:[._-].*)?$/i;
const ELECTRON_LICENSE = "electron-MIT.txt";
const GENERATED_LICENSE_DIRECTORY = "npm";

const fixedLicenseDestinations = new Map([
  ["electron", ELECTRON_LICENSE],
  ["@fontsource/ibm-plex-mono", "ibm-plex-mono-OFL-1.1.txt"],
  ["@fontsource/inter-tight", "inter-tight-OFL-1.1.txt"],
]);

const formatMitLicense = `Copyright 2010 - 2014 Sami Samhuri sami@samhuri.net

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

function declaredLicense(packageInfo, installedPackage, lockPath) {
  const declared = packageInfo.license ?? installedPackage.license;
  if (typeof declared === "string" && declared.length > 0) {
    return assertReviewedLicenseExpression(declared, lockPath);
  }
  if (
    Array.isArray(installedPackage.licenses) &&
    installedPackage.licenses.length === 1 &&
    typeof installedPackage.licenses[0]?.type === "string"
  ) {
    return assertReviewedLicenseExpression(
      installedPackage.licenses[0].type,
      lockPath,
    );
  }
  throw new Error(
    `Production dependency ${lockPath} does not declare one license.`,
  );
}

function generatedLicensePath(digest) {
  assert(SHA256_PATTERN.test(digest), `invalid license digest ${digest}.`);
  return path.posix.join(GENERATED_LICENSE_DIRECTORY, `${digest}.txt`);
}

async function licenseInputsForPackage({
  lockPath,
  name,
  version,
  installedDirectory,
  installedPackage,
}) {
  const entries = await readdir(installedDirectory, { withFileTypes: true });
  const candidates = entries
    .filter(
      (entry) =>
        LICENSE_TEXT_PATTERN.test(entry.name) ||
        NOTICE_FILE_PATTERN.test(entry.name),
    )
    .sort((left, right) => compareCodeUnits(left.name, right.name));

  if (!candidates.some((entry) => LICENSE_TEXT_PATTERN.test(entry.name))) {
    assert(
      name === "format" &&
        version === "0.2.2" &&
        Array.isArray(installedPackage.licenses) &&
        installedPackage.licenses.length === 1 &&
        installedPackage.licenses[0]?.type === "MIT",
      `${name}@${version} has no packaged license or notice file.`,
    );
    const readme = await readFile(
      path.join(installedDirectory, "Readme.md"),
      "utf8",
    );
    assert(
      readme.includes("Copyright 2010 - 2014 Sami Samhuri sami@samhuri.net") &&
        readme.includes("[MIT license](http://sjs.mit-license.org)"),
      "format@0.2.2 does not contain the expected MIT attribution evidence.",
    );
    return [
      {
        contents: Buffer.from(formatMitLicense, "utf8"),
        source: {
          kind: "reconstructed-from-package-metadata",
          evidence: [
            `${lockPath}/package.json#licenses`,
            `${lockPath}/Readme.md#License`,
          ],
        },
      },
    ];
  }

  const result = [];
  for (const entry of candidates) {
    assert(entry.isFile(), `${lockPath}/${entry.name} must be a regular file.`);
    const sourcePath = path.join(installedDirectory, entry.name);
    const details = await lstat(sourcePath);
    assert(
      details.isFile() && !details.isSymbolicLink(),
      `${lockPath}/${entry.name} must be a regular file.`,
    );
    const contents = await readFile(sourcePath);
    assert(contents.length > 0, `${lockPath}/${entry.name} cannot be empty.`);
    result.push({
      contents,
      source: {
        kind: "installed-package-file",
        path: `${lockPath}/${entry.name}`,
      },
    });
  }
  return result;
}

function scopeReasonsForLockEntry(lockPath, packageInfo) {
  const reasons = [];
  if (packageInfo.dev !== true) {
    reasons.push("npm-production-closure");
  }
  const explicit = explicitRedistributedPackages.get(lockPath);
  if (explicit) {
    assert(
      packageInfo.version === explicit.version,
      `${lockPath} must remain locked at reviewed version ${explicit.version}.`,
    );
    const actualName = packageNameFromLockPath(lockPath, packageInfo);
    assert(
      actualName === explicit.name,
      `${lockPath} must remain the reviewed package ${explicit.name}.`,
    );
    reasons.push(explicit.reason);
  }
  return reasons.sort(compareCodeUnits);
}

function sortedRedistributedEntries(packageLock) {
  assert(
    packageLock.lockfileVersion === 3,
    "package-lock.json must use lockfileVersion 3.",
  );
  const entries = Object.entries(packageLock.packages ?? {})
    .filter(
      ([lockPath, packageInfo]) =>
        lockPath.startsWith("node_modules/") &&
        (packageInfo.dev !== true ||
          explicitRedistributedPackages.has(lockPath)) &&
        packageInfo.link !== true,
    )
    .sort(([left], [right]) => compareCodeUnits(left, right));
  const selectedPaths = new Set(entries.map(([lockPath]) => lockPath));
  for (const lockPath of explicitRedistributedPackages.keys()) {
    assert(
      selectedPaths.has(lockPath),
      `reviewed redistributed package is missing from the lockfile: ${lockPath}.`,
    );
  }
  return entries;
}

export async function buildProductionLicenseSet({
  root = repositoryRoot,
} = {}) {
  const lockPath = path.join(root, "package-lock.json");
  const lockContents = await readFile(lockPath);
  const packageLock = JSON.parse(lockContents.toString("utf8"));
  const makerContractPath = path.join(root, MAKER_PROVENANCE_PATH);
  const makerContractContents = await readFile(makerContractPath);
  const makerProvenance = validateMakerProvenanceContract(
    JSON.parse(makerContractContents.toString("utf8")),
  );
  const outputFiles = new Map();
  const packages = [];

  for (const [lockedPath, packageInfo] of sortedRedistributedEntries(
    packageLock,
  )) {
    assert(
      typeof packageInfo.version === "string" && packageInfo.version.length > 0,
      `${lockedPath} must have an exact version.`,
    );
    const name = packageNameFromLockPath(lockedPath, packageInfo);
    const version = packageInfo.version;
    const installedDirectory = installedPackageDirectory(root, lockedPath);
    const installedPackage = await readJson(
      path.join(installedDirectory, "package.json"),
      `${name} package manifest`,
    );
    assert(
      installedPackage.name === name,
      `${lockedPath} contains ${String(installedPackage.name)} instead of ${name}.`,
    );
    assert(
      installedPackage.version === version,
      `${lockedPath} is not installed at locked version ${version}.`,
    );
    const license = declaredLicense(packageInfo, installedPackage, lockedPath);
    const inputs = await licenseInputsForPackage({
      lockPath: lockedPath,
      name,
      version,
      installedDirectory,
      installedPackage,
    });
    const fixedDestination = fixedLicenseDestinations.get(name);
    const licenseFiles = [];

    for (const input of inputs) {
      const digest = sha256(input.contents);
      const destination = fixedDestination ?? generatedLicensePath(digest);
      const existing = outputFiles.get(destination);
      assert(
        !existing || existing.equals(input.contents),
        `${destination} maps to more than one license text.`,
      );
      outputFiles.set(destination, input.contents);
      licenseFiles.push({
        path: path.posix.join("third_party/licenses", destination),
        sha256: digest,
        source: input.source,
      });
    }

    packages.push({
      name,
      version,
      lockPath: lockedPath,
      integrity:
        typeof packageInfo.integrity === "string"
          ? packageInfo.integrity
          : null,
      declaredLicense: license,
      scopeReasons: scopeReasonsForLockEntry(lockedPath, packageInfo),
      licenseFiles,
    });
  }

  const uniqueProductionLicensePaths = new Set(
    packages.flatMap((entry) =>
      entry.licenseFiles.map(({ path: filePath }) => filePath),
    ),
  );
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generatedFrom: {
      lockfile: "package-lock.json",
      lockfileSha256: sha256(lockContents),
      makerProvenance: MAKER_PROVENANCE_PATH.replaceAll(path.sep, "/"),
      makerProvenanceSha256: sha256(makerContractContents),
      installedBy: "npm ci",
      command: "npm run licenses:prepare",
    },
    scope: {
      base: "every-non-development-lockfile-entry",
      explicitAdditions: [...explicitRedistributedPackages.entries()].map(
        ([lockPath, specification]) => ({
          lockPath,
          name: specification.name,
          version: specification.version,
          reason: specification.reason,
        }),
      ),
      webpackProof:
        "Every final webpack JavaScript output and source map must match the exact byte inventory emitted by the compiler; every non-empty JavaScript output must also have a complete source map whose package owners are present in this manifest, while an unmapped JavaScript output is permitted only when it is exactly empty.",
    },
    licensePolicy: {
      kind: "reviewed-permissive-spdx-allowlist",
      expressions: [...reviewedLicenseExpressions],
    },
    makerProvenance,
    packageCount: packages.length,
    uniqueLicenseTextCount: uniqueProductionLicensePaths.size,
    packages,
  };
  await verifyMakerPayloadInputs({
    root,
    contract: makerProvenance,
    licenseManifest: manifest,
    packageLock,
  });
  outputFiles.set(
    GENERATED_MANIFEST,
    Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
  );
  return { outputFiles, manifest };
}
async function listFiles(root) {
  const files = [];
  async function visit(directory, relativeDirectory = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = path.posix.join(relativeDirectory, entry.name);
      assert(
        !entry.isSymbolicLink(),
        `license output cannot contain a symbolic link: ${relativePath}.`,
      );
      if (entry.isDirectory()) {
        await visit(path.join(directory, entry.name), relativePath);
      } else {
        assert(
          entry.isFile(),
          `license output must be a regular file: ${relativePath}.`,
        );
        files.push(relativePath);
      }
    }
  }
  await visit(root);
  return files.sort(compareCodeUnits);
}

export async function verifyProductionLicenseSet({
  root = repositoryRoot,
} = {}) {
  const { outputFiles, manifest } = await buildProductionLicenseSet({ root });
  const licenseDirectory = await assertContainedRealDirectory(
    root,
    "third_party/licenses",
    "checked-in production license directory",
  );
  const actualFiles = await listFiles(licenseDirectory);
  const expectedFiles = [...outputFiles.keys()].sort(compareCodeUnits);
  assert(
    JSON.stringify(actualFiles) === JSON.stringify(expectedFiles),
    `checked-in license files differ from the generated set. Expected ${expectedFiles.join(", ")}; received ${actualFiles.join(", ")}.`,
  );
  for (const [relativePath, expected] of outputFiles) {
    const actual = await readFile(
      path.join(licenseDirectory, ...relativePath.split("/")),
    );
    assert(
      actual.equals(expected),
      `${relativePath} does not match the installed locked dependency.`,
    );
  }
  return manifest;
}
export async function writeProductionLicenseSet({
  root = repositoryRoot,
} = {}) {
  const { outputFiles, manifest } = await buildProductionLicenseSet({ root });
  const thirdPartyDirectory = path.join(root, "third_party");
  await mkdir(thirdPartyDirectory, { recursive: true });
  await assertContainedRealDirectory(
    root,
    "third_party",
    "production license parent directory",
  );
  const licenseDirectory = await assertContainedRealDirectory(
    root,
    "third_party/licenses",
    "production license directory",
    { allowMissingLeaf: true },
  );
  const staging = await mkdtemp(
    path.join(thirdPartyDirectory, ".licenses-staging-"),
  );
  const previous = path.join(
    thirdPartyDirectory,
    `.licenses-previous-${process.pid}-${randomUUID()}`,
  );
  let movedPrevious = false;
  try {
    for (const [relativePath, contents] of outputFiles) {
      const destination = path.join(staging, ...relativePath.split("/"));
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, contents);
    }
    try {
      await rename(licenseDirectory, previous);
      movedPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
    try {
      await rename(staging, licenseDirectory);
    } catch (error) {
      if (movedPrevious) {
        await rename(previous, licenseDirectory);
      }
      throw error;
    }
    if (movedPrevious) {
      await rm(previous, { force: true, recursive: true });
    }
  } catch (error) {
    await rm(staging, { force: true, recursive: true });
    throw error;
  }
  return manifest;
}
