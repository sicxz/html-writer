#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseCliOptions } from "./lib/cli-options.mjs";
import { repositoryRoot } from "./lib/release-manifest.mjs";
import {
  captureSourceIntegrityManifest,
  loadAndVerifySourceIntegrityManifest,
  serializeSourceIntegrityManifest,
  verifySourceIntegrityManifest,
} from "./lib/source-integrity.mjs";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const PRESERVED_ENVIRONMENT_NAMES = new Set([
  "ALL_PROXY",
  "APPDATA",
  "AR",
  "ARCHFLAGS",
  "AS",
  "CC",
  "CFLAGS",
  "CI",
  "CL",
  "CMAKE",
  "COMSPEC",
  "CPP",
  "CPPFLAGS",
  "CXX",
  "CXXFLAGS",
  "DEVELOPER_DIR",
  "ELECTRON_GET_USE_PROXY",
  "EXTENSIONSDKDIR",
  "FRAMEWORKDIR",
  "FRAMEWORKDIR64",
  "FRAMEWORKVERSION",
  "FRAMEWORKVERSION64",
  "GYP_MSVS_OVERRIDE_PATH",
  "GYP_MSVS_VERSION",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "INCLUDE",
  "JOBS",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LD",
  "LDFLAGS",
  "LIB",
  "LIBPATH",
  "LINK",
  "LOCALAPPDATA",
  "MACOSX_DEPLOYMENT_TARGET",
  "MAKE",
  "NINJA",
  "NM",
  "NODE_EXTRA_CA_CERTS",
  "NO_PROXY",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PATH",
  "PATHEXT",
  "PLATFORM",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PYTHON",
  "RANLIB",
  "SDKROOT",
  "SHELL",
  "SOURCE_DATE_EPOCH",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "STRIP",
  "SYSTEMROOT",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "TZ",
  "UCRTVERSION",
  "UNIVERSALCRTSDKDIR",
  "USER",
  "USERNAME",
  "USERPROFILE",
  "VCINSTALLDIR",
  "VCTOOLSINSTALLDIR",
  "VCTOOLSVERSION",
  "VISUALSTUDIOVERSION",
  "VSCMD_VER",
  "VSINSTALLDIR",
  "WINDIR",
  "WINDOWSSDKBINPATH",
  "WINDOWSSDKDIR",
  "WINDOWSSDKLIBVERSION",
  "WINDOWSSDKVERSION",
]);

function isPreservedEnvironmentName(name) {
  const normalized = name.toUpperCase();
  return (
    PRESERVED_ENVIRONMENT_NAMES.has(normalized) ||
    normalized.startsWith("LC_") ||
    normalized.startsWith("VSCMD_ARG_")
  );
}

export function createReleaseDependencyEnvironment(
  inheritedEnvironment,
  platform,
  arch,
) {
  const environment = {};
  for (const [name, value] of Object.entries(inheritedEnvironment)) {
    if (value !== undefined && isPreservedEnvironmentName(name)) {
      environment[name] = value;
    }
  }
  // Electron 44 uses its package-local checksums.json unless a remote-checksum
  // override is truthy. The allowlist intentionally excludes every mirror,
  // custom artifact, cache, version, and remote-checksum configuration channel.
  environment.ELECTRON_INSTALL_PLATFORM = platform;
  environment.ELECTRON_INSTALL_ARCH = arch;
  return environment;
}

export function releaseDependencyPreparationPlan(profile, platform) {
  if (profile !== "test" && profile !== "native-build") {
    throw new Error(`Unsupported release dependency profile ${String(profile)}.`);
  }
  if (profile === "native-build" && platform !== "darwin" && platform !== "win32") {
    throw new Error(`A native release build is unsupported on ${platform}.`);
  }
  return [
    { id: "electron", kind: "electron-install" },
    ...(profile === "native-build" && platform === "darwin"
      ? [
          { id: "fs-xattr", kind: "node-gyp-rebuild" },
          { id: "macos-alias", kind: "node-gyp-rebuild" },
        ]
      : []),
  ];
}

async function assertLockedInstalledPackage(root, packageLock, packageName) {
  const lockPath = `node_modules/${packageName}`;
  const locked = packageLock.packages?.[lockPath];
  if (!locked?.version) {
    throw new Error(`The lockfile does not contain ${lockPath}.`);
  }
  const installedPath = path.join(root, lockPath, "package.json");
  const installed = JSON.parse(await readFile(installedPath, "utf8"));
  if (installed.name !== packageName || installed.version !== locked.version) {
    throw new Error(`${packageName} does not match its locked package identity.`);
  }
  return { packageRoot: path.join(root, lockPath), version: installed.version };
}

async function assertPinnedElectronChecksum(electronPackage, platform, arch) {
  const checksums = JSON.parse(
    await readFile(
      path.join(electronPackage.packageRoot, "checksums.json"),
      "utf8",
    ),
  );
  const archiveName = `electron-v${electronPackage.version}-${platform}-${arch}.zip`;
  if (!SHA256_PATTERN.test(checksums[archiveName])) {
    throw new Error(
      `Electron's checked-in checksum map does not cover ${archiveName}.`,
    );
  }
}

function runPreparedCommand(command, arguments_, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, arguments_, {
      ...options,
      shell: false,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`Release dependency preparation exited after signal ${signal}.`));
      } else if (code !== 0) {
        reject(new Error(`Release dependency preparation exited with code ${String(code)}.`));
      } else {
        resolve();
      }
    });
  });
}

async function assertRegularFileInside(root, filePath, label) {
  const [canonicalRoot, canonicalFile] = await Promise.all([
    realpath(root),
    realpath(filePath),
  ]);
  const relative = path.relative(canonicalRoot, canonicalFile);
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`${label} escapes its installed package.`);
  }
  const details = await lstat(canonicalFile);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`${label} is not a regular file.`);
  }
}

export async function prepareReleaseDependencies({
  profile,
  root = repositoryRoot,
  platform = process.platform,
  arch = process.arch,
  inheritedEnvironment = process.env,
  sourceIntegrity,
}) {
  if (!sourceIntegrity) {
    throw new Error("Release dependency preparation requires source integrity.");
  }
  const canonicalRoot = await realpath(root);
  const packageLock = JSON.parse(
    await readFile(path.join(canonicalRoot, "package-lock.json"), "utf8"),
  );
  const plan = releaseDependencyPreparationPlan(profile, platform);
  const environment = createReleaseDependencyEnvironment(
    inheritedEnvironment,
    platform,
    arch,
  );
  const verifyBoundSource = () =>
    verifySourceIntegrityManifest({
      manifest: sourceIntegrity.manifest,
      repositoryRoot: canonicalRoot,
      expectedManifestSha256: sourceIntegrity.sha256,
      expectedCommit: sourceIntegrity.commit,
    });
  await verifyBoundSource();
  const electronPackage = await assertLockedInstalledPackage(
    canonicalRoot,
    packageLock,
    "electron",
  );
  await assertPinnedElectronChecksum(electronPackage, platform, arch);
  const electronRoot = path.join(canonicalRoot, "node_modules", "electron");
  await runPreparedCommand(
    process.execPath,
    [path.join(electronRoot, "install.js")],
    { cwd: electronRoot, env: environment },
  );
  await verifyBoundSource();
  const electronExecutable = (
    await readFile(path.join(electronRoot, "path.txt"), "utf8")
  ).trim();
  await assertRegularFileInside(
    electronRoot,
    path.join(electronRoot, "dist", electronExecutable),
    "Electron executable",
  );

  if (plan.length > 1) {
    const nodeGypPackage = await assertLockedInstalledPackage(
      canonicalRoot,
      packageLock,
      "node-gyp",
    );
    const nodeGyp = path.join(
      nodeGypPackage.packageRoot,
      "bin",
      "node-gyp.js",
    );
    await assertRegularFileInside(
      nodeGypPackage.packageRoot,
      nodeGyp,
      "node-gyp executable",
    );
    for (const dependency of plan.slice(1)) {
      await assertLockedInstalledPackage(
        canonicalRoot,
        packageLock,
        dependency.id,
      );
      const dependencyRoot = path.join(
        canonicalRoot,
        "node_modules",
        dependency.id,
      );
      await runPreparedCommand(process.execPath, [nodeGyp, "rebuild"], {
        cwd: dependencyRoot,
        env: environment,
      });
      await verifyBoundSource();
      const binaryName = dependency.id === "fs-xattr" ? "xattr.node" : "volume.node";
      await assertRegularFileInside(
        dependencyRoot,
        path.join(dependencyRoot, "build", "Release", binaryName),
        `${dependency.id} native addon`,
      );
    }
  }
  return plan.map(({ id }) => id);
}

async function resolveSourceIntegrity(options, root) {
  const sourceOptionNames = [
    "source-integrity-manifest",
    "source-integrity-sha256",
    "source-commit",
  ];
  const suppliedCount = sourceOptionNames.filter((name) => options[name]).length;
  if (suppliedCount !== 0 && suppliedCount !== sourceOptionNames.length) {
    throw new Error(
      "--source-integrity-manifest, --source-integrity-sha256, and --source-commit must be supplied together.",
    );
  }
  if (suppliedCount === sourceOptionNames.length) {
    const loaded = await loadAndVerifySourceIntegrityManifest({
      manifestPath: path.resolve(options["source-integrity-manifest"]),
      repositoryRoot: root,
      expectedManifestSha256: options["source-integrity-sha256"],
      expectedCommit: options["source-commit"],
    });
    return {
      manifest: loaded.manifest,
      sha256: options["source-integrity-sha256"],
      commit: options["source-commit"],
    };
  }
  const manifest = await captureSourceIntegrityManifest({
    repositoryRoot: root,
    commit: "HEAD",
  });
  return {
    manifest,
    sha256: createHash("sha256")
      .update(serializeSourceIntegrityManifest(manifest))
      .digest("hex"),
    commit: manifest.commit,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const options = parseCliOptions(process.argv.slice(2), {
    valueOptions: [
      "--profile",
      "--source-integrity-manifest",
      "--source-integrity-sha256",
      "--source-commit",
    ],
  });
  if (!options.profile) {
    throw new Error("Release dependency preparation requires --profile.");
  }
  const sourceIntegrity = await resolveSourceIntegrity(options, repositoryRoot);
  const prepared = await prepareReleaseDependencies({
    profile: options.profile,
    sourceIntegrity,
  });
  console.log(`Prepared locked release dependencies: ${prepared.join(", ")}.`);
}
