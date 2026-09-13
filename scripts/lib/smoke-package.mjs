import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
} from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { extractFile, listPackage } from "@electron/asar";
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";

import { getReleaseTarget } from "./release-manifest.mjs";
import { verifyReleaseZip } from "./artifact-finalizer.mjs";

const execFileAsync = promisify(execFile);
const EXPECTED_FUSE_WIRE = "010011001";
const MAC_HDIUTIL_TIMEOUTS = Object.freeze({
  verify: 120_000,
  attach: 120_000,
  detach: 30_000,
});
const PREFERRED_DIALOG_WINDOW_SIZE = Object.freeze({
  width: 1200,
  height: 760,
});
const MINIMUM_SUPPORTED_WINDOW_SIZE = Object.freeze({
  width: 760,
  height: 560,
});
const SQUIRREL_MAKER_NAME = "HTMLWriter";
const SQUIRREL_UNINSTALL_REGISTRY_PATH =
  "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\HTMLWriter";
const WINDOWS_POWERSHELL_UTF8_BOOTSTRAP =
  "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)";
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

function optionValue(argv, index) {
  const argument = argv[index];
  const equals = argument.indexOf("=");
  if (equals >= 0) {
    return { value: argument.slice(equals + 1), consumed: 0 };
  }
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${argument}.`);
  }
  return { value, consumed: 1 };
}

export function parseSmokeArguments(argv, repositoryRoot) {
  const values = new Map();
  const known = new Set([
    "--target-id",
    "--artifact-dir",
    "--result",
    "--screenshot",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const name = argument.split("=", 1)[0];
    if (!known.has(name)) {
      throw new Error(`Unknown packaged smoke argument: ${argument}`);
    }
    if (values.has(name)) {
      throw new Error(`Duplicate packaged smoke argument: ${name}`);
    }
    const { value, consumed } = optionValue(argv, index);
    values.set(name, value);
    index += consumed;
  }
  for (const required of ["--target-id", "--artifact-dir", "--result"]) {
    if (!values.has(required)) {
      throw new Error(`Packaged smoke requires ${required}.`);
    }
  }
  return {
    targetId: values.get("--target-id"),
    artifactDirectory: path.resolve(repositoryRoot, values.get("--artifact-dir")),
    resultPath: path.resolve(repositoryRoot, values.get("--result")),
    screenshotPath: values.has("--screenshot")
      ? path.resolve(repositoryRoot, values.get("--screenshot"))
      : undefined,
  };
}

export function createWindowsPowerShellInvocation(
  command,
  environmentOverrides = {},
  inheritedEnvironment = process.env,
) {
  assert(
    typeof command === "string" && command.trim().length > 0,
    "A non-empty PowerShell command is required.",
  );
  for (const [name, value] of Object.entries(environmentOverrides)) {
    assert.match(
      name,
      /^HTML_WRITER_[A-Z0-9_]+$/,
      `PowerShell environment override ${name} is not app-scoped.`,
    );
    assert.equal(
      typeof value,
      "string",
      `PowerShell environment override ${name} must be a string.`,
    );
  }
  const childEnvironment = { ...inheritedEnvironment };
  for (const name of Object.keys(childEnvironment)) {
    if (name.toLowerCase() === "psmodulepath") {
      delete childEnvironment[name];
    }
  }
  return {
    executable: "powershell.exe",
    arguments: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(
        `${WINDOWS_POWERSHELL_UTF8_BOOTSTRAP}; ${command}`,
        "utf16le",
      ).toString("base64"),
    ],
    options: {
      env: { ...childEnvironment, ...environmentOverrides },
      windowsHide: true,
    },
  };
}

async function runWindowsPowerShell(
  command,
  environmentOverrides,
  inheritedEnvironment,
) {
  const invocation = createWindowsPowerShellInvocation(
    command,
    environmentOverrides,
    inheritedEnvironment,
  );
  return execFileAsync(
    invocation.executable,
    invocation.arguments,
    invocation.options,
  );
}

export function parseWindowsShellState(output) {
  let value;
  try {
    value = JSON.parse(output.trim());
  } catch (error) {
    throw new Error("Windows PowerShell returned invalid shell state JSON.", {
      cause: error,
    });
  }
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Windows shell state must be an object.",
  );
  for (const property of ["startMenuRoot", "desktopRoot"]) {
    assert(
      typeof value[property] === "string" &&
        path.win32.isAbsolute(value[property]) &&
        !value[property].includes("\0"),
      `${property} must be an absolute Windows path.`,
    );
  }
  assert.equal(
    typeof value.uninstallRegistrationPresent,
    "boolean",
    "Windows shell state must classify the Squirrel uninstall registration.",
  );
  assert.equal(
    typeof value.topLevelUninstallKeyPresent,
    "boolean",
    "Windows shell state must classify the top-level uninstall key.",
  );
  assert.equal(
    typeof value.topLevelUninstallKeyEmpty,
    "boolean",
    "Windows shell state must classify the top-level uninstall key contents.",
  );
  return {
    startMenuRoot: value.startMenuRoot,
    desktopRoot: value.desktopRoot,
    uninstallRegistrationPresent: value.uninstallRegistrationPresent,
    topLevelUninstallKeyPresent: value.topLevelUninstallKeyPresent,
    topLevelUninstallKeyEmpty: value.topLevelUninstallKeyEmpty,
  };
}

export async function resolveWindowsShellState(
  executePowerShell = runWindowsPowerShell,
  inheritedEnvironment = process.env,
) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${SQUIRREL_UNINSTALL_REGISTRY_PATH}')`,
    "try { $registered = $null -ne $key } finally { if ($null -ne $key) { $key.Dispose() } }",
    "$topLevelKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Uninstall')",
    "try { $topLevelPresent = $null -ne $topLevelKey; $topLevelEmpty = $topLevelPresent -and $topLevelKey.SubKeyCount -eq 0 -and $topLevelKey.ValueCount -eq 0 } finally { if ($null -ne $topLevelKey) { $topLevelKey.Dispose() } }",
    "[ordered]@{ startMenuRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::StartMenu); desktopRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory); uninstallRegistrationPresent = $registered; topLevelUninstallKeyPresent = $topLevelPresent; topLevelUninstallKeyEmpty = $topLevelEmpty } | ConvertTo-Json -Compress",
  ].join("; ");
  const result = await executePowerShell(command, {}, inheritedEnvironment);
  return parseWindowsShellState(result.stdout);
}

export async function createIsolatedWindowsProfile(temporaryRoot) {
  assert(
    typeof temporaryRoot === "string" &&
      path.isAbsolute(temporaryRoot) &&
      !temporaryRoot.includes("\0"),
    "The isolated Windows profile requires an absolute temporary root.",
  );
  const profile = path.join(temporaryRoot, "profile");
  const localAppData = path.join(profile, "AppData", "Local");
  const roamingAppData = path.join(profile, "AppData", "Roaming");
  const startMenuDirectory = path.join(
    roamingAppData,
    "Microsoft",
    "Windows",
    "Start Menu",
  );
  const desktopDirectory = path.join(profile, "Desktop");
  const tempDirectory = path.join(profile, "Temp");
  await Promise.all(
    [
      localAppData,
      roamingAppData,
      startMenuDirectory,
      desktopDirectory,
      tempDirectory,
    ].map((directory) => mkdir(directory, { recursive: true })),
  );
  return {
    profile,
    localAppData,
    roamingAppData,
    startMenuDirectory,
    desktopDirectory,
    tempDirectory,
  };
}

export function getSquirrelShortcutPaths(
  shellState,
  productName,
  companyName,
) {
  assert(
    typeof productName === "string" && productName.length > 0,
    "A Squirrel shortcut product name is required.",
  );
  assert(
    typeof companyName === "string" && companyName.length > 0,
    "A Squirrel shortcut company name is required.",
  );
  return [
    {
      label: "Start Menu shortcut",
      path: path.win32.join(
        shellState.startMenuRoot,
        "Programs",
        companyName,
        `${productName}.lnk`,
      ),
    },
    {
      label: "Desktop shortcut",
      path: path.win32.join(shellState.desktopRoot, `${productName}.lnk`),
    },
  ];
}

export function getSquirrelAppUserModelId(makerName, executableName) {
  assert.match(makerName, /^[A-Za-z0-9._-]+$/, "Invalid Squirrel maker name.");
  const executableBaseName = path.win32
    .basename(executableName)
    .replace(/\.exe$/i, "")
    .replaceAll(" ", "");
  assert(executableBaseName.length > 0, "Invalid Squirrel executable name.");
  return `com.squirrel.${makerName}.${executableBaseName}`;
}

export function windowsPathIsInside(rootPath, candidatePath) {
  if (
    typeof rootPath !== "string" ||
    typeof candidatePath !== "string" ||
    rootPath.includes("\0") ||
    candidatePath.includes("\0") ||
    !path.win32.isAbsolute(rootPath) ||
    !path.win32.isAbsolute(candidatePath)
  ) {
    return false;
  }
  const relativePath = path.win32.relative(rootPath, candidatePath);
  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(`..${path.win32.sep}`) &&
      !path.win32.isAbsolute(relativePath))
  );
}

async function readSquirrelCompanyName() {
  const packageMetadata = JSON.parse(
    await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
  );
  const companyName =
    typeof packageMetadata.author === "string"
      ? packageMetadata.author
      : packageMetadata.author?.name;
  assert(
    typeof companyName === "string" && companyName.length > 0,
    "package.json author must define the Windows shortcut company name.",
  );
  return companyName;
}

export function readPortableExecutableArchitecture(executable) {
  if (
    executable.length < 64 ||
    executable.subarray(0, 2).toString("ascii") !== "MZ"
  ) {
    throw new Error("The executable has no valid DOS header.");
  }
  const peOffset = executable.readUInt32LE(0x3c);
  if (
    peOffset + 6 > executable.length ||
    executable.subarray(peOffset, peOffset + 4).toString("binary") !==
      "PE\0\0"
  ) {
    throw new Error("The executable has no valid PE header.");
  }
  const machine = executable.readUInt16LE(peOffset + 4);
  if (machine === 0x8664) {
    return "x64";
  }
  if (machine === 0x014c) {
    return "ia32";
  }
  if (machine === 0xaa64) {
    return "arm64";
  }
  return `unknown-0x${machine.toString(16).padStart(4, "0")}`;
}

function normalizeLipoArchitecture(architecture) {
  return architecture === "x86_64" ? "x64" : architecture;
}

export function lipoOutputMatchesTargetArchitecture(
  lipoOutput,
  targetArchitecture,
) {
  const normalizedArchitectures = lipoOutput
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(normalizeLipoArchitecture);
  return (
    normalizedArchitectures.length === 1 &&
    normalizedArchitectures[0] === targetArchitecture
  );
}

export async function sha256File(filePath) {
  const digest = createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = createReadStream(filePath);
    input.on("data", (chunk) => digest.update(chunk));
    input.once("error", reject);
    input.once("end", resolve);
  });
  return digest.digest("hex");
}

export function assertPackagedPreviewVisibility({
  platform,
  screenLocked,
  shellVisibility,
  documentVisibility,
}) {
  const fullyVisible =
    shellVisibility === "visible" && documentVisibility === "visible";
  const lockedMacWaiver = platform === "darwin" && screenLocked === true;
  assert(
    fullyVisible || lockedMacWaiver,
    `The packaged application was not fully visible after the foreground retry ` +
      `(shell: ${shellVisibility}, document: ${documentVisibility}).`,
  );
  return {
    fullyVisible,
    waivedForLockedMac: !fullyVisible && lockedMacWaiver,
  };
}

export function getPackagedSmokeWindowSizes(launchWindowSize) {
  const validLaunchSize =
    Number.isInteger(launchWindowSize?.width) &&
    Number.isInteger(launchWindowSize?.height);
  assert(
    validLaunchSize &&
      launchWindowSize.width >= MINIMUM_SUPPORTED_WINDOW_SIZE.width &&
      launchWindowSize.height >= MINIMUM_SUPPORTED_WINDOW_SIZE.height,
    `The launch window was unexpectedly small (${JSON.stringify(
      launchWindowSize,
    )}).`,
  );

  return {
    dialog: {
      width: Math.min(
        PREFERRED_DIALOG_WINDOW_SIZE.width,
        launchWindowSize.width,
      ),
      height: Math.min(
        PREFERRED_DIALOG_WINDOW_SIZE.height,
        launchWindowSize.height,
      ),
    },
    minimum: { ...MINIMUM_SUPPORTED_WINDOW_SIZE },
  };
}

export async function resolveReleaseArtifacts(manifest, targetId, artifactDirectory) {
  const target = getReleaseTarget(manifest, targetId);
  const resolved = [];
  for (const specification of target.artifacts) {
    const artifactPath = path.join(artifactDirectory, specification.fileName);
    await access(artifactPath);
    if (specification.kind === "zip") {
      await verifyReleaseZip(artifactPath);
    }
    resolved.push({ ...specification, path: artifactPath });
  }
  return { target, artifacts: resolved };
}

async function findNamedEntry(root, expectedName, kind, maxDepth = 5) {
  async function visit(directory, depth) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.name === expectedName) {
        if (
          (kind === "directory" && entry.isDirectory()) ||
          (kind === "file" && entry.isFile())
        ) {
          return candidate;
        }
      }
      if (depth > 0 && entry.isDirectory()) {
        const nested = await visit(candidate, depth - 1);
        if (nested) {
          return nested;
        }
      }
    }
    return undefined;
  }
  return visit(root, maxDepth);
}

export async function findInstalledWindowsApplicationExecutable(
  installRoot,
  executableName,
) {
  const entries = await readdir(installRoot, { withFileTypes: true });
  const candidates = [];
  for (const entry of entries) {
    if (
      !entry.name.startsWith("app-") ||
      !entry.isDirectory() ||
      entry.isSymbolicLink()
    ) {
      continue;
    }
    const applicationRoot = path.join(installRoot, entry.name);
    const executablePath = path.join(applicationRoot, executableName);
    try {
      const executable = await lstat(executablePath);
      const archive = await lstat(
        path.join(applicationRoot, "resources", "app.asar"),
      );
      if (
        executable.isFile() &&
        !executable.isSymbolicLink() &&
        archive.isFile() &&
        !archive.isSymbolicLink()
      ) {
        candidates.push(executablePath);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }
  assert.equal(
    candidates.length,
    1,
    `Expected exactly one versioned installed application executable, found ${candidates.length}: ${candidates.join(", ")}`,
  );
  return candidates[0];
}

async function inspectSquirrelShortcut(shortcut) {
  try {
    const details = await lstat(shortcut.path);
    return {
      ...shortcut,
      exists: true,
      regularFile: details.isFile() && !details.isSymbolicLink(),
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { ...shortcut, exists: false, regularFile: false };
    }
    throw error;
  }
}

async function waitForSquirrelShortcuts(
  expectedShortcuts,
  timeoutMilliseconds = 15_000,
) {
  const deadline = Date.now() + timeoutMilliseconds;
  let states = [];
  while (Date.now() < deadline) {
    states = await Promise.all(expectedShortcuts.map(inspectSquirrelShortcut));
    const unsafe = states.find(
      (shortcut) => shortcut.exists && !shortcut.regularFile,
    );
    if (unsafe) {
      throw new Error(
        `Squirrel created ${unsafe.label} as something other than a regular file: ${unsafe.path}`,
      );
    }
    if (states.every((shortcut) => shortcut.regularFile)) {
      return expectedShortcuts;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(
    `Squirrel did not create both exact Windows shell shortcuts. ` +
      states
        .map(({ label, path: shortcutPath, exists, regularFile }) =>
          `${label} ${shortcutPath} exists=${exists} regularFile=${regularFile}`,
        )
        .join("; "),
  );
}

export async function waitForSquirrelUpdateExecutable(
  localAppData,
  {
    timeoutMilliseconds = 15_000,
    pollMilliseconds = 150,
    inspectPath = lstat,
    pause = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
  } = {},
) {
  const expectedPath = path.win32.join(
    localAppData,
    SQUIRREL_MAKER_NAME,
    "Update.exe",
  );
  const deadline = Date.now() + timeoutMilliseconds;
  do {
    try {
      const details = await inspectPath(expectedPath);
      assert(
        details.isFile() && !details.isSymbolicLink(),
        `The installed Squirrel updater is not a regular file: ${expectedPath}`,
      );
      return expectedPath;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    await pause(pollMilliseconds);
  } while (true);
}

export function getSquirrelUninstallArtifacts({
  executablePath,
  shortcutPaths,
  updateExecutable,
}) {
  const installRoot = path.dirname(updateExecutable);
  const updateExecutableName = path.basename(updateExecutable);
  return [
    ...(executablePath
      ? [{ label: "application executable", path: executablePath }]
      : []),
    ...shortcutPaths,
    {
      label: "Squirrel package cache",
      path: path.join(installRoot, "packages"),
    },
    {
      // Squirrel recreates .dead after FullUninstall and cannot delete the
      // Update.exe executable while that process performs the uninstall. No
      // application payload, package cache, shortcut, or registration may remain.
      allowedRemainingEntries: [".dead", updateExecutableName],
      label: "isolated install root contents",
      path: installRoot,
      requiredRemainingEntries: [".dead"],
    },
  ];
}

function squirrelArtifactRemains(artifact) {
  if (!existsSync(artifact.path)) {
    return false;
  }
  if (!artifact.allowedRemainingEntries) {
    return true;
  }
  try {
    const root = lstatSync(artifact.path);
    if (!root.isDirectory() || root.isSymbolicLink()) {
      return true;
    }
    const allowed = new Set(artifact.allowedRemainingEntries);
    const entries = readdirSync(artifact.path, { withFileTypes: true });
    const required = new Set(
      artifact.requiredRemainingEntries ?? artifact.allowedRemainingEntries,
    );
    if ([...required].some((name) => !allowed.has(name))) {
      return true;
    }
    if (
      entries.some(
        (entry) =>
          !allowed.has(entry.name) ||
          !entry.isFile() ||
          entry.isSymbolicLink(),
      )
    ) {
      return true;
    }
    const remainingNames = new Set(entries.map((entry) => entry.name));
    return [...required].some((name) => !remainingNames.has(name));
  } catch {
    return true;
  }
}

export function getRemainingSquirrelUninstallArtifacts(
  artifacts,
  artifactRemains = squirrelArtifactRemains,
) {
  return artifacts.filter(artifactRemains);
}

export function inspectSquirrelArtifactForDiagnostics(artifact) {
  const diagnostic = {
    label: artifact.label,
    path: artifact.path,
  };
  if (!artifact.allowedRemainingEntries) {
    return diagnostic;
  }
  try {
    const allEntries = readdirSync(artifact.path, { withFileTypes: true })
      .map((entry) => ({
        kind: entry.isSymbolicLink()
          ? "symbolic-link"
          : entry.isDirectory()
            ? "directory"
            : entry.isFile()
              ? "file"
              : "other",
        name: entry.name,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
    const entries = allEntries.slice(0, 20);
    return {
      ...diagnostic,
      entries,
      entryCount: allEntries.length,
      omittedEntryCount: allEntries.length - entries.length,
    };
  } catch (error) {
    return {
      ...diagnostic,
      inspectionError:
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "unknown",
    };
  }
}

async function waitForRemoval(artifacts, timeoutMilliseconds = 30_000) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (getRemainingSquirrelUninstallArtifacts(artifacts).length === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const remaining = getRemainingSquirrelUninstallArtifacts(artifacts);
  throw new Error(
    `The Squirrel uninstall left installed state behind: ${JSON.stringify(
      remaining.map(inspectSquirrelArtifactForDiagnostics),
    )}`,
  );
}

export async function runCleanupSteps(steps) {
  const errors = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Multiple cleanup steps failed.");
  }
}

export async function runWithFallbackPreservingFailure(
  primaryOperation,
  fallbackOperation,
) {
  try {
    return await primaryOperation();
  } catch (primaryError) {
    try {
      await fallbackOperation();
    } catch (fallbackError) {
      throw new AggregateError(
        [primaryError, fallbackError],
        "The primary cleanup and its ownership-checked fallback both failed.",
      );
    }
    throw primaryError;
  }
}

export function createAtMostOnceAsync(operation) {
  let operationPromise;
  return () => {
    operationPromise ??= Promise.resolve().then(operation);
    return operationPromise;
  };
}

async function assertCleanSquirrelPreinstallState(
  shellState,
  expectedShortcuts,
  installRoot,
) {
  const shortcutStates = await Promise.all(
    expectedShortcuts.map(inspectSquirrelShortcut),
  );
  const installRootState = await inspectSquirrelShortcut({
    label: "isolated install root",
    path: installRoot,
  });
  const collisions = [
    ...shortcutStates.filter((shortcut) => shortcut.exists),
    ...(installRootState.exists ? [installRootState] : []),
  ];
  if (shellState.uninstallRegistrationPresent || collisions.length > 0) {
    const details = [
      ...(shellState.uninstallRegistrationPresent
        ? [`HKCU\\${SQUIRREL_UNINSTALL_REGISTRY_PATH}`]
        : []),
      ...collisions.map(({ path: collisionPath }) => collisionPath),
    ];
    throw new Error(
      `Packaged smoke will not overwrite an existing HTML Writer installation: ${details.join(", ")}`,
    );
  }
}

async function waitForSquirrelExternalStateRemoval(
  expectedShortcuts,
  timeoutMilliseconds = 30_000,
) {
  const deadline = Date.now() + timeoutMilliseconds;
  let shellState;
  let shortcutStates = [];
  while (Date.now() < deadline) {
    shellState = await resolveWindowsShellState();
    shortcutStates = await Promise.all(
      expectedShortcuts.map(inspectSquirrelShortcut),
    );
    if (
      !shellState.uninstallRegistrationPresent &&
      shortcutStates.every((shortcut) => !shortcut.exists)
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(
    `The Squirrel uninstall left Windows shell state behind: ` +
      JSON.stringify({
        uninstallRegistrationPresent:
          shellState?.uninstallRegistrationPresent ?? "unknown",
        shortcutStates,
      }),
  );
}

async function removeDirectoryIfNewAndEmpty(directory, existedBefore) {
  if (existedBefore) {
    return;
  }
  try {
    await rmdir(directory);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    if (error?.code === "ENOTEMPTY") {
      throw new Error(
        `A shell directory created during packaged smoke is not empty and was left untouched: ${directory}`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function removeNewEmptyTopLevelUninstallKey(existedBefore) {
  if (existedBefore) {
    return;
  }
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Uninstall')",
    "try { $empty = $null -ne $key -and $key.SubKeyCount -eq 0 -and $key.ValueCount -eq 0 } finally { if ($null -ne $key) { $key.Dispose() } }",
    "if ($empty) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey('Uninstall', $false) }",
  ].join("; ");
  await runWindowsPowerShell(command);
  const shellState = await resolveWindowsShellState();
  if (shellState.topLevelUninstallKeyPresent) {
    throw new Error(
      `HKCU\\Uninstall was absent before packaged smoke but remains ${
        shellState.topLevelUninstallKeyEmpty ? "empty" : "non-empty"
      }; it was left untouched unless safe empty-key deletion succeeded.`,
    );
  }
}

async function readSquirrelShortcutAppUserModelId(shortcutPath) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$shortcut = Get-Item -LiteralPath $env:HTML_WRITER_SHORTCUT_PATH",
    "$shell = New-Object -ComObject Shell.Application",
    "$item = $shell.Namespace($shortcut.Directory.FullName).ParseName($shortcut.Name)",
    "$item.ExtendedProperty('System.AppUserModel.ID')",
  ].join("; ");
  return (
    await runWindowsPowerShell(command, {
      HTML_WRITER_SHORTCUT_PATH: shortcutPath,
    })
  ).stdout.trim();
}

async function readSquirrelShortcutTarget(shortcutPath) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$shell = New-Object -ComObject WScript.Shell",
    "$shell.CreateShortcut($env:HTML_WRITER_SHORTCUT_PATH).TargetPath",
  ].join("; ");
  return (
    await runWindowsPowerShell(command, {
      HTML_WRITER_SHORTCUT_PATH: shortcutPath,
    })
  ).stdout.trim();
}

async function removeOwnedSquirrelShortcut(shortcut, installRoot) {
  const state = await inspectSquirrelShortcut(shortcut);
  if (!state.exists) {
    return;
  }
  assert(
    state.regularFile,
    `Refusing to remove a non-file ${shortcut.label}: ${shortcut.path}`,
  );
  const targetPath = await readSquirrelShortcutTarget(shortcut.path);
  assert(
    windowsPathIsInside(installRoot, targetPath),
    `Refusing to remove ${shortcut.label} because its target is outside the isolated install: ${targetPath}`,
  );
  await rm(shortcut.path, { force: true });
}

async function removeOwnedSquirrelRegistration(installRoot) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${SQUIRREL_UNINSTALL_REGISTRY_PATH}')`,
    "if ($null -eq $key) { return }",
    "try { $actual = [IO.Path]::GetFullPath([string]$key.GetValue('InstallLocation')).TrimEnd([char[]]'\\/') } finally { $key.Dispose() }",
    "$expected = [IO.Path]::GetFullPath($env:HTML_WRITER_INSTALL_ROOT).TrimEnd([char[]]'\\/')",
    "if (-not [StringComparer]::OrdinalIgnoreCase.Equals($actual, $expected)) { throw \"Refusing to remove an uninstall registration owned by $actual\" }",
    `[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey('${SQUIRREL_UNINSTALL_REGISTRY_PATH}', $false)`,
  ].join("; ");
  await runWindowsPowerShell(command, {
    HTML_WRITER_INSTALL_ROOT: installRoot,
  });
}

async function removeOwnedSquirrelStateAfterUninstallFailure({
  expectedShortcuts,
  installRoot,
  localAppData,
}) {
  assert(
    windowsPathIsInside(localAppData, installRoot),
    "The isolated Squirrel install root escaped its temporary local app data.",
  );
  await runCleanupSteps([
    ...expectedShortcuts.map(
      (shortcut) => () => removeOwnedSquirrelShortcut(shortcut, installRoot),
    ),
    () => removeOwnedSquirrelRegistration(installRoot),
    () =>
      rm(installRoot, {
        force: true,
        maxRetries: 10,
        recursive: true,
        retryDelay: 200,
      }),
  ]);
}

async function collectSquirrelFailureDiagnostics({
  environment,
  localAppData,
  expectedShortcuts,
  shellState,
  tempDirectory,
}) {
  let observedShellState = shellState;
  try {
    observedShellState = await resolveWindowsShellState(
      runWindowsPowerShell,
      environment,
    );
  } catch {
    // Preserve the original preparation failure even if diagnostics cannot refresh.
  }
  const shortcutState = await Promise.all(
    expectedShortcuts.map(async (shortcut) => {
      try {
        return await inspectSquirrelShortcut(shortcut);
      } catch (error) {
        return { ...shortcut, inspectionError: String(error) };
      }
    }),
  );
  const installRoot = path.join(localAppData, SQUIRREL_MAKER_NAME);
  const logPaths = [
    path.join(localAppData, "SquirrelTemp", "Squirrel-Install.log"),
    path.join(installRoot, "Squirrel-Shortcut.log"),
    path.join(installRoot, "Squirrel-Deshortcut.log"),
    path.join(tempDirectory, "Squirrel-Uninstall.log"),
  ];
  const logTails = [];
  for (const logPath of logPaths) {
    try {
      const log = await readFile(logPath, "utf8");
      logTails.push({ path: logPath, tail: log.slice(-12_000) });
    } catch {
      logTails.push({ path: logPath, tail: "unavailable" });
    }
  }
  let installRootEntries = [];
  try {
    installRootEntries = (await readdir(installRoot, { withFileTypes: true }))
      .slice(0, 50)
      .map((entry) => ({
        kind: entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : "other",
        name: entry.name,
      }));
  } catch {
    // Installation may fail before the owned root is created.
  }
  let matchingShellShortcuts = "unavailable";
  try {
    const shortcutName = path.win32.basename(expectedShortcuts[0].path);
    const command = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "$matches = @()",
      "if ([IO.Directory]::Exists($env:HTML_WRITER_START_MENU_ROOT)) { $matches += Get-ChildItem -LiteralPath $env:HTML_WRITER_START_MENU_ROOT -Filter $env:HTML_WRITER_SHORTCUT_NAME -File -Recurse | Select-Object -First 20 -ExpandProperty FullName }",
      "$desktopCandidate = Join-Path $env:HTML_WRITER_DESKTOP_ROOT $env:HTML_WRITER_SHORTCUT_NAME",
      "if ([IO.File]::Exists($desktopCandidate)) { $matches += $desktopCandidate }",
      "@($matches | Select-Object -Unique -First 20) | ConvertTo-Json -Compress",
    ].join("; ");
    matchingShellShortcuts = (
      await runWindowsPowerShell(command, {
        HTML_WRITER_DESKTOP_ROOT: observedShellState.desktopRoot,
        HTML_WRITER_SHORTCUT_NAME: shortcutName,
        HTML_WRITER_START_MENU_ROOT: observedShellState.startMenuRoot,
      })
    ).stdout.trim();
  } catch {
    // Keep diagnostics best-effort so they never replace the primary failure.
  }
  return [
    "Squirrel diagnostics:",
    JSON.stringify(
      {
        localAppData,
        uninstallRegistrationPresent:
          observedShellState.uninstallRegistrationPresent,
        topLevelUninstallKeyPresent:
          observedShellState.topLevelUninstallKeyPresent,
        topLevelUninstallKeyEmpty:
          observedShellState.topLevelUninstallKeyEmpty,
        installRootEntries,
        matchingShellShortcuts,
        shortcutState,
      },
      null,
      2,
    ),
    "Squirrel log tails:",
    JSON.stringify(logTails, null, 2),
  ].join("\n");
}

export function createMacDmgMountLifecycle({ mountPoint, executeFile }) {
  let detachRequired = false;
  let cleanupPromise;

  return {
    verify(artifactPath) {
      return executeFile(
        "/usr/bin/hdiutil",
        ["verify", artifactPath],
        { timeout: MAC_HDIUTIL_TIMEOUTS.verify },
      );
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
    await execFileAsync("/usr/bin/ditto", [
      "-x",
      "-k",
      "--norsrc",
      artifactPath,
      destination,
    ]);
    return;
  }
  if (process.platform === "win32") {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "Expand-Archive -LiteralPath $env:HTML_WRITER_ZIP_PATH -DestinationPath $env:HTML_WRITER_ZIP_DESTINATION -Force",
    ].join("; ");
    await runWindowsPowerShell(command, {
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
  temporaryRoot,
  executeFile = execFileAsync,
  makeDirectory = mkdir,
  ensureAccess = access,
}) {
  if (artifact.kind === "zip") {
    const extracted = path.join(temporaryRoot, "zip");
    await extractZip(artifact.path, extracted);
    const appPath = await findNamedEntry(
      extracted,
      `${manifest.product.name}.app`,
      "directory",
    );
    assert(appPath, "The macOS ZIP did not contain the application bundle.");
    return {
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
    const appPath = path.join(mountPoint, `${manifest.product.name}.app`);
    await ensureAccess(appPath);
    return {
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

async function prepareWindowsPortable({ artifact, manifest, temporaryRoot }) {
  const extracted = path.join(temporaryRoot, "portable");
  await extractZip(artifact.path, extracted);
  const executablePath = await findNamedEntry(
    extracted,
    `${manifest.product.executableName}.exe`,
    "file",
  );
  assert(executablePath, "The portable ZIP did not contain the application executable.");
  return {
    executablePath,
    verificationResults: ["archive-metadata", "zip-extraction"],
    cleanup: async () => undefined,
  };
}

async function prepareWindowsInstaller({ artifact, manifest, temporaryRoot }) {
  const isolatedProfile = await createIsolatedWindowsProfile(temporaryRoot);
  const {
    profile,
    localAppData,
    roamingAppData,
    tempDirectory: temp,
  } = isolatedProfile;
  const environment = {
    ...process.env,
    USERPROFILE: profile,
    LOCALAPPDATA: localAppData,
    APPDATA: roamingAppData,
    TEMP: temp,
    TMP: temp,
  };
  const shellState = await resolveWindowsShellState(
    runWindowsPowerShell,
    environment,
  );
  const companyName = await readSquirrelCompanyName();
  const expectedShortcuts = getSquirrelShortcutPaths(
    shellState,
    manifest.product.name,
    companyName,
  );
  const startMenuCompanyDirectory = path.dirname(expectedShortcuts[0].path);
  const companyDirectoryExistedBefore = await lstat(startMenuCompanyDirectory)
    .then(() => true)
    .catch((error) => {
      if (error?.code === "ENOENT") {
        return false;
      }
      throw error;
    });
  const installRoot = path.join(localAppData, SQUIRREL_MAKER_NAME);
  await assertCleanSquirrelPreinstallState(
    shellState,
    expectedShortcuts,
    installRoot,
  );
  assert.equal(
    await authenticodeStatus(artifact.path),
    "NotSigned",
    "The preview Squirrel installer must be classified as unsigned.",
  );
  let installAttempted = false;
  let executablePath;
  let shortcutPaths = [];
  let updateExecutable;
  const verificationResults = [
    "squirrel-installed",
    "installer-signature-class",
    "start-menu-shortcut",
    "desktop-shortcut",
    "squirrel-aumid",
  ];

  // Cleanup is deliberately at-most-once, including failures. Retrying a
  // partly completed uninstall without a fresh ownership snapshot is unsafe.
  const cleanup = createAtMostOnceAsync(async () => {
    updateExecutable ??= await waitForSquirrelUpdateExecutable(localAppData);

    if (!updateExecutable) {
      const currentShellState = await resolveWindowsShellState();
      const currentShortcutStates = await Promise.all(
        expectedShortcuts.map(inspectSquirrelShortcut),
      );
      await runCleanupSteps([
        async () => {
          assert(
            currentShortcutStates.every((shortcut) => !shortcut.exists) &&
              !currentShellState.uninstallRegistrationPresent,
            "Squirrel changed Windows shell state without installing Update.exe; automatic cleanup cannot proceed safely.",
          );
        },
        () =>
          removeDirectoryIfNewAndEmpty(
            startMenuCompanyDirectory,
            companyDirectoryExistedBefore,
          ),
        () =>
          removeNewEmptyTopLevelUninstallKey(
            shellState.topLevelUninstallKeyPresent,
          ),
      ]);
      return;
    }

    const uninstallArtifacts = getSquirrelUninstallArtifacts({
      executablePath,
      shortcutPaths: expectedShortcuts,
      updateExecutable,
    });
    await runCleanupSteps([
      () =>
        runWithFallbackPreservingFailure(
          async () => {
            await execFileAsync(updateExecutable, ["--uninstall", "-s"], {
              env: environment,
              timeout: 120_000,
            });
            await waitForRemoval(uninstallArtifacts);
            await waitForSquirrelExternalStateRemoval(expectedShortcuts);
          },
          () =>
            removeOwnedSquirrelStateAfterUninstallFailure({
              expectedShortcuts,
              installRoot,
              localAppData,
            }),
        ),
      () => waitForRemoval(uninstallArtifacts),
      () => waitForSquirrelExternalStateRemoval(expectedShortcuts),
      () =>
        removeDirectoryIfNewAndEmpty(
          startMenuCompanyDirectory,
          companyDirectoryExistedBefore,
        ),
      () =>
        removeNewEmptyTopLevelUninstallKey(
          shellState.topLevelUninstallKeyPresent,
        ),
    ]);
    if (!verificationResults.includes("squirrel-uninstalled")) {
      verificationResults.push("squirrel-uninstalled");
    }
  });

  try {
    installAttempted = true;
    await execFileAsync(artifact.path, ["--silent"], {
      env: environment,
      timeout: 120_000,
    });
    updateExecutable = await waitForSquirrelUpdateExecutable(localAppData);
    assert(
      updateExecutable,
      "Squirrel did not install its update/uninstall executable.",
    );
    executablePath = await findInstalledWindowsApplicationExecutable(
      installRoot,
      `${manifest.product.executableName}.exe`,
    );
    shortcutPaths = await waitForSquirrelShortcuts(expectedShortcuts);
    const expectedAppUserModelId = getSquirrelAppUserModelId(
      SQUIRREL_MAKER_NAME,
      `${manifest.product.executableName}.exe`,
    );
    for (const shortcut of shortcutPaths) {
      assert.equal(
        await readSquirrelShortcutAppUserModelId(shortcut.path),
        expectedAppUserModelId,
        `The ${shortcut.label} AUMID drifted from the runtime Squirrel identity.`,
      );
    }
    const installedShellState = await resolveWindowsShellState(
      runWindowsPowerShell,
      environment,
    );
    assert(
      installedShellState.uninstallRegistrationPresent,
      "Squirrel did not register HTML Writer for uninstall.",
    );
    const uninstallArtifacts = getSquirrelUninstallArtifacts({
      executablePath,
      shortcutPaths,
      updateExecutable,
    });
    const packageCache = uninstallArtifacts.find(
      (candidate) => candidate.label === "Squirrel package cache",
    );
    assert(packageCache, "The Squirrel package-cache proof is unavailable.");
    await access(packageCache.path).catch(() => {
      throw new Error("Squirrel did not install its package cache.");
    });
    return {
      executablePath,
      launchEnvironment: environment,
      verificationResults,
      cleanup,
    };
  } catch (preparationError) {
    if (!installAttempted) {
      throw preparationError;
    }
    const diagnostics = await collectSquirrelFailureDiagnostics({
      environment,
      localAppData,
      expectedShortcuts,
      shellState,
      tempDirectory: temp,
    });
    const diagnosedError = new Error(
      `${preparationError instanceof Error ? preparationError.message : String(preparationError)}\n${diagnostics}`,
      { cause: preparationError },
    );
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [diagnosedError, cleanupError],
        "The Windows installer failed and its partial installation could not be cleaned up.",
      );
    }
    throw diagnosedError;
  }
}

export async function prepareReleaseArtifact(options) {
  if (options.target.platform === "darwin") {
    return prepareMacArtifact(options);
  }
  if (options.target.platform === "win32") {
    if (options.artifact.kind === "zip") {
      return prepareWindowsPortable(options);
    }
    if (options.artifact.kind === "squirrel") {
      return prepareWindowsInstaller(options);
    }
  }
  throw new Error(
    `No native package adapter for ${options.target.id}/${options.artifact.kind}.`,
  );
}

async function assertPackagedResources(resourcesPath) {
  await Promise.all([
    access(path.join(resourcesPath, "app.asar")),
    access(path.join(resourcesPath, "templates", "builtin", "foundry", "html-writer-template.json")),
    access(path.join(resourcesPath, "templates", "builtin", "plain", "html-writer-template.json")),
    access(path.join(resourcesPath, "LICENSE")),
    access(path.join(resourcesPath, "THIRD_PARTY_NOTICES.md")),
    access(
      path.join(
        resourcesPath,
        "third_party",
        "licenses",
        "electron-MIT.txt",
      ),
    ),
    access(
      path.join(
        resourcesPath,
        "third_party",
        "licenses",
        "ibm-plex-mono-OFL-1.1.txt",
      ),
    ),
    access(
      path.join(
        resourcesPath,
        "third_party",
        "licenses",
        "inter-tight-OFL-1.1.txt",
      ),
    ),
    access(path.join(resourcesPath, "runtime-notices", "LICENSE")),
    access(
      path.join(
        resourcesPath,
        "runtime-notices",
        "LICENSES.chromium.html",
      ),
    ),
  ]);
  const projectNoticePairs = [
    ["LICENSE", "LICENSE"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
    [
      path.join("third_party", "licenses", "electron-MIT.txt"),
      path.join("third_party", "licenses", "electron-MIT.txt"),
    ],
    [
      path.join("third_party", "licenses", "ibm-plex-mono-OFL-1.1.txt"),
      path.join("third_party", "licenses", "ibm-plex-mono-OFL-1.1.txt"),
    ],
    [
      path.join("third_party", "licenses", "inter-tight-OFL-1.1.txt"),
      path.join("third_party", "licenses", "inter-tight-OFL-1.1.txt"),
    ],
  ];
  for (const [packagedPath, sourcePath] of projectNoticePairs) {
    assert.equal(
      await sha256File(path.join(resourcesPath, packagedPath)),
      await sha256File(path.join(repositoryRoot, sourcePath)),
      `The packaged project notice ${packagedPath} does not match the repository source.`,
    );
  }
  const noticePairs = [
    ["LICENSE", path.join(repositoryRoot, "node_modules", "electron", "LICENSE")],
    [
      "LICENSES.chromium.html",
      path.join(repositoryRoot, "out", "runtime-notices", "LICENSES.chromium.html"),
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

function assertAsarContents(archivePath, expectedVersion) {
  const entries = new Set(listPackage(archivePath));
  for (const entry of [
    "/.webpack/main/index.js",
    "/.webpack/main/conversionWorker.js",
    "/.webpack/renderer/main_window/index.html",
    "/.webpack/renderer/main_window/preload.js",
    "/.webpack/renderer/document_view/preload.js",
    "/package.json",
  ]) {
    assert(entries.has(entry), `The package is missing ${entry}.`);
  }
  const packagedMetadata = JSON.parse(extractFile(archivePath, "package.json").toString("utf8"));
  assert.equal(
    packagedMetadata.version,
    expectedVersion,
    "The packaged metadata version does not match the release manifest.",
  );
}

async function assertFuses(fuseTarget) {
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

async function inspectMacApplication({ prepared, target, manifest }) {
  const { stdout: architectures } = await execFileAsync("/usr/bin/lipo", [
    "-archs",
    prepared.executablePath,
  ]);
  assert(
    lipoOutputMatchesTargetArchitecture(architectures, target.arch),
    `The packaged executable architecture is ${architectures.trim()}, expected ${target.arch}.`,
  );
  const infoPath = path.join(prepared.appPath, "Contents", "Info.plist");
  const [shortVersion, buildVersion, bundleId] = await Promise.all(
    ["CFBundleShortVersionString", "CFBundleVersion", "CFBundleIdentifier"].map(
      async (key) =>
        (
          await execFileAsync("/usr/bin/plutil", [
            "-extract",
            key,
            "raw",
            infoPath,
          ])
        ).stdout.trim(),
    ),
  );
  assert.equal(shortVersion, manifest.product.version);
  assert.equal(buildVersion, manifest.product.version);
  assert.equal(bundleId, manifest.product.applicationId);
  const { stderr: signature } = await execFileAsync("/usr/bin/codesign", [
    "-dvvv",
    prepared.appPath,
  ]);
  assert.match(signature, /Signature=adhoc/i, "The preview package must use an ad-hoc signature.");
  await execFileAsync("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    prepared.appPath,
  ]);
  const resourcesPath = path.join(prepared.appPath, "Contents", "Resources");
  await assertPackagedResources(resourcesPath);
  const archivePath = path.join(resourcesPath, "app.asar");
  assertAsarContents(archivePath, manifest.product.version);
  await assertFuses(prepared.appPath);
  return [
    "architecture",
    "version",
    "application-id",
    "resources",
    "licenses",
    "runtime-notices",
    "fuses",
    "signature-class",
  ];
}

async function authenticodeStatus(executablePath) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "(Get-AuthenticodeSignature -LiteralPath $env:HTML_WRITER_EXECUTABLE_PATH).Status.ToString()",
  ].join("; ");
  return (
    await runWindowsPowerShell(command, {
      HTML_WRITER_EXECUTABLE_PATH: executablePath,
    })
  ).stdout.trim();
}

async function inspectWindowsApplication({ prepared, target, manifest }) {
  const executableBytes = await readFile(prepared.executablePath);
  assert.equal(
    readPortableExecutableArchitecture(executableBytes),
    target.arch,
    "The Windows executable architecture does not match the release target.",
  );
  assert.equal(
    await authenticodeStatus(prepared.executablePath),
    "NotSigned",
    "The preview Windows executable must be classified as unsigned.",
  );
  const applicationRoot = path.dirname(prepared.executablePath);
  const resourcesPath = path.join(applicationRoot, "resources");
  await assertPackagedResources(resourcesPath);
  const archivePath = path.join(resourcesPath, "app.asar");
  assertAsarContents(archivePath, manifest.product.version);
  await assertFuses(prepared.executablePath);
  return [
    "architecture",
    "version",
    "resources",
    "licenses",
    "runtime-notices",
    "fuses",
    "signature-class",
  ];
}

export async function inspectPreparedApplication(options) {
  if (options.target.platform === "darwin") {
    return inspectMacApplication(options);
  }
  if (options.target.platform === "win32") {
    return inspectWindowsApplication(options);
  }
  throw new Error(`Unsupported inspection platform ${options.target.platform}.`);
}

export function assertNativeTarget(target) {
  if (target.platform !== process.platform || target.arch !== process.arch) {
    throw new Error(
      `Packaged smoke for ${target.id} requires ${target.platform}/${target.arch}; this host is ${process.platform}/${process.arch}.`,
    );
  }
}
