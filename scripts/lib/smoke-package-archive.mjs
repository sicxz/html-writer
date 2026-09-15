import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { verifyReleaseZip } from "./artifact-finalizer.mjs";
import { sameFileIdentity } from "./file-identity.mjs";
import { getReleaseTarget } from "./release-manifest.mjs";
import {
  runNativeCommand,
  runWindowsPowerShell,
} from "./smoke-package-launch.mjs";

const execFileAsync = promisify(execFile);
const MAC_HDIUTIL_TIMEOUTS = Object.freeze({
  verify: 120_000,
  attach: 120_000,
  detach: 30_000,
});

export async function snapshotReleaseArtifact(
  artifact,
  temporaryRoot,
  { inspectPath = lstat, makeDirectory = mkdir, openFile = open } = {},
) {
  assert(
    artifact &&
      typeof artifact.path === "string" &&
      path.isAbsolute(artifact.path) &&
      typeof artifact.fileName === "string" &&
      artifact.fileName === path.basename(artifact.fileName) &&
      !artifact.fileName.includes("\0"),
    "A canonical release artifact is required for snapshotting.",
  );
  assert(
    typeof temporaryRoot === "string" &&
      path.isAbsolute(temporaryRoot) &&
      !temporaryRoot.includes("\0"),
    "The release artifact snapshot requires an absolute private root.",
  );

  const beforeOpen = await inspectPath(artifact.path, { bigint: true });
  assert(
    beforeOpen.isFile() &&
      !beforeOpen.isSymbolicLink() &&
      beforeOpen.size > 0n,
    `Release artifact is not a non-empty regular file: ${artifact.path}`,
  );
  assert(
    beforeOpen.size <= BigInt(Number.MAX_SAFE_INTEGER),
    `Release artifact is too large: ${artifact.path}`,
  );

  const snapshotDirectory = path.join(temporaryRoot, "source");
  await makeDirectory(snapshotDirectory, { recursive: true, mode: 0o700 });
  const snapshotPath = path.join(snapshotDirectory, artifact.fileName);
  const inputFile = await openFile(artifact.path, "r");
  let outputFile;
  try {
    const opened = await inputFile.stat({ bigint: true });
    const afterOpen = await inspectPath(artifact.path, { bigint: true });
    assert(
      sameFileIdentity(beforeOpen, opened) &&
        sameFileIdentity(opened, afterOpen),
      `Release artifact changed while being snapshotted: ${artifact.path}`,
    );

    outputFile = await openFile(snapshotPath, "wx", 0o600);
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let sizeBytes = 0;
    while (true) {
      const { bytesRead } = await inputFile.read(
        buffer,
        0,
        buffer.length,
        null,
      );
      if (bytesRead === 0) {
        break;
      }
      let written = 0;
      while (written < bytesRead) {
        const result = await outputFile.write(
          buffer,
          written,
          bytesRead - written,
          null,
        );
        assert(result.bytesWritten > 0, "The artifact snapshot write stalled.");
        written += result.bytesWritten;
      }
      digest.update(buffer.subarray(0, bytesRead));
      sizeBytes += bytesRead;
    }
    await outputFile.sync();

    const afterRead = await inputFile.stat({ bigint: true });
    const afterReadPath = await inspectPath(artifact.path, { bigint: true });
    assert(
      sameFileIdentity(opened, afterRead) &&
        sameFileIdentity(afterRead, afterReadPath),
      `Release artifact changed while being snapshotted: ${artifact.path}`,
    );
    assert.equal(
      BigInt(sizeBytes),
      opened.size,
      `Release artifact changed size while being snapshotted: ${artifact.path}`,
    );
    return {
      artifact: { ...artifact, path: snapshotPath },
      sha256: digest.digest("hex"),
      sizeBytes,
    };
  } finally {
    await outputFile?.close();
    await inputFile.close();
  }
}

export async function resolveReleaseArtifacts(
  manifest,
  targetId,
  artifactDirectory,
) {
  const target = getReleaseTarget(manifest, targetId);
  const resolved = [];
  for (const specification of target.artifacts) {
    const artifactPath = path.join(artifactDirectory, specification.fileName);
    resolved.push({ ...specification, path: artifactPath });
  }
  return { target, artifacts: resolved };
}

export async function selectCanonicalMacApplication(
  root,
  productName,
  { inspectPath = lstat, readDirectory = readdir } = {},
) {
  assert(
    typeof root === "string" && path.isAbsolute(root) && !root.includes("\0"),
    "The macOS application inventory requires an absolute root.",
  );
  assert(
    typeof productName === "string" &&
      productName.length > 0 &&
      productName === path.basename(productName) &&
      !productName.includes("\0"),
    "The macOS application inventory requires a canonical product name.",
  );
  const expected = `${productName}.app`;
  const candidates = [];

  async function visit(directory, relativeDirectory = "") {
    const names = await readDirectory(directory);
    assert(
      Array.isArray(names) && names.every((name) => typeof name === "string"),
      "The macOS application inventory requires string directory entries.",
    );
    names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    for (const name of names) {
      assert(
        name === path.basename(name) && !name.includes("\0"),
        `The macOS application inventory contains an unsafe name: ${name}.`,
      );
      const candidate = path.join(directory, name);
      const relativePath = path.posix.join(relativeDirectory, name);
      const details = await inspectPath(candidate);
      const applicationName = name.toLowerCase().endsWith(".app");
      if (details.isSymbolicLink()) {
        assert(
          !applicationName,
          `The mounted image contains a symbolic-link application payload: ${relativePath}.`,
        );
        continue;
      }
      if (applicationName) {
        assert(
          details.isDirectory(),
          `The mounted image contains a non-directory application payload: ${relativePath}.`,
        );
        candidates.push(relativePath);
        continue;
      }
      if (details.isDirectory()) {
        await visit(candidate, relativePath);
      }
    }
  }

  await visit(root);
  assert(
    candidates.length === 1 && candidates[0] === expected,
    `Expected exactly one canonical macOS application payload ${expected}; ` +
      `found ${candidates.length}: ${candidates.join(", ") || "none"}.`,
  );
  return path.join(root, expected);
}

function sortedStrings(values) {
  return [...values].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

export async function assertMacDmgRootInventory(
  root,
  productName,
  {
    inspectPath = lstat,
    readDirectory = readdir,
    readLink = readlink,
  } = {},
) {
  const applicationName = `${productName}.app`;
  const expectedNames = sortedStrings([
    ".DS_Store",
    ".VolumeIcon.icns",
    ".background",
    "Applications",
    applicationName,
  ]);
  const names = sortedStrings(await readDirectory(root));
  assert.deepEqual(
    names,
    expectedNames,
    "The mounted DMG root differs from the explicit app/Applications/volume-metadata allowlist.",
  );
  const application = await inspectPath(path.join(root, applicationName));
  assert(
    application.isDirectory() && !application.isSymbolicLink(),
    "The mounted DMG application payload must be a real directory.",
  );
  const applicationsLink = path.join(root, "Applications");
  const applications = await inspectPath(applicationsLink);
  assert(
    applications.isSymbolicLink() &&
      (await readLink(applicationsLink)) === "/Applications",
    "The mounted DMG Applications entry must be the canonical /Applications link.",
  );
  for (const name of [".DS_Store", ".VolumeIcon.icns"]) {
    const details = await inspectPath(path.join(root, name));
    assert(
      details.isFile() && !details.isSymbolicLink(),
      `The mounted DMG volume metadata ${name} must be a regular file.`,
    );
  }
  const backgroundRoot = path.join(root, ".background");
  const background = await inspectPath(backgroundRoot);
  assert(
    background.isDirectory() && !background.isSymbolicLink(),
    "The mounted DMG .background entry must be a real directory.",
  );
  assert.deepEqual(
    await readDirectory(backgroundRoot),
    ["dmg-background.tiff"],
    "The mounted DMG .background directory contains an unexpected entry.",
  );
  const backgroundImage = await inspectPath(
    path.join(backgroundRoot, "dmg-background.tiff"),
  );
  assert(
    backgroundImage.isFile() && !backgroundImage.isSymbolicLink(),
    "The mounted DMG background image must be a regular file.",
  );
}

export async function assertMacZipRootInventory(root, productName) {
  const names = await readdir(root);
  const applicationName = `${productName}.app`;
  assert.deepEqual(
    names,
    [applicationName],
    "The extracted macOS ZIP root must contain only the canonical application bundle.",
  );
  const application = await lstat(path.join(root, applicationName));
  assert(
    application.isDirectory() && !application.isSymbolicLink(),
    "The extracted macOS ZIP application payload must be a real directory.",
  );
}

export function assertCanonicalArchiveApplicationPayload(
  entries,
  target,
  manifest,
) {
  assert(Array.isArray(entries), "Release ZIP entries must be an array.");
  const normalizedEntries = entries.map((entry) => {
    assert(
      typeof entry === "string" && entry.length > 0 && !entry.includes("\0"),
      "Release ZIP contains an invalid entry name.",
    );
    return entry.replaceAll("\\", "/");
  });

  if (target.platform === "darwin") {
    const expected = `${manifest.product.name}.app`;
    const candidates = new Set();
    for (const entry of normalizedEntries) {
      const segments = entry.split("/");
      const appIndex = segments.findIndex((segment) =>
        segment.toLowerCase().endsWith(".app"),
      );
      if (appIndex >= 0) {
        candidates.add(segments.slice(0, appIndex + 1).join("/"));
      }
    }
    const found = [...candidates].sort();
    assert(
      found.length === 1 && found[0] === expected,
      `Expected exactly one canonical macOS application payload ${expected}; ` +
        `found ${found.length}: ${found.join(", ") || "none"}.`,
    );
    return expected;
  }

  if (target.platform === "win32") {
    const expected = `${manifest.product.executableName}.exe`;
    const expectedLower = expected.toLowerCase();
    const found = normalizedEntries
      .filter(
        (entry) => path.posix.basename(entry).toLowerCase() === expectedLower,
      )
      .sort();
    assert(
      found.length === 1 && found[0] === expected,
      `Expected exactly one canonical Windows application payload ${expected}; ` +
        `found ${found.length}: ${found.join(", ") || "none"}.`,
    );
    return expected;
  }

  throw new Error(`Unsupported archive platform ${target.platform}.`);
}

const FORBIDDEN_WINDOWS_PORTABLE_NAMES = new Set([
  "releases",
  "setup.exe",
  "squirrel.exe",
  "stubexecutable.exe",
  "update.exe",
]);

export async function assertWindowsPortableInventory(
  root,
  {
    expectedExecutableName,
    inspectPath = lstat,
    readDirectory = readdir,
  } = {},
) {
  assert(
    typeof root === "string" && path.isAbsolute(root) && !root.includes("\0"),
    "The Windows portable inventory requires an absolute extraction root.",
  );

  const applicationCandidates = [];
  const expectedExecutable = expectedExecutableName
    ? `${expectedExecutableName}.exe`
    : undefined;
  const normalizedExpectedExecutable = expectedExecutable?.toLowerCase();

  async function visit(directory, relativeDirectory = "") {
    const names = await readDirectory(directory);
    assert(
      Array.isArray(names),
      `The Windows portable inventory could not enumerate ${directory}.`,
    );
    names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    for (const name of names) {
      assert(
        typeof name === "string" &&
          name.length > 0 &&
          name !== "." &&
          name !== ".." &&
          !name.includes("/") &&
          !name.includes("\\") &&
          !name.includes("\0"),
        `The Windows portable inventory encountered an unsafe entry name in ${directory}.`,
      );
      const relativePath = path.join(relativeDirectory, name);
      const normalizedName = name.toLowerCase();
      assert(
        !FORBIDDEN_WINDOWS_PORTABLE_NAMES.has(normalizedName) &&
          !normalizedName.endsWith("_executionstub.exe") &&
          !normalizedName.endsWith(".nupkg"),
        `The Windows portable ZIP contains an installer-only payload: ${relativePath}.`,
      );

      const candidate = path.join(directory, name);
      const details = await inspectPath(candidate);
      assert(
        !details.isSymbolicLink() &&
          (details.isDirectory() || details.isFile()),
        `The Windows portable ZIP entry must be a regular file or directory: ${relativePath}.`,
      );
      if (details.isDirectory()) {
        await visit(candidate, relativePath);
      } else if (
        expectedExecutable &&
        normalizedName === normalizedExpectedExecutable
      ) {
        applicationCandidates.push({ path: candidate, relativePath });
      }
    }
  }

  await visit(root);
  if (!expectedExecutable) {
    return undefined;
  }
  assert(
    applicationCandidates.length === 1,
    `Expected exactly one Windows application executable ${expectedExecutable}; ` +
      `found ${applicationCandidates.length}: ${applicationCandidates
        .map(({ relativePath }) => relativePath)
        .join(", ") || "none"}.`,
  );
  const [application] = applicationCandidates;
  assert.equal(
    application.relativePath,
    expectedExecutable,
    `The Windows application executable must use its canonical archive root path ${expectedExecutable}; ` +
      `found ${application.relativePath}.`,
  );
  return application.path;
}

export function createMacDmgMountLifecycle({ mountPoint, executeFile }) {
  let detachRequired = false;
  let cleanupPromise;

  return {
    verify(artifactPath) {
      return executeFile("/usr/bin/hdiutil", ["verify", artifactPath], {
        timeout: MAC_HDIUTIL_TIMEOUTS.verify,
      });
    },
    async attach(artifactPath) {
      // A timed-out or failed attach can still leave a mount behind.
      detachRequired = true;
      await executeFile(
        "/usr/bin/hdiutil",
        [
          "attach",
          artifactPath,
          "-readonly",
          "-nobrowse",
          "-mountpoint",
          mountPoint,
        ],
        { timeout: MAC_HDIUTIL_TIMEOUTS.attach },
      );
    },
    cleanup() {
      if (!detachRequired) {
        return Promise.resolve();
      }
      cleanupPromise ??= executeFile(
        "/usr/bin/hdiutil",
        ["detach", mountPoint, "-force"],
        { timeout: MAC_HDIUTIL_TIMEOUTS.detach },
      ).then(() => undefined);
      return cleanupPromise;
    },
  };
}

async function extractZip(artifactPath, destination) {
  await mkdir(destination, { recursive: true });
  if (process.platform === "darwin") {
    await runNativeCommand(
      "macOS ZIP extraction",
      "/usr/bin/ditto",
      ["-x", "-k", "--norsrc", artifactPath, destination],
    );
    return;
  }
  if (process.platform === "win32") {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "Expand-Archive -LiteralPath $env:HTML_WRITER_ZIP_PATH -DestinationPath $env:HTML_WRITER_ZIP_DESTINATION -Force",
    ].join("; ");
    await runWindowsPowerShell("Windows ZIP extraction", command, {
      HTML_WRITER_ZIP_PATH: artifactPath,
      HTML_WRITER_ZIP_DESTINATION: destination,
    });
    return;
  }
  throw new Error(`ZIP smoke is unsupported on ${process.platform}.`);
}

async function prepareMacArtifact({
  artifact,
  manifest,
  target,
  temporaryRoot,
  executeFile = execFileAsync,
  makeDirectory = mkdir,
  ensureAccess = access,
}) {
  if (artifact.kind === "zip") {
    const archiveEntries = await verifyReleaseZip(artifact.path, target);
    const expectedApplicationPath = assertCanonicalArchiveApplicationPayload(
      archiveEntries,
      { platform: "darwin" },
      manifest,
    );
    const extracted = path.join(temporaryRoot, "zip");
    await extractZip(artifact.path, extracted);
    await assertMacZipRootInventory(extracted, manifest.product.name);
    const appPath = await selectCanonicalMacApplication(
      extracted,
      manifest.product.name,
    );
    assert.equal(appPath, path.join(extracted, expectedApplicationPath));
    return {
      applicationRoot: appPath,
      appPath,
      executablePath: path.join(
        appPath,
        "Contents",
        "MacOS",
        manifest.product.executableName,
      ),
      verificationResults: ["archive-metadata", "zip-extraction"],
      cleanup: async () => undefined,
    };
  }
  if (artifact.kind !== "dmg") {
    throw new Error(`Unsupported macOS artifact kind ${artifact.kind}.`);
  }
  const mountPoint = path.join(temporaryRoot, "dmg");
  await makeDirectory(mountPoint, { recursive: true });
  const mountLifecycle = createMacDmgMountLifecycle({
    mountPoint,
    executeFile,
  });
  try {
    await mountLifecycle.verify(artifact.path);
    await mountLifecycle.attach(artifact.path);
    const expectedAppPath = path.join(
      mountPoint,
      `${manifest.product.name}.app`,
    );
    await ensureAccess(expectedAppPath);
    await assertMacDmgRootInventory(mountPoint, manifest.product.name);
    const appPath = await selectCanonicalMacApplication(
      mountPoint,
      manifest.product.name,
    );
    return {
      applicationRoot: appPath,
      appPath,
      executablePath: path.join(
        appPath,
        "Contents",
        "MacOS",
        manifest.product.executableName,
      ),
      verificationResults: ["dmg-checksum", "dmg-mounted-readonly"],
      cleanup: mountLifecycle.cleanup,
    };
  } catch (preparationError) {
    try {
      await mountLifecycle.cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [preparationError, cleanupError],
        "The macOS DMG could not be prepared or detached cleanly.",
      );
    }
    throw preparationError;
  }
}

async function prepareWindowsPortable({
  artifact,
  manifest,
  target,
  temporaryRoot,
}) {
  const archiveEntries = await verifyReleaseZip(artifact.path, target);
  assertCanonicalArchiveApplicationPayload(
    archiveEntries,
    { platform: "win32" },
    manifest,
  );
  const extracted = path.join(temporaryRoot, "portable");
  await extractZip(artifact.path, extracted);
  const executablePath = await assertWindowsPortableInventory(extracted, {
    expectedExecutableName: manifest.product.executableName,
  });
  return {
    applicationRoot: extracted,
    executablePath,
    verificationResults: ["archive-metadata", "zip-extraction"],
    cleanup: async () => undefined,
  };
}

export async function prepareReleaseArtifact(options) {
  if (options.target.platform === "darwin") {
    return prepareMacArtifact(options);
  }
  if (options.target.platform === "win32") {
    if (options.artifact.kind === "zip") {
      return prepareWindowsPortable(options);
    }
  }
  throw new Error(
    `No native package adapter for ${options.target.id}/${options.artifact.kind}.`,
  );
}
