import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { parseCliOptions } from "./cli-options.mjs";
import { validateNativeApplicationTree } from "./native-build-proof.mjs";

const execFileAsync = promisify(execFile);
const NATIVE_COMMAND_TIMEOUT_MS = 120_000;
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
const SMOKE_TEMPORARY_DIRECTORY_NAME =
  /^html-writer-(?:packaged|zip|dmg)-smoke-[A-Za-z0-9]{6}$/u;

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

export const runNativeCommand = createNativeCommandRunner();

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

export function createCompilerProofMessageReceiver(expectedTarget) {
  assert(
    expectedTarget &&
      typeof expectedTarget === "object" &&
      typeof expectedTarget.id === "string" &&
      typeof expectedTarget.platform === "string" &&
      typeof expectedTarget.arch === "string",
    "A resolved release target is required for compiler proof handoff.",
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
        expectedTarget.id,
        "Compiler proof handoff target does not match the Forge run.",
      );
      assert(
        message.compiler &&
          typeof message.compiler === "object" &&
          !Array.isArray(message.compiler),
        "Compiler proof handoff payload must be an object.",
      );
      validateNativeApplicationTree(message.nativeApplicationTree, {
        expectedTarget,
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

export async function runWindowsPowerShell(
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

export async function removeSmokeTemporaryTree(directory, remove = rm) {
  assert(
    typeof directory === "string" &&
      path.isAbsolute(directory) &&
      SMOKE_TEMPORARY_DIRECTORY_NAME.test(path.basename(directory)),
    "Cleanup requires a confined smoke temporary directory.",
  );
  await remove(directory, {
    force: true,
    maxRetries: 10,
    recursive: true,
    retryDelay: 100,
  });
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
