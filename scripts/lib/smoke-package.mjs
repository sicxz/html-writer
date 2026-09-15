import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { extractFile, listPackage, statFile } from "@electron/asar";
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";

import { parseCliOptions } from "./cli-options.mjs";
import { getReleaseTarget } from "./release-manifest.mjs";
import { verifyReleaseZip } from "./artifact-finalizer.mjs";
import { sameFileIdentity, sha256File } from "./file-identity.mjs";
import {
  assertNativeApplicationTree,
  validateNativeApplicationTree,
} from "./native-build-proof.mjs";
import {
  assertContainedRealDirectory,
  isWebpackCompilationProofPath,
  verifyWebpackBundleLicenseCoverage,
} from "../production-licenses.mjs";

const execFileAsync = promisify(execFile);
const NATIVE_COMMAND_TIMEOUT_MS = 120_000;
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
const WINDOWS_POWERSHELL_UTF8_BOOTSTRAP =
  "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)";
export const COMPILER_PROOF_CAPTURE_ENV =
  "HTML_WRITER_CAPTURE_COMPILER_PROOF";
export const COMPILER_PROOF_MESSAGE_TYPE =
  "html-writer-webpack-compilation-proof";
const POSIX_LAUNCH_ENVIRONMENT_NAMES = Object.freeze([
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_ADDRESS",
  "LC_COLLATE",
  "LC_CTYPE",
  "LC_IDENTIFICATION",
  "LC_MEASUREMENT",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NAME",
  "LC_NUMERIC",
  "LC_PAPER",
  "LC_TELEPHONE",
  "LC_TIME",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
]);
const MAC_LAUNCH_ENVIRONMENT_NAMES = Object.freeze([
  "__CF_USER_TEXT_ENCODING",
  "SECURITYSESSIONID",
]);
const LINUX_LAUNCH_ENVIRONMENT_NAMES = Object.freeze([
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
]);
const WINDOWS_LAUNCH_ENVIRONMENT_NAMES = Object.freeze([
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PATHEXT",
]);
const ACTIVE_RUNTIME_ARCHIVE_PATH = /\.(?:cjs|mjs|js|html?|node|wasm)$/i;
const SOURCE_MAP_ARCHIVE_PATH = /\.map$/i;
const WEBPACK_ARCHIVE_PREFIX = "/.webpack/";
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

export function createPackagedAppLaunchEnvironment(
  inheritedEnvironment = process.env,
  platform = process.platform,
) {
  assert(
    inheritedEnvironment && typeof inheritedEnvironment === "object",
    "A packaged application launch environment is required.",
  );
  assert(
    platform === "darwin" || platform === "linux" || platform === "win32",
    `Unsupported packaged application launch platform ${platform}.`,
  );
  // App-scoped smoke controls are intentionally absent here. The caller adds
  // only the exact values created for a single packaged launch.
  if (platform === "win32") {
    const windowsSystem = resolveWindowsSystemExecution(inheritedEnvironment);
    const environment = {
      ...windowsSystem.environment,
      COMSPEC: path.win32.join(windowsSystem.system32, "cmd.exe"),
    };
    for (const name of WINDOWS_LAUNCH_ENVIRONMENT_NAMES) {
      const matches = Object.entries(inheritedEnvironment).filter(
        ([candidate]) => candidate.toUpperCase() === name,
      );
      const values = matches
        .map(([, value]) => value)
        .filter((value) => typeof value === "string");
      assert(
        values.every((value) => value === values[0]),
        `Windows environment contains conflicting ${name} values.`,
      );
      if (values.length > 0) {
        environment[name] = values[0];
      }
    }
    return environment;
  }
  const environment = {};
  const allowedNames = [
    ...POSIX_LAUNCH_ENVIRONMENT_NAMES,
    ...(platform === "darwin"
      ? MAC_LAUNCH_ENVIRONMENT_NAMES
      : LINUX_LAUNCH_ENVIRONMENT_NAMES),
  ];
  for (const name of allowedNames) {
    const value = inheritedEnvironment[name];
    if (typeof value !== "string") {
      continue;
    }
    environment[name] = value;
  }
  environment.PATH =
    platform === "darwin"
      ? "/usr/bin:/bin:/usr/sbin:/sbin"
      : "/usr/bin:/bin";
  return environment;
}

export function createPackagedAppLaunchInvocation({
  inheritedEnvironment = process.env,
  platform = process.platform,
  temporaryRoot,
  smokeRoot,
  userDataPath,
  debuggingPort,
  dialogCapability,
}) {
  const pathImplementation = platform === "win32" ? path.win32 : path.posix;
  for (const [label, value] of [
    ["temporary root", temporaryRoot],
    ["canonical smoke root", smokeRoot],
    ["user-data path", userDataPath],
  ]) {
    assert(
      typeof value === "string" &&
        pathImplementation.isAbsolute(value) &&
        !value.includes("\0"),
      `Packaged application ${label} must be an absolute native path.`,
    );
  }
  assert(
    Number.isSafeInteger(debuggingPort) &&
      debuggingPort >= 1 &&
      debuggingPort <= 65_535,
    "Packaged application debugging port is invalid.",
  );
  assert.match(
    dialogCapability,
    /^[a-f0-9]{64}$/,
    "Packaged application dialog capability is invalid.",
  );
  const environment = Object.freeze({
    ...createPackagedAppLaunchEnvironment(inheritedEnvironment, platform),
    ELECTRON_ENABLE_LOGGING: "1",
    HTML_WRITER_SMOKE_ROOT: smokeRoot,
    HTML_WRITER_SMOKE_DIALOG_CAPABILITY: dialogCapability,
  });
  const arguments_ = Object.freeze([
    `--user-data-dir=${userDataPath}`,
    `--remote-debugging-port=${debuggingPort}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-allow-origins=http://127.0.0.1:${debuggingPort}`,
    "--enable-logging=stderr",
  ]);
  return Object.freeze({
    arguments: arguments_,
    options: Object.freeze({
      // An isolated cwd prevents a pull request from supplying search-order
      // libraries beside the runner and impersonating packaged-candidate code.
      cwd: temporaryRoot,
      env: environment,
      stdio: Object.freeze(["ignore", "pipe", "pipe"]),
    }),
  });
}

export function createNativeCommandRunner(executeFile = execFileAsync) {
  assert.equal(
    typeof executeFile,
    "function",
    "A native command executor is required.",
  );
  return async function runNativeCommand(
    context,
    executable,
    arguments_,
    options = {},
  ) {
    assert(
      typeof context === "string" && context.trim().length > 0,
      "Native command context is required.",
    );
    try {
      return await executeFile(executable, arguments_, {
        ...options,
        timeout: NATIVE_COMMAND_TIMEOUT_MS,
      });
    } catch (error) {
      throw new Error(`Native command failed during ${context}.`, {
        cause: error,
      });
    }
  };
}

const runNativeCommand = createNativeCommandRunner();

export function parseSmokeArguments(argv, repositoryRoot) {
  const valueOptions = [
    "--target-id",
    "--artifact-dir",
    "--result",
    "--screenshot",
    "--compiler-proof-file",
    "--compiler-proof-sha256",
    "--native-tree-file",
    "--native-tree-sha256",
    "--webpack-bundle-dir",
  ];
  const values = parseCliOptions(argv, { valueOptions });
  const valueFor = (option) => values[option.slice(2)];
  for (const required of [
    "--target-id",
    "--artifact-dir",
    "--result",
    "--compiler-proof-file",
    "--compiler-proof-sha256",
    "--native-tree-file",
    "--native-tree-sha256",
    "--webpack-bundle-dir",
  ]) {
    if (!Object.hasOwn(values, required.slice(2))) {
      throw new Error(`Packaged smoke requires ${required}.`);
    }
  }
  const resolveConfinedInput = (name) => {
    const resolvedRoot = path.resolve(repositoryRoot);
    const resolved = path.resolve(resolvedRoot, valueFor(name));
    const relative = path.relative(resolvedRoot, resolved);
    assert(
      relative.length > 0 &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative),
      `Packaged smoke ${name} must stay inside the repository workspace.`,
    );
    return resolved;
  };
  return {
    targetId: valueFor("--target-id"),
    artifactDirectory: path.resolve(
      repositoryRoot,
      valueFor("--artifact-dir"),
    ),
    resultPath: path.resolve(repositoryRoot, valueFor("--result")),
    screenshotPath: Object.hasOwn(values, "screenshot")
      ? path.resolve(repositoryRoot, valueFor("--screenshot"))
      : undefined,
    compilerProofPath: resolveConfinedInput("--compiler-proof-file"),
    compilerProofSha256: valueFor("--compiler-proof-sha256"),
    nativeTreePath: resolveConfinedInput("--native-tree-file"),
    nativeTreeSha256: valueFor("--native-tree-sha256"),
    webpackBundleDirectory: path.resolve(
      repositoryRoot,
      valueFor("--webpack-bundle-dir"),
    ),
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
  const windowsSystem = resolveWindowsSystemExecution(inheritedEnvironment);
  return {
    executable: windowsSystem.powershell,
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
      cwd: windowsSystem.system32,
      env: { ...windowsSystem.environment, ...environmentOverrides },
      windowsHide: true,
    },
  };
}

export function resolveWindowsSystemExecution(environment = process.env) {
  const suppliedRoots = Object.entries(environment)
    .filter(([name, value]) =>
      value && ["systemroot", "windir"].includes(name.toLowerCase()),
    )
    .map(([, value]) => path.win32.normalize(value));
  assert(
    suppliedRoots.length > 0,
    "Windows native inspection requires SystemRoot or WINDIR.",
  );
  const systemRoot = suppliedRoots[0];
  assert(
    suppliedRoots.every(
      (candidate) => candidate.toLowerCase() === systemRoot.toLowerCase(),
    ),
    "Windows SystemRoot and WINDIR disagree.",
  );
  const parsed = path.win32.parse(systemRoot);
  assert(
    path.win32.isAbsolute(systemRoot) &&
      !systemRoot.startsWith("\\\\") &&
      path.win32.dirname(systemRoot).toLowerCase() ===
        parsed.root.toLowerCase() &&
      path.win32.basename(systemRoot).toLowerCase() === "windows",
    `Windows system root is not canonical: ${systemRoot}.`,
  );
  const system32 = path.win32.join(systemRoot, "System32");
  return Object.freeze({
    systemRoot,
    system32,
    powershell: path.win32.join(
      system32,
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    taskkill: path.win32.join(system32, "taskkill.exe"),
    environment: Object.freeze({
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      PATH: system32,
    }),
  });
}

function immutableJsonValue(value) {
  const copy = JSON.parse(JSON.stringify(value));
  const freeze = (candidate) => {
    if (
      candidate &&
      typeof candidate === "object" &&
      !Object.isFrozen(candidate)
    ) {
      for (const nested of Object.values(candidate)) {
        freeze(nested);
      }
      Object.freeze(candidate);
    }
    return candidate;
  };
  return freeze(copy);
}

export function createCompilerProofMessageReceiver(expectedTargetId) {
  assert.match(
    expectedTargetId,
    /^(?:darwin-(?:arm64|x64)|win32-x64)$/,
    "A canonical native target is required for compiler proof handoff.",
  );
  let proof;
  return Object.freeze({
    accept(message) {
      assert.equal(
        proof,
        undefined,
        "Compiler proof was already received for this Forge run.",
      );
      assert(
        message && typeof message === "object" && !Array.isArray(message),
        "Compiler proof handoff message must be an object.",
      );
      assert.equal(
        message.type,
        COMPILER_PROOF_MESSAGE_TYPE,
        "Compiler proof handoff message type is invalid.",
      );
      assert.equal(
        message.targetId,
        expectedTargetId,
        "Compiler proof handoff target does not match the Forge run.",
      );
      assert(
        message.compiler &&
          typeof message.compiler === "object" &&
          !Array.isArray(message.compiler),
        "Compiler proof handoff payload must be an object.",
      );
      validateNativeApplicationTree(message.nativeApplicationTree, {
        expectedTarget: {
          id: expectedTargetId,
          platform: expectedTargetId.split("-")[0],
          arch: expectedTargetId.slice(expectedTargetId.indexOf("-") + 1),
        },
      });
      proof = immutableJsonValue({
        compiler: message.compiler,
        nativeApplicationTree: message.nativeApplicationTree,
      });
    },
    take() {
      assert(
        proof,
        "Forge emitted no compiler/native origin proof for packaged smoke.",
      );
      return proof;
    },
  });
}

async function runWindowsPowerShell(
  context,
  command,
  environmentOverrides,
) {
  const invocation = createWindowsPowerShellInvocation(
    command,
    environmentOverrides,
  );
  return runNativeCommand(
    context,
    invocation.executable,
    invocation.arguments,
    invocation.options,
  );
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
    executable.subarray(peOffset, peOffset + 4).toString("binary") !== "PE\0\0"
  ) {
    throw new Error("The executable has no valid PE header.");
  }
  return decodePortableExecutableMachine(executable.readUInt16LE(peOffset + 4));
}

function decodePortableExecutableMachine(machine) {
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

export async function readPortableExecutableArchitectureFromFile(
  executablePath,
) {
  const executable = await open(executablePath, "r");
  try {
    const dosHeader = Buffer.alloc(64);
    const { bytesRead: dosHeaderBytesRead } = await executable.read(
      dosHeader,
      0,
      dosHeader.length,
      0,
    );
    if (
      dosHeaderBytesRead !== dosHeader.length ||
      dosHeader.subarray(0, 2).toString("ascii") !== "MZ"
    ) {
      throw new Error("The executable has no valid DOS header.");
    }

    const peOffset = dosHeader.readUInt32LE(0x3c);
    const peHeader = Buffer.alloc(6);
    const { bytesRead: peHeaderBytesRead } = await executable.read(
      peHeader,
      0,
      peHeader.length,
      peOffset,
    );
    if (
      peHeaderBytesRead !== peHeader.length ||
      peHeader.subarray(0, 4).toString("binary") !== "PE\0\0"
    ) {
      throw new Error("The executable has no valid PE header.");
    }

    return decodePortableExecutableMachine(peHeader.readUInt16LE(4));
  } finally {
    await executable.close();
  }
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

export { sha256File };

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

export function assertPackagedPreviewVisibility({
  platform,
  screenLocked,
  shellVisibility,
  documentVisibility,
  nativeWindowState,
}) {
  const displayVisible =
    shellVisibility === "visible" && documentVisibility === "visible";
  const nativeWindowVisible =
    nativeWindowState?.shellVisible === true &&
    nativeWindowState?.shellMinimized === false &&
    nativeWindowState?.documentViewVisible === true;
  assert(
    nativeWindowVisible,
    "The packaged native application surfaces were hidden or minimized after the foreground retry.",
  );
  assert(
    displayVisible || (platform === "darwin" && screenLocked === true),
    `The packaged application was not display-visible after the foreground retry ` +
      `(shell: ${shellVisibility}, document: ${documentVisibility}).`,
  );
  return {
    displayVisibility:
      platform === "darwin" && screenLocked === true
        ? "screen-locked"
        : "visible",
    nativeWindowVisible,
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

export async function runWithCleanupPreservingFailure(operation, cleanup) {
  let operationFailed = false;
  let operationError;
  let result;
  try {
    result = await operation();
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }
  try {
    await cleanup();
  } catch (cleanupError) {
    if (operationFailed) {
      throw new AggregateError(
        [operationError, cleanupError],
        "The operation and its cleanup both failed.",
      );
    }
    throw cleanupError;
  }
  if (operationFailed) {
    throw operationError;
  }
  return result;
}

export async function terminateWindowsProcessTree(
  child,
  closed,
  executeFile = execFileAsync,
  timeoutMilliseconds = 5_000,
  environment = process.env,
) {
  assert(child && typeof child === "object", "A child process is required.");
  assert(
    closed && typeof closed.then === "function",
    "A child close promise is required.",
  );
  assert(
    Number.isFinite(timeoutMilliseconds) && timeoutMilliseconds >= 0,
    "The Windows process-tree timeout must be non-negative.",
  );
  let timeout;
  const stillRunning = child.exitCode === null && child.signalCode === null;
  if (stillRunning) {
    assert(
      Number.isSafeInteger(child.pid) && child.pid > 0,
      "A positive Windows process ID is required.",
    );
  }
  const terminated = stillRunning
    ? Promise.resolve().then(() => {
        const windowsSystem = resolveWindowsSystemExecution(environment);
        return executeFile(
          windowsSystem.taskkill,
          ["/PID", String(child.pid), "/T", "/F"],
          {
            cwd: windowsSystem.system32,
            env: windowsSystem.environment,
            timeout: timeoutMilliseconds,
            windowsHide: true,
          },
        );
      })
    : Promise.resolve();
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(
      () =>
        reject(
          new Error(
            `The packaged Windows application process tree did not terminate and close within ${timeoutMilliseconds} ms (PID ${String(child.pid)}).`,
          ),
        ),
      timeoutMilliseconds,
    );
  });
  try {
    await Promise.race([Promise.all([terminated, closed]), deadline]);
  } finally {
    clearTimeout(timeout);
  }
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
    await runWindowsPowerShell(
      "Windows ZIP extraction",
      command,
      {
        HTML_WRITER_ZIP_PATH: artifactPath,
        HTML_WRITER_ZIP_DESTINATION: destination,
      },
    );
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

async function prepareWindowsPortable({ artifact, manifest, target, temporaryRoot }) {
  const archiveEntries = await verifyReleaseZip(artifact.path, target);
  assertCanonicalArchiveApplicationPayload(
    archiveEntries,
    { platform: "win32" },
    manifest,
  );
  const extracted = path.join(temporaryRoot, "portable");
  await extractZip(artifact.path, extracted);
  const executablePath = await assertWindowsPortableInventory(
    extracted,
    { expectedExecutableName: manifest.product.executableName },
  );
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

async function assertPackagedResources(resourcesPath) {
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
    ".webpack/main",
    "The packaged metadata main must remain .webpack/main.",
  );
  assert(
    packagedBytes.equals(reviewedBytes),
    "The packaged metadata bytes do not exactly match reviewed package.json.",
  );
  return packagedMetadata;
}

export async function assertAsarContents(
  archivePath,
  expectedProduct,
  webpackProof,
) {
  const entries = new Set(listPackage(archivePath));
  const fileEntries = [...entries].filter((entry) => {
    const metadata = statFile(archivePath, entry.slice(1));
    return !metadata.files;
  });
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
  assertPackagedPackageMetadata(
    extractFile(archivePath, "package.json"),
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
    (relativePath) => extractFile(archivePath, `.webpack/${relativePath}`),
    compilerAuditedRuntimeAssets,
  );
  assert.deepEqual(
    packagedProofFiles,
    webpackProof.compilationProofFiles.map(({ relativePath }) => relativePath),
    "The packaged webpack compilation-proof inventory differs from the compiler-audited build.",
  );
  for (const proofFile of webpackProof.compilationProofFiles) {
    const packaged = extractFile(
      archivePath,
      `.webpack/${proofFile.relativePath}`,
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

async function inspectMacApplication({
  prepared,
  target,
  manifest,
  webpackProof,
}) {
  const { stdout: architectures } = await runNativeCommand(
    "macOS architecture inspection",
    "/usr/bin/lipo",
    ["-archs", prepared.executablePath],
  );
  assert(
    lipoOutputMatchesTargetArchitecture(architectures, target.arch),
    `The packaged executable architecture is ${architectures.trim()}, expected ${target.arch}.`,
  );
  const infoPath = path.join(prepared.appPath, "Contents", "Info.plist");
  const [shortVersion, buildVersion, bundleId] = await Promise.all(
    ["CFBundleShortVersionString", "CFBundleVersion", "CFBundleIdentifier"].map(
      async (key) =>
        (
          await runNativeCommand(
            `macOS Info.plist ${key} inspection`,
            "/usr/bin/plutil",
            ["-extract", key, "raw", infoPath],
          )
        ).stdout.trim(),
    ),
  );
  assert.equal(shortVersion, manifest.product.version);
  assert.equal(buildVersion, manifest.product.version);
  assert.equal(bundleId, manifest.product.applicationId);
  const { stderr: signature } = await runNativeCommand(
    "macOS signature-class inspection",
    "/usr/bin/codesign",
    ["-dvvv", prepared.appPath],
  );
  assert.match(
    signature,
    /Signature=adhoc/i,
    "The preview package must use an ad-hoc signature.",
  );
  await runNativeCommand(
    "macOS signature verification",
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", prepared.appPath],
  );
  const resourcesPath = path.join(prepared.appPath, "Contents", "Resources");
  await assertPackagedResources(resourcesPath);
  const archivePath = path.join(resourcesPath, "app.asar");
  await assertAsarContents(
    archivePath,
    manifest.product,
    webpackProof,
  );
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
    await runWindowsPowerShell(
      "Windows Authenticode inspection",
      command,
      { HTML_WRITER_EXECUTABLE_PATH: executablePath },
    )
  ).stdout.trim();
}

async function inspectWindowsApplication({
  prepared,
  target,
  manifest,
  webpackProof,
}) {
  assert.equal(
    await readPortableExecutableArchitectureFromFile(prepared.executablePath),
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
  await assertAsarContents(
    archivePath,
    manifest.product,
    webpackProof,
  );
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
  await assertNativeApplicationTree({
    applicationRoot: options.prepared.applicationRoot,
    target: options.target,
    product: options.manifest.product,
    expected: options.nativeTreeManifest,
  });
  if (options.target.platform === "darwin") {
    return ["native-tree", ...(await inspectMacApplication(options))];
  }
  if (options.target.platform === "win32") {
    return ["native-tree", ...(await inspectWindowsApplication(options))];
  }
  throw new Error(
    `Unsupported inspection platform ${options.target.platform}.`,
  );
}

export function assertNativeTarget(target) {
  if (target.platform !== process.platform || target.arch !== process.arch) {
    throw new Error(
      `Packaged smoke for ${target.id} requires ${target.platform}/${target.arch}; this host is ${process.platform}/${process.arch}.`,
    );
  }
}
