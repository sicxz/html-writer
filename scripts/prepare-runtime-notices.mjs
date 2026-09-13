#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NOTICE_FILES = Object.freeze(["LICENSE", "LICENSES.chromium.html"]);
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ELECTRON_INSTALL_TIMEOUT_MS = 15 * 60 * 1_000;
const INSTALL_ENVIRONMENT_OVERRIDES = new Set([
  "electron_install_arch",
  "electron_install_platform",
  "electron_override_dist_path",
  "electron_skip_binary_download",
  "electron_use_remote_checksums",
  "force_no_cache",
  "npm_config_arch",
  "npm_config_electron_skip_binary_download",
  "npm_config_electron_use_remote_checksums",
  "npm_config_platform",
]);

class ElectronRuntimeValidationError extends Error {}

function runtimeExecutablePath(platform) {
  switch (platform) {
    case "darwin":
    case "mas":
      return "Electron.app/Contents/MacOS/Electron";
    case "freebsd":
    case "openbsd":
    case "linux":
      return "electron";
    case "win32":
      return "electron.exe";
    default:
      throw new Error(`Electron does not publish a runtime for platform: ${platform}`);
  }
}

async function assertNonEmptyRegularFile(filePath, label) {
  let details;
  try {
    details = await lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new ElectronRuntimeValidationError(`${label} is missing: ${filePath}`);
    }
    throw error;
  }
  if (!details.isFile() || details.size === 0) {
    throw new ElectronRuntimeValidationError(
      `${label} must be a non-empty regular file: ${filePath}`,
    );
  }
}

async function readJsonObject(filePath, label) {
  await assertNonEmptyRegularFile(filePath, label);
  let value;
  try {
    value = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${filePath}`, { cause: error });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must contain a JSON object: ${filePath}`);
  }
  return value;
}

function electronInstallEnvironment(environment, platform, arch) {
  const sanitized = {};
  for (const [key, value] of Object.entries(environment)) {
    if (
      value !== undefined &&
      !INSTALL_ENVIRONMENT_OVERRIDES.has(key.toLowerCase())
    ) {
      sanitized[key] = value;
    }
  }
  sanitized.ELECTRON_INSTALL_PLATFORM = platform;
  sanitized.ELECTRON_INSTALL_ARCH = arch;
  return sanitized;
}

async function runElectronInstaller({
  electronPackageDirectory,
  installerPath,
  platform,
  arch,
  environment,
  timeoutMs,
}) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(process.execPath, [installerPath], {
      cwd: electronPackageDirectory,
      env: electronInstallEnvironment(environment, platform, arch),
      stdio: "inherit",
      windowsHide: true,
    });
    const finish = (callback) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(() => {
      child.kill();
      finish(() =>
        reject(
          new Error(
            `Electron runtime installer timed out after ${timeoutMs} ms.`,
          ),
        ),
      );
    }, timeoutMs);
    timeout.unref();
    child.once("error", (error) => {
      finish(() =>
        reject(new Error("Electron runtime installer could not start.", { cause: error })),
      );
    });
    child.once("close", (code, signal) => {
      finish(() => {
        if (code === 0) {
          resolve();
          return;
        }
        if (typeof code === "number") {
          reject(new Error(`Electron runtime installer exited with code ${code}.`));
          return;
        }
        reject(
          new Error(
            `Electron runtime installer terminated by signal ${signal ?? "unknown"}.`,
          ),
        );
      });
    });
  });
}

async function assertElectronRuntime({
  electronPackageDirectory,
  expectedVersion,
  executablePath,
}) {
  const sourceDirectory = path.join(electronPackageDirectory, "dist");
  const versionPath = path.join(sourceDirectory, "version");
  const pathMarker = path.join(electronPackageDirectory, "path.txt");
  await Promise.all([
    assertNonEmptyRegularFile(
      path.join(sourceDirectory, executablePath),
      "Electron runtime executable",
    ),
    assertNonEmptyRegularFile(versionPath, "Electron runtime version marker"),
    assertNonEmptyRegularFile(pathMarker, "Electron runtime path marker"),
    ...NOTICE_FILES.map((fileName) =>
      assertNonEmptyRegularFile(
        path.join(sourceDirectory, fileName),
        "Electron runtime notice",
      ),
    ),
  ]);
  const [runtimeVersion, installedExecutablePath] = await Promise.all([
    readFile(versionPath, "utf8"),
    readFile(pathMarker, "utf8"),
  ]);
  if (runtimeVersion.trim().replace(/^v/, "") !== expectedVersion) {
    throw new ElectronRuntimeValidationError(
      `Electron runtime version does not match pinned version ${expectedVersion}.`,
    );
  }
  if (installedExecutablePath !== executablePath) {
    throw new ElectronRuntimeValidationError(
      `Electron runtime path marker does not match ${executablePath}.`,
    );
  }
  return sourceDirectory;
}

async function findElectronRuntime(options) {
  try {
    return await assertElectronRuntime(options);
  } catch (error) {
    if (error instanceof ElectronRuntimeValidationError) {
      return null;
    }
    throw error;
  }
}

async function ensureInstalledElectronRuntime({
  repositoryRoot,
  electronPackageDirectory = path.join(
    repositoryRoot,
    "node_modules",
    "electron",
  ),
  platform = process.platform,
  arch = process.arch,
  environment = process.env,
  timeoutMs = ELECTRON_INSTALL_TIMEOUT_MS,
}) {
  if (!/^[a-z0-9_-]+$/.test(platform) || !/^[a-z0-9_-]+$/.test(arch)) {
    throw new Error("Electron runtime platform and architecture must be safe tokens.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Electron runtime installer timeout must be a positive integer.");
  }

  const projectPackagePath = path.join(repositoryRoot, "package.json");
  const packageLockPath = path.join(repositoryRoot, "package-lock.json");
  const installedPackagePath = path.join(
    electronPackageDirectory,
    "package.json",
  );
  const installerPath = path.join(electronPackageDirectory, "install.js");
  const checksumsPath = path.join(electronPackageDirectory, "checksums.json");
  const [projectPackage, packageLock, installedPackage, checksums] =
    await Promise.all([
      readJsonObject(projectPackagePath, "Project package manifest"),
      readJsonObject(packageLockPath, "Project package lock"),
      readJsonObject(installedPackagePath, "Installed Electron package manifest"),
      readJsonObject(checksumsPath, "Installed Electron checksum manifest"),
      assertNonEmptyRegularFile(installerPath, "Installed Electron installer"),
    ]);

  const configuredVersion = projectPackage.devDependencies?.electron;
  if (
    typeof configuredVersion !== "string" ||
    !EXACT_VERSION_PATTERN.test(configuredVersion)
  ) {
    throw new Error("Project package manifest must pin Electron exactly.");
  }
  const lockVersion = packageLock.packages?.["node_modules/electron"]?.version;
  if (lockVersion !== configuredVersion) {
    throw new Error(
      `Electron lock version ${String(lockVersion)} does not match pinned version ${configuredVersion}.`,
    );
  }
  if (
    installedPackage.name !== "electron" ||
    installedPackage.version !== configuredVersion
  ) {
    throw new Error(
      `Installed Electron version ${String(installedPackage.version)} does not match pinned version ${configuredVersion}.`,
    );
  }

  const archiveName = `electron-v${configuredVersion}-${platform}-${arch}.zip`;
  if (!SHA256_PATTERN.test(checksums[archiveName])) {
    throw new Error(
      `Installed Electron checksum manifest has no valid SHA-256 for ${archiveName}.`,
    );
  }
  const executablePath = runtimeExecutablePath(platform);
  const runtimeOptions = {
    electronPackageDirectory,
    expectedVersion: configuredVersion,
    executablePath,
  };
  const installedRuntime = await findElectronRuntime(runtimeOptions);
  if (installedRuntime) {
    return installedRuntime;
  }
  await runElectronInstaller({
    electronPackageDirectory,
    installerPath,
    platform,
    arch,
    environment,
    timeoutMs,
  });
  return assertElectronRuntime(runtimeOptions);
}

async function sha256(filePath) {
  const digest = createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = createReadStream(filePath);
    input.once("error", reject);
    input.on("data", (chunk) => digest.update(chunk));
    input.once("end", resolve);
  });
  return digest.digest("hex");
}

async function prepareNotice(sourceDirectory, stagingDirectory, fileName) {
  const sourcePath = path.join(sourceDirectory, fileName);
  const destinationPath = path.join(stagingDirectory, fileName);
  try {
    await copyFile(sourcePath, destinationPath);
  } catch (error) {
    try {
      if (!(await stat(sourcePath)).isFile()) {
        throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
      }
    } catch (inspectionError) {
      if (
        inspectionError instanceof Error &&
        inspectionError.message.startsWith("Electron runtime notice is missing or empty:")
      ) {
        throw inspectionError;
      }
      if ((inspectionError).code === "ENOENT") {
        throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
      }
    }
    throw error;
  }
  const destinationDetails = await stat(destinationPath);
  if (!destinationDetails.isFile() || destinationDetails.size === 0) {
    throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
  }
  const [sourceDigest, destinationDigest] = await Promise.all([
    sha256(sourcePath),
    sha256(destinationPath),
  ]);
  if (sourceDigest !== destinationDigest) {
    throw new Error(`Electron runtime notice copy failed verification: ${fileName}`);
  }
  return { fileName, sha256: sourceDigest, size: destinationDetails.size };
}

export async function prepareRuntimeNotices({
  sourceDirectory,
  destinationDirectory,
}) {
  const stagingDirectory = `${destinationDirectory}.staging-${randomUUID()}`;
  const previousDirectory = `${destinationDirectory}.previous-${randomUUID()}`;
  await rm(stagingDirectory, { force: true, recursive: true });
  await rm(previousDirectory, { force: true, recursive: true });
  await mkdir(stagingDirectory, { recursive: true });

  try {
    const results = await Promise.allSettled(
      NOTICE_FILES.map((fileName) =>
        prepareNotice(sourceDirectory, stagingDirectory, fileName),
      ),
    );
    const failure = results.find(
      (result) => result.status === "rejected",
    );
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
    const files = results.map((result) => {
      if (result.status !== "fulfilled") {
        throw new Error("Runtime notice preparation did not settle.");
      }
      return result.value;
    });

    let movedPrevious = false;
    try {
      await rename(destinationDirectory, previousDirectory);
      movedPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
    try {
      await rename(stagingDirectory, destinationDirectory);
    } catch (error) {
      if (movedPrevious) {
        await rename(previousDirectory, destinationDirectory);
      }
      throw error;
    }
    if (movedPrevious) {
      await rm(previousDirectory, { force: true, recursive: true });
    }
    return files;
  } finally {
    await rm(stagingDirectory, { force: true, recursive: true });
  }
}

export async function prepareInstalledElectronRuntimeNotices({
  repositoryRoot,
  electronPackageDirectory,
  destinationDirectory = path.join(repositoryRoot, "out", "runtime-notices"),
  platform = process.platform,
  arch = process.arch,
  environment = process.env,
  timeoutMs = ELECTRON_INSTALL_TIMEOUT_MS,
}) {
  const sourceDirectory = await ensureInstalledElectronRuntime({
    repositoryRoot,
    electronPackageDirectory,
    platform,
    arch,
    environment,
    timeoutMs,
  });
  return prepareRuntimeNotices({ sourceDirectory, destinationDirectory });
}

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const prepared = await prepareInstalledElectronRuntimeNotices({ repositoryRoot });
  console.log(
    `Prepared ${prepared.length} exact Electron runtime notices for packaging.`,
  );
}
