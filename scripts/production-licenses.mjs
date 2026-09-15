#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { builtinModules } from "node:module";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { classifyMakerArtifact } from "./lib/artifact-finalizer.mjs";
import { isSafeRelativePath } from "./lib/release-manifest.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const LICENSE_TEXT_PATTERN = /^(?:licen[cs]e|copying)(?:[._-].*)?$/i;
const NOTICE_FILE_PATTERN = /^notice(?:[._-].*)?$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GENERATED_MANIFEST = "production-dependencies.json";
const ELECTRON_LICENSE = "electron-MIT.txt";
const GENERATED_LICENSE_DIRECTORY = "npm";
const MANIFEST_SCHEMA_VERSION = 2;
const WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION = 1;
const WEBPACK_COMPILATION_PROOF_FILE_PATTERN =
  /^html-writer-compilation-proof-[0-9a-f]{64}\.json$/;
const MAKER_PROVENANCE_SCHEMA_PATH = "./release-maker-provenance.schema.json";
const MAKER_PROVENANCE_PATH = path.join(
  "config",
  "release-maker-provenance.json",
);

const reviewedLicenseExpressions = Object.freeze([
  "Apache-2.0",
  "BSD-2-Clause",
  "ISC",
  "MIT",
  "OFL-1.1",
]);
const reviewedLicenseExpressionSet = new Set(reviewedLicenseExpressions);

const explicitRedistributedPackages = new Map([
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

const nodeBuiltinNames = new Set(
  builtinModules.flatMap((name) => {
    const bare = name.startsWith("node:") ? name.slice(5) : name;
    return [bare, `node:${bare}`];
  }),
);

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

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

function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function compilationAssetRecord(relativePath, contents) {
  return {
    relativePath,
    sha256: sha256(contents),
    sizeBytes: contents.length,
  };
}

function validateWebpackCompilationProof(value, label) {
  assertExactKeys(value, ["assets", "schemaVersion"], label);
  assert(
    value.schemaVersion === WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION,
    `${label}.schemaVersion must be ${WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION}.`,
  );
  assert(Array.isArray(value.assets), `${label}.assets must be an array.`);
  const seen = new Set();
  let previous;
  for (const [index, asset] of value.assets.entries()) {
    const assetLabel = `${label}.assets[${index}]`;
    assertExactKeys(
      asset,
      ["relativePath", "sha256", "sizeBytes"],
      assetLabel,
    );
    assert(
      typeof asset.relativePath === "string" &&
        isSafeRelativePath(asset.relativePath) &&
        !isWebpackCompilationProofPath(asset.relativePath),
      `${assetLabel}.relativePath must name a safe compiler-emitted asset.`,
    );
    assert(
      SHA256_PATTERN.test(asset.sha256),
      `${assetLabel}.sha256 must be a lowercase SHA-256 digest.`,
    );
    assert(
      Number.isSafeInteger(asset.sizeBytes) && asset.sizeBytes >= 0,
      `${assetLabel}.sizeBytes must be a non-negative safe integer.`,
    );
    assert(
      !seen.has(asset.relativePath),
      `${label} contains duplicate asset ${asset.relativePath}.`,
    );
    assert(
      previous === undefined || compareCodeUnits(previous, asset.relativePath) < 0,
      `${label}.assets must be sorted by relativePath.`,
    );
    seen.add(asset.relativePath);
    previous = asset.relativePath;
  }
  assert(value.assets.length > 0, `${label}.assets cannot be empty.`);
  return value;
}

function normalizedCompilationProof(assets) {
  return {
    schemaVersion: WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION,
    assets: [...assets].sort((left, right) =>
      compareCodeUnits(left.relativePath, right.relativePath),
    ),
  };
}

export function isWebpackCompilationProofPath(filePath) {
  const name = path.posix.basename(filePath);
  return WEBPACK_COMPILATION_PROOF_FILE_PATTERN.test(name);
}

export function serializeWebpackCompilationProof(proof) {
  validateWebpackCompilationProof(proof, "webpack compilation proof");
  return Buffer.from(`${JSON.stringify(proof, null, 2)}\n`, "utf8");
}

export function webpackCompilationProofFileName(proof) {
  const proofBytes = serializeWebpackCompilationProof(proof);
  return `html-writer-compilation-proof-${sha256(proofBytes)}.json`;
}

export function createWebpackCompilationProofCollector() {
  const compilerOutputs = new Map();
  const plugin = {
    apply(compiler) {
      compiler.hooks.thisCompilation.tap(
        "HtmlWriterCompilationProof",
        (compilation) => {
          compilation.hooks.processAssets.tap(
            {
              name: "HtmlWriterCompilationProof",
              stage:
                compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
            },
            () => {
              const outputPath = path.resolve(compilation.outputOptions.path);
              const assets = compilation
                .getAssets()
                .map(({ name, source }) => {
                  assert(
                    isSafeRelativePath(name),
                    `webpack emitted an unsafe asset path: ${name}.`,
                  );
                  const contents = source.buffer();
                  return compilationAssetRecord(name, contents);
                })
                .sort((left, right) =>
                  compareCodeUnits(left.relativePath, right.relativePath),
                );
              assert(
                assets.length > 0,
                `webpack compilation at ${outputPath} emitted no assets.`,
              );
              const proof = normalizedCompilationProof(assets);
              const proofFileName = webpackCompilationProofFileName(proof);
              assert(
                !compilation.getAsset(proofFileName),
                `webpack output already contains ${proofFileName}.`,
              );
              compilerOutputs.set(compiler, { outputPath, proof });
              compilation.emitAsset(
                proofFileName,
                new compiler.webpack.sources.RawSource(
                  serializeWebpackCompilationProof(proof),
                ),
              );
            },
          );
        },
      );
    },
  };

  return {
    plugin,
    proofForBundleRoot(bundleRoot) {
      assert(
        typeof bundleRoot === "string" && path.isAbsolute(bundleRoot),
        "webpack bundle root must be an absolute path.",
      );
      const assets = [];
      for (const { outputPath, proof } of compilerOutputs.values()) {
        for (const record of proof.assets) {
          const assetPath = path.resolve(
            outputPath,
            ...record.relativePath.split("/"),
          );
          const relativePath = path
            .relative(bundleRoot, assetPath)
            .split(path.sep)
            .join("/");
          if (
            relativePath.length === 0 ||
            relativePath.startsWith("../") ||
            path.isAbsolute(relativePath)
          ) {
            continue;
          }
          assets.push({ ...record, relativePath });
        }
      }
      return validateWebpackCompilationProof(
        normalizedCompilationProof(assets),
        "in-memory webpack compilation proof",
      );
    },
  };
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid production license input: ${message}`);
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertExactKeys(value, expectedKeys, label) {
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

async function readJson(filePath, label) {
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

function validatePayloadOwner(value, label) {
  assertExactKeys(
    value,
    ["integrity", "licenseSha256", "lockPath", "name", "version"],
    label,
  );
  assert(
    typeof value.name === "string" && value.name.length > 0,
    `${label}.name is required.`,
  );
  assert(
    typeof value.lockPath === "string" &&
      value.lockPath.startsWith("node_modules/") &&
      isSafeRelativePath(value.lockPath),
    `${label}.lockPath must be a safe node_modules path.`,
  );
  assert(
    typeof value.version === "string" && value.version.length > 0,
    `${label}.version is required.`,
  );
  assert(
    typeof value.integrity === "string" &&
      value.integrity.startsWith("sha512-"),
    `${label}.integrity must be a locked SHA-512 integrity value.`,
  );
  assert(
    SHA256_PATTERN.test(value.licenseSha256),
    `${label}.licenseSha256 must be a lowercase SHA-256 digest.`,
  );
}

function validateMakerImplementation(value, label) {
  assertExactKeys(
    value,
    ["className", "integrity", "lockPath", "name", "version"],
    label,
  );
  assert(
    typeof value.className === "string" &&
      /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value.className),
    `${label}.className must be a JavaScript class identifier.`,
  );
  assert(
    typeof value.name === "string" && value.name.length > 0,
    `${label}.name is required.`,
  );
  assert(
    typeof value.lockPath === "string" &&
      value.lockPath.startsWith("node_modules/") &&
      isSafeRelativePath(value.lockPath),
    `${label}.lockPath must be a safe node_modules path.`,
  );
  assert(
    typeof value.version === "string" && value.version.length > 0,
    `${label}.version is required.`,
  );
  assert(
    typeof value.integrity === "string" &&
      value.integrity.startsWith("sha512-"),
    `${label}.integrity must be a locked SHA-512 integrity value.`,
  );
}

export function validateMakerProvenanceContract(contract) {
  assertExactKeys(
    contract,
    ["$schema", "makers", "schemaVersion"],
    "maker provenance contract",
  );
  assert(
    contract.$schema === MAKER_PROVENANCE_SCHEMA_PATH,
    `maker provenance contract $schema must be ${MAKER_PROVENANCE_SCHEMA_PATH}.`,
  );
  assert(
    contract.schemaVersion === 1,
    "maker provenance contract schemaVersion must be 1.",
  );
  assert(
    Array.isArray(contract.makers) && contract.makers.length > 0,
    "maker provenance contract must classify at least one maker.",
  );
  const seenMakerIds = new Set();
  let previousMakerId;
  for (const [index, maker] of contract.makers.entries()) {
    const label = `maker provenance contract makers[${index}]`;
    assert(isRecord(maker), `${label} must be an object.`);
    assert(
      typeof maker.id === "string" && /^[a-z][a-z0-9-]*$/.test(maker.id),
      `${label}.id must be a safe maker identifier.`,
    );
    assert(!seenMakerIds.has(maker.id), `${label}.id is duplicated.`);
    if (previousMakerId !== undefined) {
      assert(
        compareCodeUnits(previousMakerId, maker.id) < 0,
        "maker provenance entries must be sorted by code unit.",
      );
    }
    seenMakerIds.add(maker.id);
    previousMakerId = maker.id;
    assert(
      Array.isArray(maker.platforms) &&
        maker.platforms.length > 0 &&
        maker.platforms.every(
          (platform) => platform === "darwin" || platform === "win32",
        ) &&
        new Set(maker.platforms).size === maker.platforms.length,
      `${label}.platforms must contain unique supported platforms.`,
    );
    assert(
      JSON.stringify(maker.platforms) ===
        JSON.stringify([...maker.platforms].sort(compareCodeUnits)),
      `${label}.platforms must be sorted by code unit.`,
    );

    if (maker.classification === "format-only") {
      assertExactKeys(
        maker,
        ["classification", "id", "implementation", "platforms", "reason"],
        label,
      );
      validateMakerImplementation(
        maker.implementation,
        `${label}.implementation`,
      );
      assert(
        typeof maker.reason === "string" && maker.reason.length > 0,
        `${label}.reason is required.`,
      );
      continue;
    }

    assert(
      maker.classification === "payload-owner",
      `${label}.classification must be format-only or payload-owner.`,
    );
    assertExactKeys(
      maker,
      ["classification", "id", "payloadOwner", "platforms", "vendorInputs"],
      label,
    );
    validatePayloadOwner(maker.payloadOwner, `${label}.payloadOwner`);
    assert(
      Array.isArray(maker.vendorInputs) && maker.vendorInputs.length > 0,
      `${label}.vendorInputs must contain at least one exact input.`,
    );
    const seenInputPaths = new Set();
    let previousInputPath;
    for (const [inputIndex, input] of maker.vendorInputs.entries()) {
      const inputLabel = `${label}.vendorInputs[${inputIndex}]`;
      assertExactKeys(
        input,
        ["disposition", "path", "role", "sha256"],
        inputLabel,
      );
      assert(isSafeRelativePath(input.path), `${inputLabel}.path is unsafe.`);
      assert(
        !seenInputPaths.has(input.path),
        `${inputLabel}.path is duplicated.`,
      );
      if (previousInputPath !== undefined) {
        assert(
          compareCodeUnits(previousInputPath, input.path) < 0,
          `${label}.vendorInputs must be sorted by code unit.`,
        );
      }
      previousInputPath = input.path;
      seenInputPaths.add(input.path);
      assert(
        typeof input.role === "string" && input.role.length > 0,
        `${inputLabel}.role is required.`,
      );
      assert(
        input.disposition === "build-tool" ||
          input.disposition === "redistributed-code-source",
        `${inputLabel}.disposition must classify whether code is redistributed.`,
      );
      assert(
        SHA256_PATTERN.test(input.sha256),
        `${inputLabel}.sha256 must be a lowercase SHA-256 digest.`,
      );
    }
  }
  return contract;
}

export function loadMakerProvenanceContractSync({
  root = repositoryRoot,
} = {}) {
  const contractPath = path.join(root, MAKER_PROVENANCE_PATH);
  let contract;
  try {
    contract = JSON.parse(readFileSync(contractPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Maker provenance contract is not valid JSON: ${contractPath}`,
      {
        cause: error,
      },
    );
  }
  return validateMakerProvenanceContract(contract);
}

export function assertConfiguredMakerProvenance(
  makers,
  contract,
  { root = repositoryRoot, expectedClasses = {} } = {},
) {
  validateMakerProvenanceContract(contract);
  assert(Array.isArray(makers), "configured makers must be an array.");
  const classified = new Map(contract.makers.map((maker) => [maker.id, maker]));
  const configured = new Set();
  let packageLock;
  for (const maker of makers) {
    assert(
      isRecord(maker) &&
        typeof maker.name === "string" &&
        Array.isArray(maker.platforms),
      "every configured maker must expose its name and platforms.",
    );
    assert(
      !configured.has(maker.name),
      `configured maker ${maker.name} is duplicated.`,
    );
    configured.add(maker.name);
    const provenance = classified.get(maker.name);
    assert(
      provenance,
      `configured maker ${maker.name} is not classified by the provenance contract.`,
    );
    const actualPlatforms = [...maker.platforms].sort(compareCodeUnits);
    assert(
      JSON.stringify(actualPlatforms) === JSON.stringify(provenance.platforms),
      `configured maker ${maker.name} platforms differ from the provenance contract.`,
    );
    if (provenance.classification === "format-only") {
      packageLock ??= JSON.parse(
        readFileSync(path.join(root, "package-lock.json"), "utf8"),
      );
      assert(
        packageLock.lockfileVersion === 3,
        "package-lock.json must use lockfileVersion 3.",
      );
      const implementation = provenance.implementation;
      const locked = packageLock.packages?.[implementation.lockPath];
      assert(
        isRecord(locked),
        `configured maker ${maker.name} implementation is absent from package-lock.json.`,
      );
      assert(
        packageNameFromLockPath(implementation.lockPath, locked) ===
          implementation.name &&
          locked.version === implementation.version &&
          locked.integrity === implementation.integrity,
        `configured maker ${maker.name} implementation differs from its exact locked provenance.`,
      );
      const expectedClass = expectedClasses[maker.name];
      assert(
        typeof expectedClass === "function" &&
          expectedClass.name === implementation.className,
        `configured maker ${maker.name} has no exact reviewed class binding.`,
      );
      assert(
        maker instanceof expectedClass &&
          Object.getPrototypeOf(maker)?.constructor === expectedClass,
        `configured maker ${maker.name} is not an exact ${implementation.className} instance.`,
      );
    }
  }
  for (const maker of contract.makers) {
    assert(
      configured.has(maker.id),
      `provenance contract classifies maker ${maker.id}, but Forge does not configure it.`,
    );
  }
  return contract;
}

function packageNameFromLockPath(lockPath, packageInfo) {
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

function installedPackageDirectory(root, lockPath) {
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

function packageManifestEntriesByLockPath(licenseManifest) {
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

export async function verifyMakerPayloadInputs({
  root = repositoryRoot,
  contract = loadMakerProvenanceContractSync({ root }),
  licenseManifest,
  packageLock,
} = {}) {
  validateMakerProvenanceContract(contract);
  const lock =
    packageLock ??
    JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
  assert(
    lock.lockfileVersion === 3,
    "package-lock.json must use lockfileVersion 3.",
  );
  const manifest =
    licenseManifest ??
    JSON.parse(
      await readFile(
        path.join(root, "third_party", "licenses", GENERATED_MANIFEST),
        "utf8",
      ),
    );
  const licensePackages = packageManifestEntriesByLockPath(manifest);
  let verifiedInputCount = 0;
  let redistributedInputCount = 0;
  for (const maker of contract.makers) {
    if (maker.classification !== "payload-owner") {
      continue;
    }
    const owner = maker.payloadOwner;
    const locked = lock.packages?.[owner.lockPath];
    assert(
      isRecord(locked),
      `${maker.id} payload owner is absent from package-lock.json.`,
    );
    assert(
      locked.version === owner.version && locked.integrity === owner.integrity,
      `${maker.id} payload owner version or integrity differs from the provenance contract.`,
    );
    assert(
      packageNameFromLockPath(owner.lockPath, locked) === owner.name,
      `${maker.id} payload owner name differs from the provenance contract.`,
    );
    const licensePackage = licensePackages.get(owner.lockPath);
    assert(
      licensePackage &&
        licensePackage.name === owner.name &&
        licensePackage.version === owner.version &&
        licensePackage.integrity === owner.integrity &&
        licensePackage.scopeReasons.includes("maker-payload"),
      `${maker.id} payload owner is not bound to the exact maker-payload license entry.`,
    );
    assert(
      Array.isArray(licensePackage.licenseFiles) &&
        licensePackage.licenseFiles.some(
          (licenseFile) => licenseFile?.sha256 === owner.licenseSha256,
        ),
      `${maker.id} payload owner license digest differs from the provenance contract.`,
    );
    const ownerDirectory = installedPackageDirectory(root, owner.lockPath);
    const canonicalOwnerDirectory = await realpath(ownerDirectory);
    for (const input of maker.vendorInputs) {
      const inputPath = path.resolve(ownerDirectory, ...input.path.split("/"));
      const relative = path.relative(ownerDirectory, inputPath);
      assert(
        relative.length > 0 &&
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative),
        `${maker.id} vendor input escapes its locked package: ${input.path}.`,
      );
      const details = await lstat(inputPath);
      assert(
        details.isFile() && !details.isSymbolicLink(),
        `${maker.id} vendor input must be a regular file: ${input.path}.`,
      );
      const canonicalInputPath = await realpath(inputPath);
      const canonicalRelative = path.relative(
        canonicalOwnerDirectory,
        canonicalInputPath,
      );
      assert(
        canonicalRelative.length > 0 &&
          canonicalRelative !== ".." &&
          !canonicalRelative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(canonicalRelative),
        `${maker.id} vendor input resolves outside its locked package: ${input.path}.`,
      );
      assert(
        sha256(await readFile(inputPath)) === input.sha256,
        `${maker.id} vendor input ${input.path} does not match its reviewed digest.`,
      );
      verifiedInputCount += 1;
      if (input.disposition === "redistributed-code-source") {
        redistributedInputCount += 1;
      }
    }
  }
  return { verifiedInputCount, redistributedInputCount };
}

async function listWebpackBuildFiles(root, relativeDirectory = "") {
  const result = [];
  const directory = path.join(
    root,
    ...relativeDirectory.split("/").filter(Boolean),
  );
  const entries = (await readdir(directory, { withFileTypes: true })).sort(
    (left, right) => compareCodeUnits(left.name, right.name),
  );
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    assert(
      !entry.isSymbolicLink(),
      `webpack build output cannot contain a symbolic link: ${relativePath}.`,
    );
    if (entry.isDirectory()) {
      result.push(...(await listWebpackBuildFiles(root, relativePath)));
      continue;
    }
    assert(
      entry.isFile(),
      `webpack build output must be a regular file: ${relativePath}.`,
    );
    result.push(relativePath);
  }
  return result;
}

async function loadWebpackCompilationProof({
  bundleRoot,
  files,
  compilationProof,
  compilationProofFiles: expectedCompilationProofFiles,
}) {
  const proofPaths = files.filter(
    (filePath) => isWebpackCompilationProofPath(filePath),
  );
  assert(proofPaths.length > 0, "webpack build has no compilation proof.");

  const assetsByPath = new Map();
  const compilationProofFiles = [];
  for (const proofPath of proofPaths) {
    const proofBytes = await readContainedRegularSource(
      bundleRoot,
      proofPath,
      `webpack compilation proof ${proofPath}`,
    );
    let proof;
    try {
      proof = JSON.parse(proofBytes.toString("utf8"));
    } catch (error) {
      throw new Error(
        `Invalid production license input: webpack compilation proof ${proofPath} is not valid JSON.`,
        { cause: error },
      );
    }
    validateWebpackCompilationProof(
      proof,
      `webpack compilation proof ${proofPath}`,
    );
    const canonicalProofBytes = serializeWebpackCompilationProof(proof);
    assert(
      proofBytes.equals(canonicalProofBytes),
      `webpack compilation proof ${proofPath} does not use canonical serialized bytes.`,
    );
    assert(
      path.posix.basename(proofPath) === webpackCompilationProofFileName(proof),
      `webpack compilation proof ${proofPath} does not use its canonical compiler-proof filename.`,
    );
    compilationProofFiles.push(
      compilationAssetRecord(proofPath, proofBytes),
    );
    const proofDirectory = path.posix.dirname(proofPath);
    for (const asset of proof.assets) {
      const relativePath =
        proofDirectory === "."
          ? asset.relativePath
          : path.posix.join(proofDirectory, asset.relativePath);
      assert(
        isSafeRelativePath(relativePath),
        `webpack compilation proof ${proofPath} contains an escaping asset path.`,
      );
      assert(
        !assetsByPath.has(relativePath),
        `webpack compilation proofs contain duplicate asset ${relativePath}.`,
      );
      assetsByPath.set(relativePath, { ...asset, relativePath });
    }
  }

  const actualAssetPaths = files
    .filter((filePath) => !isWebpackCompilationProofPath(filePath))
    .sort(compareCodeUnits);
  const provenAssetPaths = [...assetsByPath.keys()].sort(compareCodeUnits);
  assert(
    JSON.stringify(actualAssetPaths) === JSON.stringify(provenAssetPaths),
    `webpack compilation proof inventory differs from build output (actual: ${actualAssetPaths.join(", ")}; proven: ${provenAssetPaths.join(", ")}).`,
  );

  const assets = [];
  const bytesByPath = new Map();
  for (const relativePath of actualAssetPaths) {
    const bytes = await readContainedRegularSource(
      bundleRoot,
      relativePath,
      `webpack compilation asset ${relativePath}`,
    );
    const actual = compilationAssetRecord(relativePath, bytes);
    const expected = assetsByPath.get(relativePath);
    assert(
      expected.sha256 === actual.sha256 &&
        expected.sizeBytes === actual.sizeBytes,
      `${relativePath.endsWith(".js") ? "bundle" : "asset"} ${relativePath} differs from its webpack compilation proof.`,
    );
    assets.push(actual);
    bytesByPath.set(relativePath, bytes);
  }

  const carrierProof = normalizedCompilationProof(assets);
  if (compilationProof !== undefined) {
    validateWebpackCompilationProof(
      compilationProof,
      "in-memory webpack compilation proof",
    );
    assert(
      JSON.stringify(compilationProof) === JSON.stringify(carrierProof),
      "webpack build proof differs from the compiler-emitted in-memory proof.",
    );
  }
  const sortedProofFiles = compilationProofFiles.sort((left, right) =>
    compareCodeUnits(left.relativePath, right.relativePath),
  );
  if (expectedCompilationProofFiles !== undefined) {
    const expectedProofFiles = expectedCompilationProofFiles;
    assert(
      Array.isArray(expectedProofFiles),
      "compiler-proof carrier inventory must be an array.",
    );
    for (const [index, record] of expectedProofFiles.entries()) {
      const label = `compiler-proof carrier inventory[${index}]`;
      assertExactKeys(record, ["relativePath", "sha256", "sizeBytes"], label);
      assert(
        isSafeRelativePath(record.relativePath) &&
          isWebpackCompilationProofPath(record.relativePath),
        `${label}.relativePath must name a canonical compiler-proof carrier.`,
      );
      assert(
        SHA256_PATTERN.test(record.sha256) &&
          Number.isSafeInteger(record.sizeBytes) &&
          record.sizeBytes >= 0,
        `${label} has invalid file identity.`,
      );
      assert(
        path.posix.basename(record.relativePath) ===
          `html-writer-compilation-proof-${record.sha256}.json`,
        `${label} does not use its canonical compiler-proof filename.`,
      );
      if (index > 0) {
        assert(
          compareCodeUnits(
            expectedProofFiles[index - 1].relativePath,
            record.relativePath,
          ) < 0,
          "compiler-proof carrier inventory must be uniquely sorted.",
        );
      }
    }
    assert(
      JSON.stringify(expectedProofFiles) === JSON.stringify(sortedProofFiles),
      "webpack compiler-proof carrier inventory differs from the parent-only build proof.",
    );
  }
  return {
    assets,
    bytesByPath,
    proofFiles: sortedProofFiles,
  };
}

function safeWebpackSourcePath(source) {
  assert(
    typeof source === "string" &&
      source.length > 0 &&
      !source.includes("\\") &&
      !source.includes("\0"),
    `invalid webpack source identifier ${String(source)}.`,
  );
  const match = /^webpack:\/\/[^/]+\/(.+)$/.exec(source);
  assert(match, `unknown webpack source: ${source}.`);
  return match[1];
}

function longestLockPathForSource(sourcePath, lockPaths) {
  return lockPaths.find(
    (lockPath) =>
      sourcePath === lockPath || sourcePath.startsWith(`${lockPath}/`),
  );
}

function assertLicenseManifestOwnsPackage({
  lockPath,
  expectedReason,
  licensePackages,
  packageLock,
}) {
  const packageEntry = licensePackages.get(lockPath);
  const locked = packageLock.packages?.[lockPath];
  assert(
    isRecord(locked),
    `webpack source resolves to an unknown lockfile path ${lockPath}.`,
  );
  const packageName = packageNameFromLockPath(lockPath, locked);
  assert(
    packageEntry,
    `${packageName} at ${lockPath} is absent from the production license manifest.`,
  );
  assert(
    packageEntry.name === packageName &&
      packageEntry.version === locked.version &&
      packageEntry.integrity === (locked.integrity ?? null),
    `${packageName} at ${lockPath} does not match its exact lockfile entry.`,
  );
  assert(
    packageEntry.scopeReasons.includes(expectedReason),
    `${packageName} at ${lockPath} lacks the required ${expectedReason} scope reason.`,
  );
  return packageName;
}

function expectedSourceMapFile(relativeJavaScriptPath) {
  if (relativeJavaScriptPath.startsWith("main/")) {
    return relativeJavaScriptPath.slice("main/".length);
  }
  if (relativeJavaScriptPath.startsWith("renderer/")) {
    return relativeJavaScriptPath.slice("renderer/".length);
  }
  throw new Error(
    `Invalid production license input: webpack JavaScript output is outside main/ or renderer/: ${relativeJavaScriptPath}.`,
  );
}

async function readContainedRegularSource(root, relativePath, label) {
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

function virtualCssPackageNames(contents) {
  return [
    ...new Set(
      [
        ...contents.matchAll(/node_modules\/((?:@[^/"'!\\]+\/)?[^/"'!\\]+)/g),
      ].map((match) => match[1]),
    ),
  ].sort(compareCodeUnits);
}

function assertExactVirtualCssOwners(actual, expected, sourceIdentifier) {
  assert(
    JSON.stringify(actual) ===
      JSON.stringify([...expected].sort(compareCodeUnits)),
    `webpack CSS virtual source has unexpected package owners: ${sourceIdentifier}.`,
  );
}

function classifyVirtualCssSource({
  sourceIdentifier,
  sourcePath,
  sourceContent,
  localContent,
  allSourceIdentifiers,
}) {
  const queryIndex = sourcePath.indexOf("?");
  const withoutQuery =
    queryIndex < 0 ? sourcePath : sourcePath.slice(0, queryIndex);
  if (!withoutQuery.endsWith(".css") || sourceContent === localContent) {
    return null;
  }

  const packageNames = virtualCssPackageNames(sourceContent);
  if (queryIndex < 0) {
    const requiredFragments = [
      "import ___CSS_LOADER_API_SOURCEMAP_IMPORT___",
      "css-loader/dist/runtime/sourceMaps.js",
      "import ___CSS_LOADER_API_IMPORT___",
      "css-loader/dist/runtime/api.js",
      "var ___CSS_LOADER_EXPORT___ =",
      "export default ___CSS_LOADER_EXPORT___;",
    ];
    assert(
      requiredFragments.every((fragment) => sourceContent.includes(fragment)) &&
        sourceContent.includes(JSON.stringify(localContent)),
      `webpack CSS source is neither byte-identical nor a recognized css-loader virtual module: ${sourceIdentifier}.`,
    );
    assertExactVirtualCssOwners(packageNames, ["css-loader"], sourceIdentifier);
    return ["node_modules/css-loader"];
  }

  const query = sourcePath.slice(queryIndex);
  const requiredFragments = [
    "style-loader/dist/runtime/injectStylesIntoStyleTag.js",
    "style-loader/dist/runtime/styleDomAPI.js",
    "style-loader/dist/runtime/insertBySelector.js",
    "style-loader/dist/runtime/setAttributesWithoutAttributes.js",
    "style-loader/dist/runtime/insertStyleElement.js",
    "style-loader/dist/runtime/styleTagTransform.js",
    "css-loader/dist/cjs.js",
    "var update = API(content, options);",
  ];
  assert(
    /^\?[0-9a-f]+$/.test(query) &&
      allSourceIdentifiers.has(sourceIdentifier.slice(0, -query.length)) &&
      requiredFragments.every((fragment) => sourceContent.includes(fragment)),
    `webpack CSS source is neither byte-identical nor a recognized style-loader virtual module: ${sourceIdentifier}.`,
  );
  assertExactVirtualCssOwners(
    packageNames,
    ["css-loader", "style-loader"],
    sourceIdentifier,
  );
  return ["node_modules/css-loader", "node_modules/style-loader"];
}

async function assertLocalWebpackSource({
  root,
  sourceIdentifier,
  sourcePath,
  sourceContent,
  allSourceIdentifiers,
}) {
  assert(
    sourcePath.startsWith("./") && !sourcePath.startsWith("./node_modules/"),
    `unknown webpack source: ${sourceIdentifier}.`,
  );
  const withoutQuery = sourcePath.slice(2).split("?", 1)[0];
  assert(
    isSafeRelativePath(withoutQuery),
    `webpack local source path is unsafe: ${sourceIdentifier}.`,
  );
  const localBytes = await readContainedRegularSource(
    root,
    withoutQuery,
    `webpack local source ${sourceIdentifier}`,
  );
  const sourceBytes = Buffer.from(sourceContent, "utf8");
  if (sourceBytes.equals(localBytes)) {
    return { relativePath: withoutQuery, virtualOwnerLockPaths: [] };
  }
  const localContent = localBytes.toString("utf8");
  assert(
    Buffer.from(localContent, "utf8").equals(localBytes),
    `webpack local source is not exact UTF-8 text: ${sourceIdentifier}.`,
  );
  const virtualOwnerLockPaths = classifyVirtualCssSource({
    sourceIdentifier,
    sourcePath: sourcePath.slice(2),
    sourceContent,
    localContent,
    allSourceIdentifiers,
  });
  assert(
    virtualOwnerLockPaths,
    `webpack local source content differs from its repository file: ${sourceIdentifier}.`,
  );
  return { relativePath: withoutQuery, virtualOwnerLockPaths };
}

export async function verifyWebpackBundleLicenseCoverage({
  root = repositoryRoot,
  bundleRoot,
  licenseManifest,
  compilationProof,
  compilationProofFiles,
} = {}) {
  assert(
    typeof bundleRoot === "string" && path.isAbsolute(bundleRoot),
    "webpack bundle root must be an absolute path.",
  );
  const packageLock = JSON.parse(
    await readFile(path.join(root, "package-lock.json"), "utf8"),
  );
  assert(
    packageLock.lockfileVersion === 3,
    "package-lock.json must use lockfileVersion 3.",
  );
  const manifest =
    licenseManifest ??
    JSON.parse(
      await readFile(
        path.join(root, "third_party", "licenses", GENERATED_MANIFEST),
        "utf8",
      ),
    );
  const licensePackages = packageManifestEntriesByLockPath(manifest);
  const lockPaths = Object.keys(packageLock.packages ?? {})
    .filter((lockPath) => lockPath.startsWith("node_modules/"))
    .sort(
      (left, right) =>
        right.length - left.length || compareCodeUnits(left, right),
    );
  const files = await listWebpackBuildFiles(bundleRoot);
  const verifiedCompilation = await loadWebpackCompilationProof({
    bundleRoot,
    files,
    compilationProof,
    compilationProofFiles,
  });
  const javaScriptFiles = files.filter((filePath) => filePath.endsWith(".js"));
  const sourceMapFiles = new Set(
    files.filter((filePath) => filePath.endsWith(".js.map")),
  );
  assert(
    javaScriptFiles.length > 0,
    "webpack build contains no JavaScript output.",
  );

  const packageLockPaths = new Set();
  const externals = new Set();
  const localSources = new Set();
  const bundles = [];
  for (const relativePath of javaScriptFiles) {
    const javaScript = verifiedCompilation.bytesByPath.get(relativePath);
    assert(
      Buffer.isBuffer(javaScript),
      `webpack compilation proof omitted ${relativePath}.`,
    );
    const relativeMapPath = `${relativePath}.map`;
    if (!sourceMapFiles.has(relativeMapPath)) {
      assert(
        javaScript.length === 0,
        `non-empty webpack bundle ${relativePath} has no source map.`,
      );
      bundles.push({
        relativePath,
        sha256: sha256(javaScript),
        sizeBytes: 0,
        sourceMap: null,
      });
      continue;
    }

    const sourceMappingUrl = /\/\/# sourceMappingURL=([^\r\n]+)\s*$/.exec(
      javaScript.toString("utf8"),
    );
    assert(
      sourceMappingUrl?.[1] === path.posix.basename(relativeMapPath),
      `webpack bundle ${relativePath} does not bind its adjacent source map.`,
    );
    const sourceMapBytes =
      verifiedCompilation.bytesByPath.get(relativeMapPath);
    assert(
      Buffer.isBuffer(sourceMapBytes),
      `webpack compilation proof omitted ${relativeMapPath}.`,
    );
    let sourceMap;
    try {
      sourceMap = JSON.parse(sourceMapBytes.toString("utf8"));
    } catch (error) {
      throw new Error(
        `Invalid production license input: webpack source map ${relativeMapPath} is not valid JSON.`,
        { cause: error },
      );
    }
    assert(
      isRecord(sourceMap),
      `webpack source map ${relativeMapPath} must be an object.`,
    );
    assert(
      sourceMap.version === 3,
      `webpack source map ${relativeMapPath} must use version 3.`,
    );
    assert(
      sourceMap.file === expectedSourceMapFile(relativePath),
      `webpack source map ${relativeMapPath} names the wrong JavaScript output.`,
    );
    assert(
      sourceMap.sourceRoot === "",
      `webpack source map ${relativeMapPath} must have an empty sourceRoot.`,
    );
    assert(
      Array.isArray(sourceMap.sources) && sourceMap.sources.length > 0,
      `webpack source map ${relativeMapPath} has no sources.`,
    );
    assert(
      Array.isArray(sourceMap.sourcesContent) &&
        sourceMap.sourcesContent.length === sourceMap.sources.length &&
        sourceMap.sourcesContent.every(
          (contents) => typeof contents === "string",
        ),
      `webpack source map ${relativeMapPath} has incomplete sourcesContent.`,
    );
    assert(
      Array.isArray(sourceMap.names) &&
        typeof sourceMap.mappings === "string" &&
        sourceMap.mappings.length > 0,
      `webpack source map ${relativeMapPath} is incomplete.`,
    );

    const allSourceIdentifiers = new Set(sourceMap.sources);
    for (const [sourceIndex, sourceIdentifier] of sourceMap.sources.entries()) {
      const sourceContent = sourceMap.sourcesContent[sourceIndex];
      const sourcePath = safeWebpackSourcePath(sourceIdentifier);
      if (sourcePath.startsWith("./node_modules/")) {
        const packageSource = sourcePath.slice(2).split("?", 1)[0];
        assert(
          isSafeRelativePath(packageSource),
          `webpack package source path is unsafe: ${sourceIdentifier}.`,
        );
        const ownerLockPath = longestLockPathForSource(
          packageSource,
          lockPaths,
        );
        assert(
          ownerLockPath,
          `webpack package source has no exact lockfile owner: ${sourceIdentifier}.`,
        );
        const locked = packageLock.packages[ownerLockPath];
        assertLicenseManifestOwnsPackage({
          lockPath: ownerLockPath,
          expectedReason:
            locked.dev === true
              ? "webpack-source-map"
              : "npm-production-closure",
          licensePackages,
          packageLock,
        });
        const installedBytes = await readContainedRegularSource(
          root,
          packageSource,
          `webpack package source ${sourceIdentifier}`,
        );
        assert(
          Buffer.from(sourceContent, "utf8").equals(installedBytes),
          `webpack package source content differs from its installed locked file: ${sourceIdentifier}.`,
        );
        packageLockPaths.add(ownerLockPath);
        continue;
      }
      if (
        sourcePath === "webpack/bootstrap" ||
        sourcePath === "webpack/startup" ||
        sourcePath.startsWith("webpack/runtime/")
      ) {
        const webpackLockPath = "node_modules/webpack";
        assertLicenseManifestOwnsPackage({
          lockPath: webpackLockPath,
          expectedReason: "webpack-runtime",
          licensePackages,
          packageLock,
        });
        packageLockPaths.add(webpackLockPath);
        continue;
      }
      const external = /^external (?:node-commonjs|commonjs2) "([^"]+)"$/.exec(
        sourcePath,
      );
      if (external) {
        const moduleName = external[1];
        if (moduleName === "electron") {
          const electronLockPath = "node_modules/electron";
          assertLicenseManifestOwnsPackage({
            lockPath: electronLockPath,
            expectedReason: "electron-runtime",
            licensePackages,
            packageLock,
          });
          packageLockPaths.add(electronLockPath);
        } else {
          assert(
            nodeBuiltinNames.has(moduleName),
            `webpack source map contains an unknown external module: ${moduleName}.`,
          );
        }
        externals.add(moduleName);
        continue;
      }
      const localSource = await assertLocalWebpackSource({
        root,
        sourceIdentifier,
        sourcePath,
        sourceContent,
        allSourceIdentifiers,
      });
      localSources.add(localSource.relativePath);
      for (const ownerLockPath of localSource.virtualOwnerLockPaths) {
        assertLicenseManifestOwnsPackage({
          lockPath: ownerLockPath,
          expectedReason: "webpack-source-map",
          licensePackages,
          packageLock,
        });
        packageLockPaths.add(ownerLockPath);
      }
    }
    bundles.push({
      relativePath,
      sha256: sha256(javaScript),
      sizeBytes: javaScript.length,
      sourceMap: relativeMapPath,
    });
    sourceMapFiles.delete(relativeMapPath);
  }
  assert(
    sourceMapFiles.size === 0,
    `webpack build contains source maps without JavaScript outputs: ${[
      ...sourceMapFiles,
    ]
      .sort(compareCodeUnits)
      .join(", ")}.`,
  );
  return {
    bundles,
    compilationAssets: verifiedCompilation.assets,
    compilationProofFiles: verifiedCompilation.proofFiles,
    packageLockPaths: [...packageLockPaths].sort(compareCodeUnits),
    externals: [...externals].sort(compareCodeUnits),
    localSources: [...localSources].sort(compareCodeUnits),
  };
}

function classifyMakerResult(result) {
  assert(
    isRecord(result) && Array.isArray(result.artifacts),
    "every Forge make result must contain artifacts.",
  );
  const names = result.artifacts.map((artifact) => path.basename(artifact));
  if (names.length === 1) {
    const kind = classifyMakerArtifact(names[0]);
    if (kind) {
      return kind;
    }
  }
  throw new Error(
    `Invalid production license input: Forge make result cannot be tied to a classified maker: ${names.sort(compareCodeUnits).join(", ")}.`,
  );
}

export async function verifyMakerResultProvenance({
  root = repositoryRoot,
  platform,
  makeResults,
  contract = loadMakerProvenanceContractSync({ root }),
  licenseManifest,
}) {
  validateMakerProvenanceContract(contract);
  assert(
    platform === "darwin" || platform === "win32",
    `unsupported maker provenance platform ${String(platform)}.`,
  );
  assert(
    Array.isArray(makeResults) && makeResults.length > 0,
    "Forge must return at least one maker result.",
  );
  await verifyMakerPayloadInputs({ root, contract, licenseManifest });
  const expectedMakers = contract.makers
    .filter((maker) => maker.platforms.includes(platform))
    .map((maker) => maker.id)
    .sort(compareCodeUnits);
  const observedMakers = new Set();
  for (const result of makeResults) {
    assert(
      result.platform === platform,
      "one Forge run may verify maker results for only one platform.",
    );
    const makerId = classifyMakerResult(result);
    assert(
      expectedMakers.includes(makerId),
      `Forge produced an unclassified ${makerId} result for ${platform}.`,
    );
    assert(
      !observedMakers.has(makerId),
      `Forge produced duplicate ${makerId} results.`,
    );
    observedMakers.add(makerId);
    const maker = contract.makers.find((candidate) => candidate.id === makerId);
    assert(maker, `Forge produced an unclassified maker result: ${makerId}.`);
    assert(
      maker.classification === "format-only",
      `${makerId} owns executable payloads, but no output provenance verifier is implemented for it.`,
    );
  }
  assert(
    JSON.stringify([...observedMakers].sort(compareCodeUnits)) ===
      JSON.stringify(expectedMakers),
    `Forge maker results do not match the classified ${platform} makers.`,
  );
  return { makers: expectedMakers };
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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const checkOnly = process.argv.includes("--check");
  assert(
    process.argv.slice(2).every((argument) => argument === "--check"),
    "usage: node scripts/production-licenses.mjs [--check]",
  );
  const manifest = checkOnly
    ? await verifyProductionLicenseSet()
    : await writeProductionLicenseSet();
  console.log(
    `${checkOnly ? "Verified" : "Prepared"} ${manifest.packageCount} production dependencies and ${manifest.uniqueLicenseTextCount} distinct license texts.`,
  );
}
