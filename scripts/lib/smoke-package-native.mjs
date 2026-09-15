import assert from "node:assert/strict";
import { open } from "node:fs/promises";
import path from "node:path";

import { assertNativeApplicationTree } from "./native-build-proof.mjs";
import {
  runNativeCommand,
  runWindowsPowerShell,
} from "./smoke-package-launch.mjs";
import {
  assertAsarContents,
  assertFuses,
  assertPackagedResources,
} from "./smoke-package-resources.mjs";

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
