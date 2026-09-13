import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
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
      Buffer.from(command, "utf16le").toString("base64"),
    ],
    options: {
      env: { ...childEnvironment, ...environmentOverrides },
      windowsHide: true,
    },
  };
}

async function runWindowsPowerShell(command, environmentOverrides) {
  const invocation = createWindowsPowerShellInvocation(
    command,
    environmentOverrides,
  );
  return execFileAsync(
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

export function getSquirrelUninstallArtifacts({
  executablePath,
  shortcutPath,
  updateExecutable,
}) {
  const installRoot = path.dirname(updateExecutable);
  return [
    { label: "application executable", path: executablePath },
    { label: "Start Menu shortcut", path: shortcutPath },
    { label: "Squirrel Update.exe", path: updateExecutable },
    {
      label: "Squirrel package cache",
      path: path.join(installRoot, "packages"),
    },
    { label: "isolated install root", path: installRoot },
  ];
}

export function getRemainingSquirrelUninstallArtifacts(
  artifacts,
  pathExists = existsSync,
) {
  return artifacts.filter((artifact) => pathExists(artifact.path));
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
    `The Squirrel uninstall left installed state behind: ${remaining
      .map((artifact) => `${artifact.label}: ${artifact.path}`)
      .join(", ")}`,
  );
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
  const profile = path.join(temporaryRoot, "profile");
  const localAppData = path.join(profile, "AppData", "Local");
  const roamingAppData = path.join(profile, "AppData", "Roaming");
  const temp = path.join(profile, "Temp");
  await Promise.all([
    mkdir(localAppData, { recursive: true }),
    mkdir(roamingAppData, { recursive: true }),
    mkdir(temp, { recursive: true }),
  ]);
  const environment = {
    ...process.env,
    USERPROFILE: profile,
    LOCALAPPDATA: localAppData,
    APPDATA: roamingAppData,
    TEMP: temp,
    TMP: temp,
  };
  assert.equal(
    await authenticodeStatus(artifact.path),
    "NotSigned",
    "The preview Squirrel installer must be classified as unsigned.",
  );
  await execFileAsync(artifact.path, ["--silent"], {
    env: environment,
    timeout: 120_000,
  });
  const executablePath = await findNamedEntry(
    localAppData,
    `${manifest.product.executableName}.exe`,
    "file",
    6,
  );
  assert(executablePath, "Squirrel did not install the application executable.");
  const shortcut = await findNamedEntry(
    path.join(roamingAppData, "Microsoft", "Windows", "Start Menu"),
    `${manifest.product.name}.lnk`,
    "file",
    6,
  ).catch(() => undefined);
  assert(shortcut, "Squirrel did not create the HTML Writer Start Menu shortcut.");
  const expectedAppUserModelId = `com.squirrel.HTMLWriter.${manifest.product.executableName}`;
  const shortcutIdentityCommand = [
    "$ErrorActionPreference = 'Stop'",
    "$shortcut = Get-Item -LiteralPath $env:HTML_WRITER_SHORTCUT_PATH",
    "$shell = New-Object -ComObject Shell.Application",
    "$item = $shell.Namespace($shortcut.Directory.FullName).ParseName($shortcut.Name)",
    "$item.ExtendedProperty('System.AppUserModel.ID')",
  ].join("; ");
  const shortcutAppUserModelId = (
    await runWindowsPowerShell(shortcutIdentityCommand, {
      HTML_WRITER_SHORTCUT_PATH: shortcut,
    })
  ).stdout.trim();
  assert.equal(
    shortcutAppUserModelId,
    expectedAppUserModelId,
    "The installed shortcut AUMID drifted from the runtime Squirrel identity.",
  );
  const updateExecutable = await findNamedEntry(
    localAppData,
    "Update.exe",
    "file",
    5,
  );
  assert(updateExecutable, "Squirrel did not install its update/uninstall executable.");
  const uninstallArtifacts = getSquirrelUninstallArtifacts({
    executablePath,
    shortcutPath: shortcut,
    updateExecutable,
  });
  await access(uninstallArtifacts[3].path).catch(() => {
    throw new Error("Squirrel did not install its package cache.");
  });
  const verificationResults = [
    "squirrel-installed",
    "installer-signature-class",
    "start-menu-shortcut",
    "squirrel-aumid",
  ];
  return {
    executablePath,
    launchEnvironment: environment,
    verificationResults,
    cleanup: async () => {
      await execFileAsync(updateExecutable, ["--uninstall", "-s"], {
        env: environment,
        timeout: 120_000,
      });
      await waitForRemoval(uninstallArtifacts);
      verificationResults.push("squirrel-uninstalled");
    },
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
