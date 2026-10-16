import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  hashFile,
  isCanonicalReceiptDateTime,
  nativeReceiptFileName,
  validateNativeReleaseReceipt,
  verifyNativeReceiptArtifactFacts,
  verifyNativeReceiptArtifacts,
} from "./release-receipt.mjs";
import { isExplicitlyRedistributedPackage } from "../production-licenses.mjs";

export const RELEASE_BUNDLE_RECEIPT_SCHEMA =
  "https://raw.githubusercontent.com/sicxz/html-writer/v0.2.0-beta.1/config/release-bundle-receipt.schema.json";

const digestPattern = /^[a-f0-9]{64}$/;
const shaPattern = /^[a-f0-9]{40,64}$/;
const checksumLinePattern = /^([a-f0-9]{64})  ([A-Za-z0-9][A-Za-z0-9.-]+)$/;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Invalid release bundle: ${message}`);
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertExactKeys(value, expectedKeys, label) {
  assert(isObject(value), `${label} must be an object.`);
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} must contain exactly ${expected.join(", ")}.`,
  );
}

function normalizeLockPath(lockPath) {
  return lockPath.replaceAll("\\", "/");
}

function packageNameFromLockPath(lockPath, packageInfo) {
  if (typeof packageInfo.name === "string" && packageInfo.name.length > 0) {
    return packageInfo.name;
  }
  const normalized = normalizeLockPath(lockPath);
  const marker = "node_modules/";
  const index = normalized.lastIndexOf(marker);
  const remainder = index >= 0 ? normalized.slice(index + marker.length) : normalized;
  const segments = remainder.split("/");
  return segments[0]?.startsWith("@")
    ? segments.slice(0, 2).join("/")
    : segments[0];
}

function componentReference(lockPath, name, version) {
  return lockPath.length === 0
    ? `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`
    : `urn:html-writer:npm-lock:${encodeURIComponent(lockPath)}@${encodeURIComponent(version)}`;
}

function packageUrl(name, version) {
  const encodedName = name.startsWith("@")
    ? `${encodeURIComponent(name.split("/")[0])}/${encodeURIComponent(name.split("/")[1])}`
    : encodeURIComponent(name);
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function integrityHash(integrity) {
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    return undefined;
  }
  try {
    return {
      alg: "SHA-512",
      content: Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex"),
    };
  } catch {
    return undefined;
  }
}

function resolveLockedDependency(packages, ownerPath, dependencyName) {
  let cursor = normalizeLockPath(ownerPath);
  while (true) {
    const candidate = cursor
      ? `${cursor}/node_modules/${dependencyName}`
      : `node_modules/${dependencyName}`;
    if (packages[candidate]) {
      return candidate;
    }
    if (!cursor) {
      return undefined;
    }
    const nestedNodeModules = cursor.lastIndexOf("/node_modules/");
    cursor = nestedNodeModules >= 0 ? cursor.slice(0, nestedNodeModules) : "";
  }
}

function packageDependencyNames(packageInfo) {
  return new Set([
    ...Object.keys(packageInfo.dependencies ?? {}),
    ...Object.keys(packageInfo.optionalDependencies ?? {}),
    ...Object.keys(packageInfo.peerDependencies ?? {}),
  ]);
}

export function generateCycloneDxSbom(packageLock) {
  assert(packageLock?.lockfileVersion === 3, "package-lock.json must use lockfileVersion 3.");
  assert(isObject(packageLock.packages), "package-lock.json packages map is missing.");
  const root = packageLock.packages[""];
  assert(isObject(root), "package-lock.json root package is missing.");
  assert(typeof root.name === "string" && typeof root.version === "string", "root package name and version are required.");

  const entries = Object.entries(packageLock.packages)
    .filter(([lockPath]) => lockPath.length > 0)
    .sort(([left], [right]) => left.localeCompare(right));
  const references = new Map();
  references.set("", componentReference("", root.name, root.version));
  for (const [lockPath, packageInfo] of entries) {
    const name = packageNameFromLockPath(lockPath, packageInfo);
    assert(name && typeof packageInfo.version === "string", `lock entry ${lockPath} is missing identity.`);
    references.set(lockPath, componentReference(lockPath, name, packageInfo.version));
  }

  const components = entries.map(([lockPath, packageInfo]) => {
    const name = packageNameFromLockPath(lockPath, packageInfo);
    const isPackagedElectronRuntime =
      lockPath === "node_modules/electron" && name === "electron";
    const isRedistributedRuntime = isExplicitlyRedistributedPackage(lockPath);
    const component = {
      type: "library",
      "bom-ref": references.get(lockPath),
      name,
      version: packageInfo.version,
      scope: isRedistributedRuntime
        ? "required"
        : packageInfo.dev
        ? "excluded"
        : packageInfo.optional
          ? "optional"
          : "required",
      purl: packageUrl(name, packageInfo.version),
      properties: [
        { name: "npm:lock-path", value: lockPath },
        { name: "npm:development", value: String(Boolean(packageInfo.dev)) },
        ...(isPackagedElectronRuntime
          ? [
              {
                name: "html-writer:packaged-desktop-runtime",
                value: "true",
              },
            ]
          : []),
      ],
    };
    const hash = integrityHash(packageInfo.integrity);
    if (hash) {
      component.hashes = [hash];
    }
    if (typeof packageInfo.license === "string" && packageInfo.license.length > 0) {
      component.licenses = [{ license: { name: packageInfo.license } }];
    }
    if (typeof packageInfo.resolved === "string" && /^https:\/\//.test(packageInfo.resolved)) {
      component.externalReferences = [
        { type: "distribution", url: packageInfo.resolved },
      ];
    }
    return component;
  });

  const dependencyEntries = [["", root], ...entries].map(
    ([lockPath, packageInfo]) => {
      const dependencyPaths = [...packageDependencyNames(packageInfo)]
        .map((dependencyName) =>
          resolveLockedDependency(packageLock.packages, lockPath, dependencyName),
        )
        .filter(Boolean);
      if (lockPath === "") {
        for (const dependencyName of Object.keys(
          packageInfo.devDependencies ?? {},
        )) {
          const dependencyPath = resolveLockedDependency(
            packageLock.packages,
            lockPath,
            dependencyName,
          );
          if (
            dependencyPath &&
            isExplicitlyRedistributedPackage(dependencyPath)
          ) {
            dependencyPaths.push(dependencyPath);
          }
        }
      }
      const dependencies = dependencyPaths
        .map((dependencyPath) => references.get(dependencyPath))
        .filter(Boolean)
        .sort();
      return {
        ref: references.get(lockPath),
        dependsOn: [...new Set(dependencies)],
      };
    },
  );

  const lockDigest = createHash("sha256")
    .update(JSON.stringify(packageLock))
    .digest("hex");
  const uuidHex = createHash("sha256")
    .update(`html-writer:${root.version}:${lockDigest}`)
    .digest("hex")
    .slice(0, 32);
  const uuid = `${uuidHex.slice(0, 8)}-${uuidHex.slice(8, 12)}-4${uuidHex.slice(13, 16)}-a${uuidHex.slice(17, 20)}-${uuidHex.slice(20)}`;

  return {
    $schema: "https://cyclonedx.org/schema/bom-1.6.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:${uuid}`,
    version: 1,
    metadata: {
      component: {
        type: "application",
        "bom-ref": references.get(""),
        name: root.name,
        version: root.version,
        purl: packageUrl(root.name, root.version),
      },
      properties: [
        { name: "html-writer:source", value: "package-lock.json" },
        { name: "html-writer:lock-sha256", value: lockDigest },
        { name: "html-writer:includes-development-dependencies", value: "true" },
      ],
    },
    components,
    dependencies: dependencyEntries,
  };
}

function escapeMarkdownCell(value) {
  return String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function generateDependencyInventory(packageLock) {
  assert(packageLock?.lockfileVersion === 3, "package-lock.json must use lockfileVersion 3.");
  const entries = Object.entries(packageLock.packages ?? {})
    .filter(([lockPath]) => lockPath.length > 0)
    .map(([lockPath, packageInfo]) => ({
      name: packageNameFromLockPath(lockPath, packageInfo),
      version: packageInfo.version,
      license: packageInfo.license ?? "Not declared in lockfile",
      scope: packageInfo.dev ? "build" : "runtime",
      lockPath,
    }))
    .sort((left, right) =>
      `${left.name}@${left.version}:${left.lockPath}`.localeCompare(
        `${right.name}@${right.version}:${right.lockPath}`,
      ),
    );
  const lines = [
    "# Generated dependency inventory",
    "",
    "This release inventory is generated from the locked dependency graph. It is not a substitute for the license texts shipped in `THIRD_PARTY_NOTICES.md` and `third_party/licenses/`.",
    "",
    `Locked package entries: ${entries.length}`,
    "",
    "| Package | Version | Scope | License | Lock path |",
    "| --- | --- | --- | --- | --- |",
    ...entries.map(
      (entry) =>
        `| ${escapeMarkdownCell(entry.name)} | ${escapeMarkdownCell(entry.version)} | ${entry.scope} | ${escapeMarkdownCell(entry.license)} | \`${escapeMarkdownCell(entry.lockPath)}\` |`,
    ),
    "",
  ];
  return lines.join("\n");
}

export function releaseMetadataNames(manifest) {
  const prefix = `${manifest.product.artifactBaseName}-${manifest.product.version}`;
  return {
    sbom: `${prefix}.cdx.json`,
    dependencyInventory: `${prefix}-dependency-inventory.md`,
    releaseReceipt: `${prefix}-release-receipt.json`,
    checksums: "SHA256SUMS.txt",
  };
}

export function expectedReleaseBundleNames(manifest) {
  const metadata = releaseMetadataNames(manifest);
  return [
    ...manifest.targets.flatMap((target) =>
      target.artifacts.map((artifact) => artifact.fileName),
    ),
    ...manifest.targets.map((target) => nativeReceiptFileName(manifest, target.id)),
    metadata.sbom,
    metadata.dependencyInventory,
    metadata.releaseReceipt,
    metadata.checksums,
  ].sort();
}

async function listRegularFiles(root) {
  const result = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Release input contains a symbolic link: ${filePath}`);
      }
      if (entry.isDirectory()) {
        await visit(filePath);
      } else if (entry.isFile()) {
        result.push(filePath);
      } else {
        throw new Error(`Release input contains a non-regular entry: ${filePath}`);
      }
    }
  }
  await visit(root);
  return result;
}

function findUniqueFile(paths, fileName) {
  const matches = paths.filter((filePath) => path.basename(filePath) === fileName);
  assert(matches.length === 1, `${fileName} must appear exactly once; found ${matches.length}.`);
  return matches[0];
}

export function validateAggregateReceipt(receipt, manifest, options = {}) {
  assertExactKeys(receipt, ["$schema", "schemaVersion", "state", "source", "workflow", "targets", "artifacts", "materials", "createdAt"], "aggregate receipt");
  assert(receipt.$schema === RELEASE_BUNDLE_RECEIPT_SCHEMA, "aggregate receipt schema is not canonical.");
  assert(receipt.schemaVersion === 1, "aggregate receipt schemaVersion must be 1.");
  assert(receipt.state === "assembled-candidate", "aggregate receipt state is invalid.");
  assertExactKeys(receipt.source, ["repository", "tag", "commit", "version"], "aggregate source");
  assert(receipt.source.version === manifest.product.version, "aggregate version differs from the manifest.");
  assert(receipt.source.tag === `v${manifest.product.version}`, "aggregate tag differs from the manifest.");
  assert(shaPattern.test(receipt.source.commit), "aggregate source commit is invalid.");
  assert(/^[^/]+\/[^/]+$/.test(receipt.source.repository), "aggregate repository is invalid.");
  if (options.commit) {
    assert(receipt.source.commit === options.commit, "aggregate source commit does not match.");
  }
  if (options.repository) {
    assert(receipt.source.repository === options.repository, "aggregate repository does not match.");
  }
  assertExactKeys(receipt.workflow, ["runId", "runAttempt", "draftAssemblyActor", "event"], "aggregate workflow");
  assert(
    typeof receipt.workflow.runId === "string" &&
      /^[1-9][0-9]*$/.test(receipt.workflow.runId),
    "aggregate workflow run ID is invalid.",
  );
  assert(Number.isInteger(receipt.workflow.runAttempt) && receipt.workflow.runAttempt > 0, "aggregate workflow attempt is invalid.");
  assert(typeof receipt.workflow.draftAssemblyActor === "string" && receipt.workflow.draftAssemblyActor.length > 0, "aggregate workflow actor is missing.");
  assert(receipt.workflow.event === "push", "aggregate workflow event must be push.");
  if (options.workflowRunId !== undefined) {
    assert(receipt.workflow.runId === String(options.workflowRunId), "aggregate workflow run ID does not match.");
  }

  assert(Array.isArray(receipt.targets) && receipt.targets.length === manifest.targets.length, "aggregate receipt must contain every target receipt.");
  const targetIds = new Set();
  for (const nativeReceipt of receipt.targets) {
    validateNativeReleaseReceipt(nativeReceipt, manifest, {
      commit: receipt.source.commit,
      targetId: nativeReceipt?.target?.id,
      workflowRunId: receipt.workflow.runId,
    });
    assert(nativeReceipt.build.repository === receipt.source.repository, "native receipt repository differs from aggregate source.");
    assert(!targetIds.has(nativeReceipt.target.id), `aggregate target ${nativeReceipt.target.id} is duplicated.`);
    targetIds.add(nativeReceipt.target.id);
  }
  for (const target of manifest.targets) {
    assert(targetIds.has(target.id), `aggregate receipt omitted target ${target.id}.`);
  }

  const expectedArtifacts = receipt.targets
    .flatMap((nativeReceipt) =>
      nativeReceipt.artifacts.map((artifact) => ({
        targetId: nativeReceipt.target.id,
        ...artifact,
      })),
    )
    .sort((left, right) => left.fileName.localeCompare(right.fileName));
  assert(Array.isArray(receipt.artifacts) && receipt.artifacts.length === expectedArtifacts.length, "aggregate artifact count is invalid.");
  const actualArtifacts = [...receipt.artifacts].sort((left, right) =>
    left.fileName.localeCompare(right.fileName),
  );
  for (const artifact of actualArtifacts) {
    assertExactKeys(artifact, ["targetId", "kind", "fileName", "sha256", "sizeBytes", "signingClass", "smokeStatus", "visibilityEvidence", "verificationResults"], "aggregate artifact");
  }
  assert(JSON.stringify(actualArtifacts) === JSON.stringify(expectedArtifacts), "aggregate artifacts differ from native receipts.");

  const metadata = releaseMetadataNames(manifest);
  assert(Array.isArray(receipt.materials) && receipt.materials.length === 2, "aggregate materials must contain the SBOM and dependency inventory.");
  const expectedMaterials = new Map([
    [metadata.sbom, "cyclonedx-sbom"],
    [metadata.dependencyInventory, "dependency-inventory"],
  ]);
  for (const material of receipt.materials) {
    assertExactKeys(material, ["kind", "fileName", "sha256", "sizeBytes"], "aggregate material");
    assert(expectedMaterials.get(material.fileName) === material.kind, `${material.fileName} is not a canonical material.`);
    assert(digestPattern.test(material.sha256), `${material.fileName} has an invalid digest.`);
    assert(Number.isSafeInteger(material.sizeBytes) && material.sizeBytes > 0, `${material.fileName} has an invalid size.`);
    expectedMaterials.delete(material.fileName);
  }
  assert(expectedMaterials.size === 0, "aggregate receipt omitted a required material.");
  assert(
    isCanonicalReceiptDateTime(receipt.createdAt),
    "aggregate createdAt must be a canonical UTC ISO date-time.",
  );
  return receipt;
}

function assertSeparateRoots(inputRoot, outputRoot) {
  const input = path.resolve(inputRoot);
  const output = path.resolve(outputRoot);
  const relativeInput = path.relative(input, output);
  const relativeOutput = path.relative(output, input);
  assert(input !== output, "input and output roots must differ.");
  assert(relativeInput.startsWith("..") && relativeOutput.startsWith(".."), "input and output roots must not contain one another.");
}

async function replaceDirectoryAtomically(stagingRoot, outputRoot) {
  const previousRoot = `${outputRoot}.previous-${randomUUID()}`;
  let movedPrevious = false;
  try {
    try {
      await rename(outputRoot, previousRoot);
      movedPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
    try {
      await rename(stagingRoot, outputRoot);
    } catch (error) {
      if (movedPrevious) {
        await rename(previousRoot, outputRoot);
      }
      throw error;
    }
    if (movedPrevious) {
      await rm(previousRoot, { force: true, recursive: true });
    }
  } finally {
    await rm(stagingRoot, { force: true, recursive: true });
  }
}

export async function assembleReleaseBundle({
  manifest,
  packageLock,
  inputRoot,
  outputRoot,
  repository,
  tag,
  commit,
  workflowRunId,
  workflowRunAttempt,
  actor,
  event = "push",
  createdAt = new Date().toISOString(),
}) {
  assertSeparateRoots(inputRoot, outputRoot);
  assert(tag === `v${manifest.product.version}`, "tag does not match the release manifest.");
  assert(shaPattern.test(commit), "source commit must be a full lowercase hexadecimal SHA.");
  assert(/^[^/]+\/[^/]+$/.test(repository), "repository must have owner/name form.");
  assert(String(workflowRunId).match(/^[1-9][0-9]*$/), "workflow run ID is invalid.");
  assert(Number.isInteger(Number(workflowRunAttempt)) && Number(workflowRunAttempt) > 0, "workflow attempt is invalid.");
  assert(typeof actor === "string" && actor.length > 0, "workflow actor is required.");
  assert(event === "push", "release bundle can only be assembled for a push event.");

  const inputPaths = await listRegularFiles(path.resolve(inputRoot));
  const nativeReceipts = [];
  const artifactSources = [];
  for (const target of manifest.targets) {
    const receiptName = nativeReceiptFileName(manifest, target.id);
    const receiptPath = findUniqueFile(inputPaths, receiptName);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    validateNativeReleaseReceipt(receipt, manifest, { commit, targetId: target.id, workflowRunId });
    assert(receipt.build.repository === repository, `${target.id} receipt repository does not match.`);
    const artifactPaths = target.artifacts.map((artifact) =>
      findUniqueFile(inputPaths, artifact.fileName),
    );
    await verifyNativeReceiptArtifacts({ receipt, manifest, artifactPaths, commit, workflowRunId });
    nativeReceipts.push(receipt);
    artifactSources.push(...artifactPaths);
  }

  const resolvedOutput = path.resolve(outputRoot);
  const stagingRoot = `${resolvedOutput}.staging-${randomUUID()}`;
  await mkdir(path.dirname(resolvedOutput), { recursive: true });
  await mkdir(stagingRoot, { recursive: false });
  try {
    for (const sourcePath of artifactSources) {
      await copyFile(sourcePath, path.join(stagingRoot, path.basename(sourcePath)));
    }
    for (let index = 0; index < manifest.targets.length; index += 1) {
      const target = manifest.targets[index];
      await writeFile(
        path.join(stagingRoot, nativeReceiptFileName(manifest, target.id)),
        `${JSON.stringify(nativeReceipts[index], null, 2)}\n`,
      );
    }

    const metadataNames = releaseMetadataNames(manifest);
    const sbom = generateCycloneDxSbom(packageLock);
    await writeFile(
      path.join(stagingRoot, metadataNames.sbom),
      `${JSON.stringify(sbom, null, 2)}\n`,
    );
    await writeFile(
      path.join(stagingRoot, metadataNames.dependencyInventory),
      generateDependencyInventory(packageLock),
    );
    const materialSpecifications = [
      { kind: "cyclonedx-sbom", fileName: metadataNames.sbom },
      {
        kind: "dependency-inventory",
        fileName: metadataNames.dependencyInventory,
      },
    ];
    const materials = [];
    for (const material of materialSpecifications) {
      materials.push({
        ...material,
        ...(await hashFile(path.join(stagingRoot, material.fileName))),
      });
    }

    const aggregateReceipt = {
      $schema: RELEASE_BUNDLE_RECEIPT_SCHEMA,
      schemaVersion: 1,
      state: "assembled-candidate",
      source: {
        repository,
        tag,
        commit,
        version: manifest.product.version,
      },
      workflow: {
        runId: String(workflowRunId),
        runAttempt: Number(workflowRunAttempt),
        draftAssemblyActor: actor,
        event,
      },
      targets: nativeReceipts,
      artifacts: nativeReceipts
        .flatMap((receipt) =>
          receipt.artifacts.map((artifact) => ({
            targetId: receipt.target.id,
            ...artifact,
          })),
        )
        .sort((left, right) => left.fileName.localeCompare(right.fileName)),
      materials,
      createdAt,
    };
    validateAggregateReceipt(aggregateReceipt, manifest, { commit, repository, workflowRunId });
    await writeFile(
      path.join(stagingRoot, metadataNames.releaseReceipt),
      `${JSON.stringify(aggregateReceipt, null, 2)}\n`,
    );

    const filesToChecksum = (await listRegularFiles(stagingRoot)).sort((left, right) =>
      path.basename(left).localeCompare(path.basename(right)),
    );
    const checksumLines = [];
    for (const filePath of filesToChecksum) {
      const { sha256 } = await hashFile(filePath);
      checksumLines.push(`${sha256}  ${path.basename(filePath)}`);
    }
    await writeFile(
      path.join(stagingRoot, metadataNames.checksums),
      `${checksumLines.join("\n")}\n`,
    );
    await verifyReleaseBundle({
      manifest,
      bundleRoot: stagingRoot,
      commit,
      repository,
    });
    await replaceDirectoryAtomically(stagingRoot, resolvedOutput);
  } catch (error) {
    await rm(stagingRoot, { force: true, recursive: true });
    throw error;
  }
  return {
    outputRoot: resolvedOutput,
    fileNames: expectedReleaseBundleNames(manifest),
  };
}

export async function verifyReleaseBundle({
  manifest,
  bundleRoot,
  commit,
  repository,
  hashFileOperation = hashFile,
}) {
  const root = path.resolve(bundleRoot);
  const paths = await listRegularFiles(root);
  const expectedNames = expectedReleaseBundleNames(manifest);
  const actualNames = paths.map((filePath) => path.basename(filePath)).sort();
  assert(new Set(actualNames).size === actualNames.length, "bundle contains duplicate file names.");
  assert(JSON.stringify(actualNames) === JSON.stringify(expectedNames), "bundle file set is incomplete or contains unexpected files.");

  const metadataNames = releaseMetadataNames(manifest);
  const checksumText = await readFile(path.join(root, metadataNames.checksums), "utf8");
  const checksumLines = checksumText.trimEnd().split("\n");
  const expectedChecksumNames = expectedNames.filter(
    (fileName) => fileName !== metadataNames.checksums,
  );
  assert(checksumLines.length === expectedChecksumNames.length, "checksum entry count is invalid.");
  const checksums = new Map();
  for (const line of checksumLines) {
    const match = checksumLinePattern.exec(line);
    assert(match, `checksum line is invalid: ${line}`);
    assert(!checksums.has(match[2]), `checksum for ${match[2]} is duplicated.`);
    checksums.set(match[2], match[1]);
  }
  assert(JSON.stringify([...checksums.keys()].sort()) === JSON.stringify(expectedChecksumNames), "checksum names do not match the bundle.");
  const verifiedFileFacts = new Map();
  for (const [fileName, expectedDigest] of checksums) {
    const actual = await hashFileOperation(path.join(root, fileName));
    assert(actual.sha256 === expectedDigest, `${fileName} does not match SHA256SUMS.txt.`);
    verifiedFileFacts.set(fileName, actual);
  }

  const aggregateReceipt = JSON.parse(
    await readFile(path.join(root, metadataNames.releaseReceipt), "utf8"),
  );
  validateAggregateReceipt(aggregateReceipt, manifest, { commit, repository });
  for (const target of manifest.targets) {
    const receipt = JSON.parse(
      await readFile(path.join(root, nativeReceiptFileName(manifest, target.id)), "utf8"),
    );
    validateNativeReleaseReceipt(receipt, manifest, {
      commit: commit ?? aggregateReceipt.source.commit,
      targetId: target.id,
    });
    const embeddedReceipt = aggregateReceipt.targets.find(
      (candidate) => candidate.target.id === target.id,
    );
    assert(JSON.stringify(receipt) === JSON.stringify(embeddedReceipt), `${target.id} receipt differs from the aggregate receipt.`);
    verifyNativeReceiptArtifactFacts({
      receipt,
      manifest,
      artifactFacts: new Map(
        target.artifacts.map((artifact) => [
          artifact.fileName,
          verifiedFileFacts.get(artifact.fileName),
        ]),
      ),
      commit: commit ?? aggregateReceipt.source.commit,
    });
  }
  for (const material of aggregateReceipt.materials) {
    const actual = verifiedFileFacts.get(material.fileName);
    assert(actual, `${material.fileName} is missing verified file facts.`);
    assert(actual.sha256 === material.sha256, `${material.fileName} digest differs from the aggregate receipt.`);
    assert(actual.sizeBytes === material.sizeBytes, `${material.fileName} size differs from the aggregate receipt.`);
  }
  const sbom = JSON.parse(await readFile(path.join(root, metadataNames.sbom), "utf8"));
  assert(sbom.bomFormat === "CycloneDX" && sbom.specVersion === "1.6", "SBOM is not CycloneDX 1.6.");
  assert(sbom.metadata?.component?.version === manifest.product.version, "SBOM version differs from the release manifest.");
  return { aggregateReceipt, checksums };
}

export function validateDraftReleaseState(
  release,
  manifest,
  commit,
  {
    allowIncomplete = false,
    expectedTitle,
    expectedBody,
  } = {},
) {
  assert(isObject(release), "draft release response must be an object.");
  assert(release.tagName === `v${manifest.product.version}`, "draft release tag is incorrect.");
  assert(release.isDraft === true, "release must remain a draft.");
  assert(release.isPrerelease === true, "release must be marked as a prerelease.");
  assert(release.targetCommitish === commit, "draft release targets a different commit.");
  if (expectedTitle !== undefined) {
    assert(release.name === expectedTitle, "draft release title is not canonical.");
  }
  if (expectedBody !== undefined) {
    assert(release.body === expectedBody, "draft release notes are not canonical.");
  }
  const expectedNames = expectedReleaseBundleNames(manifest);
  assert(Array.isArray(release.assets), "draft release assets are missing.");
  const assetNames = release.assets.map((asset) => asset.name).sort();
  assert(new Set(assetNames).size === assetNames.length, "draft release contains duplicate asset names.");
  if (allowIncomplete) {
    assert(
      assetNames.every((fileName) => expectedNames.includes(fileName)),
      "draft release contains an unexpected asset.",
    );
  } else {
    assert(JSON.stringify(assetNames) === JSON.stringify(expectedNames), "draft release asset set is incomplete or unexpected.");
  }
  return release;
}
