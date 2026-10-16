import { readFileSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { classifyMakerArtifact } from "./artifact-finalizer.mjs";
import { isSafeRelativePath } from "./release-manifest.mjs";
import {
  GENERATED_MANIFEST,
  MAKER_PROVENANCE_PATH,
  MAKER_PROVENANCE_SCHEMA_PATH,
  SHA256_PATTERN,
  assert,
  assertExactKeys,
  compareCodeUnits,
  installedPackageDirectory,
  isRecord,
  packageManifestEntriesByLockPath,
  packageNameFromLockPath,
  repositoryRoot,
  sha256,
} from "./production-licenses-shared.mjs";

function validatePayloadOwner(value, label) {
  assertExactKeys(
    value,
    ["integrity", "licenseSha256", "lockPath", "name", "version"],
    label,
  );
  validateLockedPackageReference(value, label);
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
  validateLockedPackageReference(value, label);
}

function validateLockedPackageReference(value, label) {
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
