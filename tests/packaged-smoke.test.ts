import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createStoredZip } from "./zip-fixture";

// Packaged-smoke helpers are plain Node ESM so CI runs the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageModule from "../scripts/lib/smoke-package.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageLaunchModule from "../scripts/lib/smoke-package-launch.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokeResultModule from "../scripts/lib/smoke-result.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseManifestModule from "../scripts/lib/release-manifest.mjs";

const {
  assertWindowsPortableInventory,
  assertPackagedProductionLicenses,
  assertPackagedPreviewVisibility,
  assertPackagedWebpackArchiveAssets,
  assertCanonicalArchiveApplicationPayload,
  assertMacDmgRootInventory,
  assertMacZipRootInventory,
  createMacDmgMountLifecycle,
  createNativeCommandRunner,
  createCompilerProofMessageReceiver,
  createPackagedAppLaunchInvocation,
  createPackagedAppLaunchEnvironment,
  createWindowsPowerShellInvocation,
  getPackagedSmokeWindowSizes,
  lipoOutputMatchesTargetArchitecture,
  parseSmokeArguments,
  prepareReleaseArtifact,
  readPortableExecutableArchitecture,
  readPortableExecutableArchitectureFromFile,
  runCleanupSteps,
  runWithCleanupPreservingFailure,
  selectCanonicalMacApplication,
  snapshotReleaseArtifact,
  terminateWindowsProcessTree,
} = smokePackageModule;
const { removeSmokeTemporaryTree } = smokePackageLaunchModule;
const { REQUIRED_SMOKE_BEHAVIORS, createSmokeResult, validateSmokeResult } =
  smokeResultModule;
const { loadReleaseManifestSync } = releaseManifestModule;

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("packaged smoke command contract", () => {
  it("rejects a symbolic-link packaged production-license root", async () => {
    const resources = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-packaged-license-link-"),
    );
    temporaryDirectories.push(resources);
    await mkdir(path.join(resources, "third_party"), { recursive: true });
    await symlink(
      path.resolve("third_party", "licenses"),
      path.join(resources, "third_party", "licenses"),
      "dir",
    );

    await expect(assertPackagedProductionLicenses(resources)).rejects.toThrow(
      /must resolve through real directories/i,
    );
  });

  it("requires an explicit target, artifact directory, and result path", () => {
    expect(
      parseSmokeArguments(
        [
          "--target-id",
          "darwin-arm64",
          "--artifact-dir",
          "out/release/darwin-arm64",
          "--result",
          "out/smoke/darwin-arm64/smoke-result.json",
          "--compiler-proof-file",
          "out/compiler-proof/darwin-arm64.json",
          "--compiler-proof-sha256",
          "a".repeat(64),
          "--native-tree-file",
          "out/compiler-proof/darwin-arm64.native-application-tree.json",
          "--native-tree-sha256",
          "b".repeat(64),
          "--webpack-bundle-dir",
          ".webpack/arm64",
        ],
        "/repo",
      ),
    ).toEqual({
      targetId: "darwin-arm64",
      artifactDirectory: "/repo/out/release/darwin-arm64",
      resultPath: "/repo/out/smoke/darwin-arm64/smoke-result.json",
      screenshotPath: undefined,
      compilerProofPath: "/repo/out/compiler-proof/darwin-arm64.json",
      compilerProofSha256: "a".repeat(64),
      nativeTreePath:
        "/repo/out/compiler-proof/darwin-arm64.native-application-tree.json",
      nativeTreeSha256: "b".repeat(64),
      webpackBundleDirectory: "/repo/.webpack/arm64",
    });
    expect(() => parseSmokeArguments([], "/repo")).toThrow(/target-id/i);
    expect(() =>
      parseSmokeArguments(
        [
          "--target-id",
          "darwin-arm64",
          "--artifact-dir",
          "artifacts",
          "--result",
          "result.json",
          "--mystery",
        ],
        "/repo",
      ),
    ).toThrow(/unknown/i);
  });

  it("reads Windows x64 architecture from the PE header without platform tools", () => {
    const executable = Buffer.alloc(256);
    executable.write("MZ", 0, "ascii");
    executable.writeUInt32LE(128, 0x3c);
    executable.write("PE\0\0", 128, "binary");
    executable.writeUInt16LE(0x8664, 132);

    expect(readPortableExecutableArchitecture(executable)).toBe("x64");
    executable.writeUInt16LE(0x014c, 132);
    expect(readPortableExecutableArchitecture(executable)).toBe("ia32");
    executable.write("NO", 0, "ascii");
    expect(() => readPortableExecutableArchitecture(executable)).toThrow(
      /DOS header/i,
    );
  });

  it("reads Windows x64 architecture from an executable file header", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-pe-header-"),
    );
    temporaryDirectories.push(directory);
    const executablePath = path.join(directory, "HTML Writer.exe");
    const executable = Buffer.alloc(134);
    executable.write("MZ", 0, "ascii");
    executable.writeUInt32LE(128, 0x3c);
    executable.write("PE\0\0", 128, "binary");
    executable.writeUInt16LE(0x8664, 132);
    await writeFile(executablePath, executable);

    await expect(
      readPortableExecutableArchitectureFromFile(executablePath),
    ).resolves.toBe("x64");
  });

  it("preserves PE validation errors when reading executable files", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-invalid-pe-header-"),
    );
    temporaryDirectories.push(directory);
    const truncatedPath = path.join(directory, "truncated.exe");
    const invalidPath = path.join(directory, "invalid.exe");
    await writeFile(truncatedPath, "MZ");
    const invalid = Buffer.alloc(64);
    invalid.write("MZ", 0, "ascii");
    invalid.writeUInt32LE(64, 0x3c);
    await writeFile(invalidPath, invalid);

    await expect(
      readPortableExecutableArchitectureFromFile(truncatedPath),
    ).rejects.toThrow(/DOS header/i);
    await expect(
      readPortableExecutableArchitectureFromFile(invalidPath),
    ).rejects.toThrow(/PE header/i);
  });

  it("reads a sparse large executable without loading it into memory", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-sparse-pe-header-"),
    );
    temporaryDirectories.push(directory);
    const executablePath = path.join(directory, "large.exe");
    const executable = await open(executablePath, "w");
    try {
      const dosHeader = Buffer.alloc(64);
      dosHeader.write("MZ", 0, "ascii");
      dosHeader.writeUInt32LE(64, 0x3c);
      await executable.write(dosHeader, 0, dosHeader.length, 0);
      const peHeader = Buffer.alloc(6);
      peHeader.write("PE\0\0", 0, "binary");
      peHeader.writeUInt16LE(0x8664, 4);
      await executable.write(peHeader, 0, peHeader.length, 64);
      await executable.truncate(1024 * 1024 * 1024);
    } finally {
      await executable.close();
    }

    await expect(
      readPortableExecutableArchitectureFromFile(executablePath),
    ).resolves.toBe("x64");
  });

  it("matches lipo architecture names to strict release targets", () => {
    expect(lipoOutputMatchesTargetArchitecture("x86_64", "x64")).toBe(true);
    expect(lipoOutputMatchesTargetArchitecture("arm64", "arm64")).toBe(true);
    expect(lipoOutputMatchesTargetArchitecture("x86_64 arm64", "x64")).toBe(
      false,
    );
    expect(lipoOutputMatchesTargetArchitecture("x86_64 arm64", "arm64")).toBe(
      false,
    );
    expect(lipoOutputMatchesTargetArchitecture("arm64", "x64")).toBe(false);
    expect(lipoOutputMatchesTargetArchitecture("", "x64")).toBe(false);
  });

  it("passes Windows paths outside an encoded PowerShell command", () => {
    const executablePath =
      "C:\\Release Files\\HTML Writer $(should-not-run).exe";
    const script =
      "(Get-AuthenticodeSignature -LiteralPath $env:HTML_WRITER_EXECUTABLE_PATH).Status.ToString()";
    const invocation = createWindowsPowerShellInvocation(
      script,
      { HTML_WRITER_EXECUTABLE_PATH: executablePath },
      {
        SystemRoot: "C:\\Windows",
        PATH: "C:\\checkout;C:\\attacker-bin",
        PSModulePath: "C:\\Program Files\\PowerShell\\Modules",
        pSmOdUlEpAtH: "C:\\Poisoned\\Modules",
        HTML_WRITER_EXECUTABLE_PATH: "inherited-value-must-lose",
        HTML_WRITER_SENTINEL: "preserved",
      },
    );

    expect(invocation.executable).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(invocation.arguments).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      expect.any(String),
    ]);
    expect(invocation.arguments.join(" ")).not.toContain(executablePath);
    const decodedCommand = Buffer.from(
      invocation.arguments.at(-1),
      "base64",
    ).toString("utf16le");
    expect(decodedCommand).toContain("UTF8Encoding");
    expect(decodedCommand.endsWith(script)).toBe(true);
    expect(invocation.options.env.HTML_WRITER_EXECUTABLE_PATH).toBe(
      executablePath,
    );
    expect(invocation.options.cwd).toBe("C:\\Windows\\System32");
    expect(invocation.options.env).toEqual({
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
      HTML_WRITER_EXECUTABLE_PATH: executablePath,
    });
    expect(
      Object.keys(invocation.options.env).filter(
        (name) => name.toLowerCase() === "psmodulepath",
      ),
    ).toEqual([]);
    expect(invocation.options.windowsHide).toBe(true);
  });

  it("ignores fake Windows system tools in the checkout and inherited PATH", async () => {
    const fakeTools = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-fake-windows-tools-"),
    );
    temporaryDirectories.push(fakeTools);
    await Promise.all([
      writeFile(path.join(fakeTools, "powershell.exe"), "fake PowerShell"),
      writeFile(path.join(fakeTools, "taskkill.exe"), "fake taskkill"),
    ]);

    const invocation = createWindowsPowerShellInvocation(
      "Write-Output 'trusted'",
      {},
      {
        SystemRoot: "C:\\Windows",
        PATH: `${fakeTools};C:\\Windows\\System32`,
      },
    );
    expect(invocation.executable).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(invocation.options.cwd).toBe("C:\\Windows\\System32");
    expect(invocation.options.env.PATH).toBe("C:\\Windows\\System32");

    expect(() =>
      createWindowsPowerShellInvocation("Write-Output 'unsafe'", {}, {
        SystemRoot: "C:\\checkout\\Windows",
        PATH: fakeTools,
      }),
    ).toThrow(/system root is not canonical/i);
  });

  it("bounds native commands while preserving platform options", async () => {
    const executeFile = vi.fn().mockResolvedValue({ stderr: "", stdout: "ok" });
    const runNativeCommand = createNativeCommandRunner(executeFile);
    const invocation = createWindowsPowerShellInvocation(
      "Write-Output 'ok'",
      { HTML_WRITER_SENTINEL: "present" },
      { SystemRoot: "C:\\Windows", PATH: "C:\\attacker-bin" },
    );

    await runNativeCommand(
      "Authenticode inspection",
      invocation.executable,
      invocation.arguments,
      invocation.options,
    );
    await runNativeCommand("macOS architecture inspection", "/usr/bin/lipo", [
      "-archs",
      "/tmp/HTML Writer",
    ]);

    expect(executeFile).toHaveBeenNthCalledWith(
      1,
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      invocation.arguments,
      expect.objectContaining({
        env: expect.objectContaining({ HTML_WRITER_SENTINEL: "present" }),
        cwd: "C:\\Windows\\System32",
        timeout: 120_000,
        windowsHide: true,
      }),
    );
    expect(executeFile).toHaveBeenNthCalledWith(
      2,
      "/usr/bin/lipo",
      ["-archs", "/tmp/HTML Writer"],
      { timeout: 120_000 },
    );
  });

  it("preserves native timeout context and cleanup failures", async () => {
    const timeoutError = Object.assign(new Error("process timed out"), {
      code: "ETIMEDOUT",
    });
    const cleanupError = new Error("cleanup failed");
    const cleanup = vi.fn(async () => {
      throw cleanupError;
    });
    const runNativeCommand = createNativeCommandRunner(
      vi.fn().mockRejectedValue(timeoutError),
    );

    await expect(
      runWithCleanupPreservingFailure(
        () =>
          runNativeCommand("macOS signature inspection", "/usr/bin/codesign", [
            "--verify",
            "/tmp/HTML Writer.app",
          ]),
        cleanup,
      ),
    ).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          cause: timeoutError,
          message: expect.stringMatching(/macOS signature inspection/i),
        }),
        cleanupError,
      ],
    });
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("accepts only portable ZIP artifacts for Windows smoke", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-windows-adapter-"),
    );
    temporaryDirectories.push(temporaryDirectory);

    await expect(
      prepareReleaseArtifact({
        artifact: {
          kind: "dmg",
          path: path.join(temporaryDirectory, "HTML Writer.dmg"),
        },
        target: { id: "win32-x64", platform: "win32", arch: "x64" },
        manifest: {
          product: { name: "HTML Writer", executableName: "HTML Writer" },
        },
        temporaryRoot: temporaryDirectory,
      }),
    ).rejects.toThrow(/no native package adapter for win32-x64\/dmg/i);
  });

  it("forwards the macOS target before validating a ZIP payload", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-macos-zip-target-"),
    );
    temporaryDirectories.push(temporaryDirectory);
    const archivePath = path.join(temporaryDirectory, "candidate.zip");
    const entryName = "Other.app/";
    await writeFile(archivePath, createStoredZip([{ centralName: entryName }]));

    await expect(
      prepareReleaseArtifact({
        artifact: { kind: "zip", path: archivePath },
        target: { id: "darwin-arm64", platform: "darwin", arch: "arm64" },
        manifest: {
          product: { name: "HTML Writer", executableName: "HTML Writer" },
        },
        temporaryRoot: temporaryDirectory,
      }),
    ).rejects.toThrow(/Expected exactly one canonical macOS application payload/i);
  });
});

describe("Windows portable inventory", () => {
  it("allows the application and normal Electron runtime files recursively", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-portable-inventory-"),
    );
    temporaryDirectories.push(root);
    await Promise.all([
      mkdir(path.join(root, "resources"), { recursive: true }),
      mkdir(path.join(root, "swiftshader"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(root, "HTML Writer.exe"), "application"),
      writeFile(path.join(root, "resources", "app.asar"), "archive"),
      writeFile(path.join(root, "chrome_100_percent.pak"), "runtime"),
      writeFile(path.join(root, "swiftshader", "libEGL.dll"), "runtime"),
    ]);

    await expect(assertWindowsPortableInventory(root)).resolves.toBeUndefined();
    await expect(
      assertWindowsPortableInventory(root, {
        expectedExecutableName: "HTML Writer",
      }),
    ).resolves.toBe(path.join(root, "HTML Writer.exe"));
  });

  it("rejects zero, multiple, and noncanonical application executables", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-portable-identity-"),
    );
    temporaryDirectories.push(root);
    await mkdir(path.join(root, "nested"), { recursive: true });

    await expect(
      assertWindowsPortableInventory(root, {
        expectedExecutableName: "HTML Writer",
      }),
    ).rejects.toThrow(/exactly one.*application executable.*found 0/i);

    await writeFile(path.join(root, "nested", "HTML Writer.exe"), "nested");
    await expect(
      assertWindowsPortableInventory(root, {
        expectedExecutableName: "HTML Writer",
      }),
    ).rejects.toThrow(/canonical archive root/i);

    await writeFile(path.join(root, "HTML Writer.exe"), "canonical");
    await expect(
      assertWindowsPortableInventory(root, {
        expectedExecutableName: "HTML Writer",
      }),
    ).rejects.toThrow(/exactly one.*application executable.*found 2/i);
  });

  it.each([
    "sEtUp.ExE",
    "SQUIRREL.EXE",
    "update.EXE",
    "StubExecutable.ExE",
    "HTML-Writer_ExecutionStub.EXE",
    "reLeAsEs",
    "HTML-Writer-0.2.0.nUpKg",
  ])(
    "rejects installer payload %s anywhere in the extracted tree",
    async (name) => {
      const root = await mkdtemp(
        path.join(os.tmpdir(), "html-writer-portable-installer-payload-"),
      );
      temporaryDirectories.push(root);
      const nested = path.join(root, "nested", "payload");
      await mkdir(nested, { recursive: true });
      await writeFile(path.join(nested, name), "installer payload");

      await expect(assertWindowsPortableInventory(root)).rejects.toThrow(
        /installer-only payload/i,
      );
    },
  );

  it.each([
    [
      "symbolic link",
      {
        isDirectory: () => false,
        isFile: () => false,
        isSymbolicLink: () => true,
      },
    ],
    [
      "special file",
      {
        isDirectory: () => false,
        isFile: () => false,
        isSymbolicLink: () => false,
      },
    ],
  ])("rejects a %s without following it", async (_kind, entryState) => {
    const inspectPath = vi.fn().mockResolvedValue(entryState);
    const readDirectory = vi.fn().mockResolvedValue(["unsafe-entry"]);

    await expect(
      assertWindowsPortableInventory("/portable", {
        inspectPath,
        readDirectory,
      }),
    ).rejects.toThrow(/regular file or directory/i);
    expect(readDirectory).toHaveBeenCalledOnce();
    expect(inspectPath).toHaveBeenCalledOnce();
  });
});

describe("portable archive application identity", () => {
  const manifest = {
    product: { name: "HTML Writer", executableName: "HTML Writer" },
  };

  it("accepts only the canonical macOS root bundle", () => {
    expect(
      assertCanonicalArchiveApplicationPayload(
        [
          "HTML Writer.app/Contents/MacOS/HTML Writer",
          "HTML Writer.app/Contents/Frameworks/HTML Writer Helper.app/Contents/MacOS/HTML Writer Helper",
        ],
        { id: "darwin-arm64", platform: "darwin", arch: "arm64" },
        manifest,
      ),
    ).toBe("HTML Writer.app");

    for (const entries of [
      ["README.txt"],
      ["nested/HTML Writer.app/Contents/MacOS/HTML Writer"],
      [
        "HTML Writer.app/Contents/MacOS/HTML Writer",
        "Other.app/Contents/MacOS/Other",
      ],
    ]) {
      expect(() =>
        assertCanonicalArchiveApplicationPayload(
          entries,
          { id: "darwin-arm64", platform: "darwin", arch: "arm64" },
          manifest,
        ),
      ).toThrow(/macOS application payload/i);
    }
  });

  it("accepts only one canonical Windows root executable entry", () => {
    const target = { id: "win32-x64", platform: "win32", arch: "x64" };
    expect(
      assertCanonicalArchiveApplicationPayload(
        ["HTML Writer.exe", "resources/app.asar"],
        target,
        manifest,
      ),
    ).toBe("HTML Writer.exe");

    for (const entries of [
      ["resources/app.asar"],
      ["nested/HTML Writer.exe", "resources/app.asar"],
      ["html writer.exe", "resources/app.asar"],
      ["HTML Writer.exe", "nested/HTML Writer.exe", "resources/app.asar"],
    ]) {
      expect(() =>
        assertCanonicalArchiveApplicationPayload(entries, target, manifest),
      ).toThrow(/Windows application payload/i);
    }
  });
});

describe("mounted macOS application identity", () => {
  it("allows only the canonical app, Applications link, and exact DMG metadata", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-mounted-dmg-root-"),
    );
    temporaryDirectories.push(root);
    await Promise.all([
      mkdir(path.join(root, "HTML Writer.app")),
      mkdir(path.join(root, ".background")),
      writeFile(path.join(root, ".DS_Store"), "finder metadata"),
      writeFile(path.join(root, ".VolumeIcon.icns"), "volume icon"),
      symlink("/Applications", path.join(root, "Applications")),
    ]);
    await writeFile(
      path.join(root, ".background", "dmg-background.tiff"),
      "background",
    );

    await expect(
      assertMacDmgRootInventory(root, "HTML Writer"),
    ).resolves.toBeUndefined();
    await writeFile(path.join(root, "extensionless-payload"), "malicious code");
    await expect(
      assertMacDmgRootInventory(root, "HTML Writer"),
    ).rejects.toThrow(/explicit.*allowlist/i);
  });

  it("allows only the canonical app at a macOS ZIP extraction root", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-extracted-mac-root-"),
    );
    temporaryDirectories.push(root);
    await mkdir(path.join(root, "HTML Writer.app"));
    await expect(
      assertMacZipRootInventory(root, "HTML Writer"),
    ).resolves.toBeUndefined();
    await writeFile(path.join(root, "extra-executable"), "malicious code");
    await expect(
      assertMacZipRootInventory(root, "HTML Writer"),
    ).rejects.toThrow(/only the canonical application bundle/i);
  });

  it("accepts one canonical root app and ignores its helper apps", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-mounted-app-identity-"),
    );
    temporaryDirectories.push(root);
    const appPath = path.join(root, "HTML Writer.app");
    await mkdir(
      path.join(
        appPath,
        "Contents",
        "Frameworks",
        "HTML Writer Helper.app",
      ),
      { recursive: true },
    );

    await expect(
      selectCanonicalMacApplication(root, "HTML Writer"),
    ).resolves.toBe(appPath);
  });

  it("rejects nested, duplicate, and symbolic-link app payloads", async () => {
    const nestedRoot = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-mounted-app-nested-"),
    );
    temporaryDirectories.push(nestedRoot);
    await mkdir(path.join(nestedRoot, "nested", "HTML Writer.app"), {
      recursive: true,
    });
    await expect(
      selectCanonicalMacApplication(nestedRoot, "HTML Writer"),
    ).rejects.toThrow(/canonical macOS application payload/i);

    const duplicateRoot = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-mounted-app-duplicate-"),
    );
    temporaryDirectories.push(duplicateRoot);
    await Promise.all([
      mkdir(path.join(duplicateRoot, "HTML Writer.app")),
      mkdir(path.join(duplicateRoot, "Other.app")),
    ]);
    await expect(
      selectCanonicalMacApplication(duplicateRoot, "HTML Writer"),
    ).rejects.toThrow(/canonical macOS application payload/i);

    const linkRoot = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-mounted-app-link-"),
    );
    temporaryDirectories.push(linkRoot);
    await mkdir(path.join(linkRoot, "actual.app"));
    await symlink(
      path.join(linkRoot, "actual.app"),
      path.join(linkRoot, "HTML Writer.app"),
      "dir",
    );
    await expect(
      selectCanonicalMacApplication(linkRoot, "HTML Writer"),
    ).rejects.toThrow(/symbolic-link application payload/i);
  });
});

describe("release artifact snapshots", () => {
  it("binds the digest and bytes to one opened source across an A-to-B-to-A swap", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-artifact-snapshot-"),
    );
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "candidate.zip");
    const alternatePath = path.join(root, "alternate.zip");
    const heldPath = path.join(root, "held.zip");
    const snapshotRoot = path.join(root, "private");
    const original = Buffer.from("artifact-A");
    const alternate = Buffer.from("artifact-B");
    await Promise.all([
      writeFile(sourcePath, original),
      writeFile(alternatePath, alternate),
      mkdir(snapshotRoot, { mode: 0o700 }),
    ]);
    let sourceOpens = 0;

    const snapshot = await snapshotReleaseArtifact(
      { kind: "zip", fileName: "candidate.zip", path: sourcePath },
      snapshotRoot,
      {
        openFile: async (...arguments_: Parameters<typeof open>) => {
          const handle = await open(...arguments_);
          if (arguments_[0] === sourcePath) {
            sourceOpens += 1;
            await rename(sourcePath, heldPath);
            await rename(alternatePath, sourcePath);
            await rename(sourcePath, alternatePath);
            await rename(heldPath, sourcePath);
          }
          return handle;
        },
      },
    );

    expect(sourceOpens).toBe(1);
    expect(snapshot.artifact.path).not.toBe(sourcePath);
    await expect(readFile(snapshot.artifact.path)).resolves.toEqual(original);
    expect(snapshot).toMatchObject({
      sha256: createHash("sha256").update(original).digest("hex"),
      sizeBytes: original.length,
    });
  });

  it("fails closed on a snapshot destination collision", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-artifact-collision-"),
    );
    temporaryDirectories.push(root);
    const sourcePath = path.join(root, "candidate.zip");
    const snapshotRoot = path.join(root, "private");
    await writeFile(sourcePath, "first bytes");
    await mkdir(snapshotRoot, { mode: 0o700 });
    const artifact = {
      kind: "zip",
      fileName: "candidate.zip",
      path: sourcePath,
    };

    const first = await snapshotReleaseArtifact(artifact, snapshotRoot);
    await writeFile(sourcePath, "second bytes");
    await expect(
      snapshotReleaseArtifact(artifact, snapshotRoot),
    ).rejects.toMatchObject({ code: "EEXIST" });
    await expect(readFile(first.artifact.path, "utf8")).resolves.toBe(
      "first bytes",
    );
  });
});

describe("smoke result contract", () => {
  it("emits the release receipt fields for both exact native packages", () => {
    const manifest = loadReleaseManifestSync();
    const target = manifest.targets.find(
      (candidate: { id: string }) => candidate.id === "darwin-arm64",
    );
    expect(target).toBeDefined();
    const result = createSmokeResult({
      targetId: "darwin-arm64",
      packages: [
        {
          fileName: target.artifacts[0].fileName,
          kind: "dmg",
          sha256: "a".repeat(64),
          sizeBytes: 100,
          smokeStatus: "passed",
          visibilityEvidence: {
            displayVisibility: "screen-locked",
            nativeWindowVisible: true,
          },
          verificationResults: ["canonical-name", "behavior-suite"],
        },
        {
          fileName: target.artifacts[1].fileName,
          kind: "zip",
          sha256: "b".repeat(64),
          sizeBytes: 200,
          smokeStatus: "passed",
          visibilityEvidence: {
            displayVisibility: "visible",
            nativeWindowVisible: true,
          },
          verificationResults: ["canonical-name", "behavior-suite"],
        },
      ],
    }, manifest);

    expect(result.schemaVersion).toBe(1);
    expect(result.status).toBe("passed");
    expect(result.completedBehaviors).toEqual(
      expect.arrayContaining(REQUIRED_SMOKE_BEHAVIORS),
    );
    expect(result.completedBehaviors).toContain("restart-persistence");
    expect(result.packages[0]?.visibilityEvidence).toEqual({
      displayVisibility: "screen-locked",
      nativeWindowVisible: true,
    });
    expect(result.signingClass).toBe("ad-hoc");
    expect(validateSmokeResult(result, manifest)).toEqual(result);
  });

  it("rejects incomplete behavior evidence and duplicate package kinds", () => {
    const manifest = loadReleaseManifestSync();
    const target = manifest.targets.find(
      (candidate: { id: string }) => candidate.id === "darwin-arm64",
    );
    expect(target).toBeDefined();
    const base = createSmokeResult({
      targetId: "darwin-arm64",
      packages: [
        {
          fileName: target.artifacts[0].fileName,
          kind: "dmg",
          sha256: "c".repeat(64),
          sizeBytes: 300,
          smokeStatus: "passed",
          visibilityEvidence: {
            displayVisibility: "visible",
            nativeWindowVisible: true,
          },
          verificationResults: ["behavior-suite"],
        },
        {
          fileName: target.artifacts[1].fileName,
          kind: "zip",
          sha256: "d".repeat(64),
          sizeBytes: 400,
          smokeStatus: "passed",
          visibilityEvidence: {
            displayVisibility: "visible",
            nativeWindowVisible: true,
          },
          verificationResults: ["behavior-suite"],
        },
      ],
    }, manifest);
    expect(() =>
      validateSmokeResult({
        ...base,
        completedBehaviors: ["package-inspection"],
      }, manifest),
    ).toThrow(/completed behavior/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [base.packages[0], base.packages[0]],
      }, manifest),
    ).toThrow(/duplicate package kind/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [
          { ...base.packages[0], fileName: "wrong-name.dmg" },
          base.packages[1],
        ],
      }, manifest),
    ).toThrow(/canonical file name/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [
          { ...base.packages[0], sha256: "not-a-digest" },
          base.packages[1],
        ],
      }, manifest),
    ).toThrow(/SHA-256/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [base.packages[0], { ...base.packages[1], sizeBytes: 0 }],
      }, manifest),
    ).toThrow(/byte size/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [
          {
            ...base.packages[0],
            visibilityEvidence: {
              displayVisibility: "screen-locked",
              nativeWindowVisible: false,
            },
          },
          base.packages[1],
        ],
      }, manifest),
    ).toThrow(/hidden native windows/i);
  });

  it("writes no test files outside its temporary root", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-smoke-contract-"),
    );
    temporaryDirectories.push(directory);
    await writeFile(path.join(directory, "marker"), "ok");
    expect(directory.startsWith(os.tmpdir())).toBe(true);
  });
});

describe("packaged preview visibility gate", () => {
  it("requires both app surfaces to be visible on unlocked hosts", () => {
    expect(
      assertPackagedPreviewVisibility({
        platform: "win32",
        screenLocked: false,
        shellVisibility: "visible",
        documentVisibility: "visible",
        nativeWindowState: {
          shellVisible: true,
          shellMinimized: false,
          documentViewVisible: true,
        },
      }),
    ).toEqual({
      displayVisibility: "visible",
      nativeWindowVisible: true,
    });

    for (const evidence of [
      {
        platform: "win32",
        screenLocked: false,
        shellVisibility: "hidden",
        documentVisibility: "hidden",
        nativeWindowState: {
          shellVisible: false,
          shellMinimized: false,
          documentViewVisible: false,
        },
      },
      {
        platform: "darwin",
        screenLocked: false,
        shellVisibility: "hidden",
        documentVisibility: "hidden",
        nativeWindowState: {
          shellVisible: false,
          shellMinimized: false,
          documentViewVisible: false,
        },
      },
      {
        platform: "darwin",
        screenLocked: false,
        shellVisibility: "visible",
        documentVisibility: "hidden",
        nativeWindowState: {
          shellVisible: true,
          shellMinimized: false,
          documentViewVisible: true,
        },
      },
    ]) {
      expect(() => assertPackagedPreviewVisibility(evidence)).toThrow(
        /hidden|minimized|display-visible/i,
      );
    }
  });

  it("requires positive native window evidence on a positively locked Mac", () => {
    expect(
      assertPackagedPreviewVisibility({
        platform: "darwin",
        screenLocked: true,
        shellVisibility: "hidden",
        documentVisibility: "hidden",
        nativeWindowState: {
          shellVisible: true,
          shellMinimized: false,
          documentViewVisible: true,
        },
      }),
    ).toEqual({
      displayVisibility: "screen-locked",
      nativeWindowVisible: true,
    });

    expect(() =>
      assertPackagedPreviewVisibility({
        platform: "darwin",
        screenLocked: true,
        shellVisibility: "hidden",
        documentVisibility: "hidden",
        nativeWindowState: {
          shellVisible: false,
          shellMinimized: false,
          documentViewVisible: true,
        },
      }),
    ).toThrow(/native application surfaces were hidden/i);
  });

  it("records a locked Mac truthfully even when Chromium still reports visible", () => {
    expect(
      assertPackagedPreviewVisibility({
        platform: "darwin",
        screenLocked: true,
        shellVisibility: "visible",
        documentVisibility: "visible",
        nativeWindowState: {
          shellVisible: true,
          shellMinimized: false,
          documentViewVisible: true,
        },
      }),
    ).toEqual({
      displayVisibility: "screen-locked",
      nativeWindowVisible: true,
    });
  });
});

describe("packaged application launch environment", () => {
  it("builds exact isolated options for both initial and restart launch boundaries", () => {
    const inheritedEnvironment = {
      HOME: "/Users/runner",
      USER: "runner",
      LANG: "en_US.UTF-8",
      PATH: "/tmp/attacker-bin",
      GITHUB_TOKEN: "github-secret",
      ACTIONS_RUNTIME_TOKEN: "runtime-secret",
      NODE_OPTIONS: "--experimental-loader=/tmp/inject.mjs",
      NODE_PATH: "/tmp/modules",
      ELECTRON_RUN_AS_NODE: "1",
      DYLD_INSERT_LIBRARIES: "/tmp/inject.dylib",
    };
    const launches = [9222, 9333].map((debuggingPort) =>
      createPackagedAppLaunchInvocation({
        inheritedEnvironment,
        platform: "darwin",
        temporaryRoot: "/private/tmp/html-writer-smoke",
        smokeRoot: "/private/tmp/html-writer-smoke",
        userDataPath: "/private/tmp/html-writer-smoke/user-data",
        debuggingPort,
        dialogCapability: "a".repeat(64),
      }),
    );

    for (const [index, launch] of launches.entries()) {
      expect(launch).toEqual({
        arguments: [
          "--user-data-dir=/private/tmp/html-writer-smoke/user-data",
          `--remote-debugging-port=${index === 0 ? 9222 : 9333}`,
          "--remote-debugging-address=127.0.0.1",
          `--remote-allow-origins=http://127.0.0.1:${index === 0 ? 9222 : 9333}`,
          "--enable-logging=stderr",
        ],
        options: {
          cwd: "/private/tmp/html-writer-smoke",
          env: {
            HOME: "/Users/runner",
            USER: "runner",
            LANG: "en_US.UTF-8",
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            ELECTRON_ENABLE_LOGGING: "1",
            HTML_WRITER_SMOKE_ROOT: "/private/tmp/html-writer-smoke",
            HTML_WRITER_SMOKE_DIALOG_CAPABILITY: "a".repeat(64),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      });
    }
  });

  it("routes both packaged smoke spawns through the audited launch builder", async () => {
    const smokeSource = await readFile(
      path.join(process.cwd(), "scripts", "smoke-packaged.mjs"),
      "utf8",
    );

    expect(
      smokeSource.match(/createPackagedAppLaunchInvocation\(\{/g),
    ).toHaveLength(2);
    expect(
      smokeSource.match(
        /child = spawn\(\s*executablePath,\s*\w+Launch\.arguments,\s*\w+Launch\.options,\s*\)/g,
      ),
    ).toHaveLength(2);
    expect(smokeSource).not.toContain("cwd: repositoryRoot");
  });

  it("waits for Markdown export UI settlement before clicking Import", async () => {
    const smokeSource = await readFile(
      path.join(process.cwd(), "scripts", "smoke-packaged.mjs"),
      "utf8",
    );
    const settlementIndex = smokeSource.indexOf(
      '"the Markdown export workflow to settle"',
    );
    const importClickIndex = smokeSource.indexOf(
      "importButton.click()",
    );

    expect(settlementIndex).toBeGreaterThan(-1);
    expect(importClickIndex).toBeGreaterThan(settlementIndex);
    const settlementContract = smokeSource.slice(
      settlementIndex,
      importClickIndex,
    );
    expect(settlementContract).toContain('getAttribute("aria-busy")');
    expect(settlementContract).toContain("statusTone === \"error\"");
    expect(settlementContract).toContain("!importButton.disabled");
    expect(smokeSource).toContain("Markdown import failed before preview");
    expect(smokeSource).toContain("Markdown import reached a blocked preview");
    expect(smokeSource).toContain("Markdown import preview is not ready");
    expect(smokeSource).toContain("selectedTemplate");
    expect(smokeSource).toContain("findings");
    expect(smokeSource).toContain("#conversion-source");
    expect(smokeSource).toContain("#conversion-destination");
  });

  it("allows only required macOS process context with a fixed executable path", () => {
    const sanitized = createPackagedAppLaunchEnvironment(
      {
        HOME: "/Users/runner",
        USER: "runner",
        LOGNAME: "runner",
        LANG: "en_US.UTF-8",
        LC_CTYPE: "UTF-8",
        TMPDIR: "/private/tmp/runner/",
        __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
        SECURITYSESSIONID: "186a6",
        PATH: "/tmp/attacker-bin:/usr/bin:/bin",
        GITHUB_OUTPUT: "/tmp/output",
        github_env: "/tmp/env",
        GITHUB_TOKEN: "github-secret",
        ACTIONS_RUNTIME_TOKEN: "runtime-secret",
        actions_id_token_request_url: "https://token.invalid",
        GH_TOKEN: "cli-secret",
        NODE_AUTH_TOKEN: "registry-secret",
        NPM_TOKEN: "registry-secret",
        NODE_OPTIONS: "--require=/tmp/inject.cjs",
        NODE_PATH: "/tmp/modules",
        ELECTRON_RUN_AS_NODE: "1",
        DYLD_INSERT_LIBRARIES: "/tmp/inject.dylib",
        LD_PRELOAD: "/tmp/inject.so",
        CUSTOM_DATABASE_PASSWORD: "database-secret",
        HTML_WRITER_COMPILER_PROOF_BASE64URL: "forged-proof",
        HTML_WRITER_SMOKE_DIALOG_CAPABILITY: "stale-capability",
      },
      "darwin",
    );

    expect(sanitized).toEqual({
      HOME: "/Users/runner",
      USER: "runner",
      LOGNAME: "runner",
      LANG: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      TMPDIR: "/private/tmp/runner/",
      __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
      SECURITYSESSIONID: "186a6",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    });
  });

  it("allows only required Linux display/session context with a fixed executable path", () => {
    const sanitized = createPackagedAppLaunchEnvironment(
      {
        HOME: "/home/runner",
        USER: "runner",
        LANG: "C.UTF-8",
        TMPDIR: "/tmp/runner",
        DISPLAY: ":99",
        WAYLAND_DISPLAY: "wayland-0",
        XAUTHORITY: "/tmp/.Xauthority",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        XDG_RUNTIME_DIR: "/run/user/1000",
        XDG_SESSION_TYPE: "wayland",
        PATH: "/tmp/attacker-bin:/usr/bin",
        GITHUB_TOKEN: "github-secret",
        ACTIONS_RUNTIME_TOKEN: "runtime-secret",
        NODE_OPTIONS: "--experimental-loader=/tmp/inject.mjs",
        NODE_PATH: "/tmp/modules",
        ELECTRON_RUN_AS_NODE: "1",
        LD_PRELOAD: "/tmp/inject.so",
        LD_LIBRARY_PATH: "/tmp/attacker-libraries",
      },
      "linux",
    );

    expect(sanitized).toEqual({
      HOME: "/home/runner",
      USER: "runner",
      LANG: "C.UTF-8",
      TMPDIR: "/tmp/runner",
      DISPLAY: ":99",
      WAYLAND_DISPLAY: "wayland-0",
      XAUTHORITY: "/tmp/.Xauthority",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_SESSION_TYPE: "wayland",
      PATH: "/usr/bin:/bin",
    });
  });

  it("allows only canonical Windows profile context and fixed system executables", () => {
    const sanitized = createPackagedAppLaunchEnvironment(
      {
        SystemRoot: "C:\\Windows",
        WINDIR: "C:\\Windows",
        TEMP: "C:\\Users\\runner\\AppData\\Local\\Temp",
        TMP: "C:\\Users\\runner\\AppData\\Local\\Temp",
        USERPROFILE: "C:\\Users\\runner",
        APPDATA: "C:\\Users\\runner\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\runner\\AppData\\Local",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        PATH: "C:\\attacker-bin",
        ComSpec: "C:\\attacker-bin\\cmd.exe",
        GITHUB_OUTPUT: "C:\\runner\\output",
        GITHUB_TOKEN: "github-secret",
        ACTIONS_RUNTIME_TOKEN: "runtime-secret",
        NPM_TOKEN: "registry-secret",
        NODE_OPTIONS: "--experimental-loader=C:\\inject.mjs",
        NODE_PATH: "C:\\modules",
        ELECTRON_RUN_AS_NODE: "1",
        HTML_WRITER_SMOKE_DIALOG_CAPABILITY: "stale-capability",
      },
      "win32",
    );

    expect(sanitized).toEqual({
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      TEMP: "C:\\Users\\runner\\AppData\\Local\\Temp",
      TMP: "C:\\Users\\runner\\AppData\\Local\\Temp",
      USERPROFILE: "C:\\Users\\runner",
      APPDATA: "C:\\Users\\runner\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\runner\\AppData\\Local",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    });
  });
});

describe("compiler proof handoff", () => {
  it("keeps source maps as proof evidence but intentionally omits them from ASAR", () => {
    const compilationAssets = [
      { relativePath: "main/index.cjs", sha256: "a".repeat(64), sizeBytes: 1 },
      {
        relativePath: "main/index.cjs.map",
        sha256: "b".repeat(64),
        sizeBytes: 2,
      },
    ];
    expect(
      assertPackagedWebpackArchiveAssets(
        ["/.webpack/main/index.cjs"],
        compilationAssets,
      ),
    ).toEqual([compilationAssets[0]]);
    expect(() =>
      assertPackagedWebpackArchiveAssets(
        ["/.webpack/main/index.cjs", "/.webpack/main/index.cjs.map"],
        compilationAssets,
      ),
    ).toThrow(/must omit compiler source maps/i);
  });

  it("keeps the first compiler/native origin proof immutable in the parent", () => {
    const manifest = loadReleaseManifestSync();
    const target = manifest.targets.find(
      (candidate: { id: string }) => candidate.id === "win32-x64",
    );
    expect(target).toBeDefined();
    const receiver = createCompilerProofMessageReceiver(target);
    const compilerProof = {
      schemaVersion: 1,
      assets: [
        {
          relativePath: "main/index.cjs",
          sha256: "a".repeat(64),
          sizeBytes: 42,
        },
      ],
      carriers: [
        {
          relativePath: `main/html-writer-compilation-proof-${"b".repeat(64)}.json`,
          sha256: "b".repeat(64),
          sizeBytes: 99,
        },
      ],
    };
    const nativeApplicationTree = {
      $schema:
        "https://raw.githubusercontent.com/sicxz/html-writer/v0.2.0-beta.1/config/native-application-tree.schema.json",
      schemaVersion: 1,
      target: { id: "win32-x64", platform: "win32", arch: "x64" },
      product: {
        name: "HTML Writer",
        executableName: "HTML Writer",
        applicationId: "io.github.sicxz.htmlwriter",
        version: "0.2.0-beta.1",
      },
      applicationRootName: ".",
      applicationRootMode: null,
      entries: [
        {
          relativePath: "HTML Writer.exe",
          type: "file",
          mode: null,
          sha256: "c".repeat(64),
          sizeBytes: 42,
        },
      ],
    };
    receiver.accept({
      type: "html-writer-webpack-compilation-proof",
      targetId: "win32-x64",
      compiler: compilerProof,
      nativeApplicationTree,
    });

    const captured = receiver.take();
    expect(captured).toEqual({ compiler: compilerProof, nativeApplicationTree });
    compilerProof.assets[0]!.sha256 = "d".repeat(64);
    nativeApplicationTree.entries[0]!.sha256 = "e".repeat(64);
    expect(captured.compiler.assets[0].sha256).toBe("a".repeat(64));
    expect(captured.nativeApplicationTree.entries[0].sha256).toBe(
      "c".repeat(64),
    );
    expect(() =>
      receiver.accept({
        type: "html-writer-webpack-compilation-proof",
        targetId: "win32-x64",
        compiler: compilerProof,
        nativeApplicationTree,
      }),
    ).toThrow(/already received/i);
  });
});

describe("packaged smoke window sizing", () => {
  it("uses the preferred dialog size when the host display can fit it", () => {
    expect(getPackagedSmokeWindowSizes({ width: 1440, height: 847 })).toEqual({
      dialog: { width: 1200, height: 760 },
      minimum: { width: 760, height: 560 },
    });
  });

  it("constrains the dialog exercise to the host's available launch bounds", () => {
    expect(getPackagedSmokeWindowSizes({ width: 1024, height: 684 })).toEqual({
      dialog: { width: 1024, height: 684 },
      minimum: { width: 760, height: 560 },
    });
  });

  it("constrains each dialog dimension independently", () => {
    expect(
      getPackagedSmokeWindowSizes({ width: 1024, height: 847 }).dialog,
    ).toEqual({ width: 1024, height: 760 });
    expect(
      getPackagedSmokeWindowSizes({ width: 1440, height: 684 }).dialog,
    ).toEqual({ width: 1200, height: 684 });
  });

  it("accepts the exact supported minimum window", () => {
    expect(getPackagedSmokeWindowSizes({ width: 760, height: 560 })).toEqual({
      dialog: { width: 760, height: 560 },
      minimum: { width: 760, height: 560 },
    });
  });

  it("rejects a host that cannot fit the supported minimum window", () => {
    expect(() =>
      getPackagedSmokeWindowSizes({ width: 759, height: 560 }),
    ).toThrow(/unexpectedly small/i);
    expect(() =>
      getPackagedSmokeWindowSizes({ width: 760, height: 559 }),
    ).toThrow(/unexpectedly small/i);

    for (const invalidSize of [
      { width: 760.5, height: 560 },
      { width: 760, height: Number.POSITIVE_INFINITY },
      { width: 760 },
      undefined,
    ]) {
      expect(() => getPackagedSmokeWindowSizes(invalidSize)).toThrow(
        /unexpectedly small/i,
      );
    }
  });
});

describe("macOS DMG lifecycle", () => {
  it("bounds every hdiutil operation and detaches only once", async () => {
    const calls: Array<{
      executable: string;
      arguments_: string[];
      options: { timeout?: number };
    }> = [];
    const executeFile = async (
      executable: string,
      arguments_: string[],
      options: { timeout?: number },
    ) => {
      calls.push({ executable, arguments_, options });
      return { stdout: "", stderr: "" };
    };
    const lifecycle = createMacDmgMountLifecycle({
      mountPoint: "/tmp/html-writer-mounted-dmg",
      executeFile,
    });

    await lifecycle.verify("/tmp/HTML Writer.dmg");
    await lifecycle.attach("/tmp/HTML Writer.dmg");
    await lifecycle.cleanup();
    await lifecycle.cleanup();

    expect(calls.map((call) => call.arguments_[0])).toEqual([
      "verify",
      "attach",
      "detach",
    ]);
    for (const call of calls) {
      expect(call.executable).toBe("/usr/bin/hdiutil");
      expect(call.options.timeout).toBeGreaterThan(0);
    }
  });

  it("detaches an owned mount when app discovery fails during preparation", async () => {
    const operations: string[] = [];
    const executeFile = async (
      _executable: string,
      arguments_: string[],
      _options: { timeout?: number },
    ) => {
      const [operation] = arguments_;
      if (!operation) {
        throw new Error("Missing hdiutil operation.");
      }
      operations.push(operation);
      return { stdout: "", stderr: "" };
    };

    await expect(
      prepareReleaseArtifact({
        artifact: { kind: "dmg", path: "/tmp/HTML Writer.dmg" },
        target: { id: "darwin-arm64", platform: "darwin", arch: "arm64" },
        manifest: {
          product: { name: "HTML Writer", executableName: "HTML Writer" },
        },
        temporaryRoot: "/tmp/html-writer-smoke",
        executeFile,
        makeDirectory: async () => undefined,
        ensureAccess: async () => {
          throw new Error("mounted app is unavailable");
        },
      }),
    ).rejects.toThrow(/mounted app is unavailable/i);

    expect(operations).toEqual(["verify", "attach", "detach"]);
  });
});

describe("packaged smoke cleanup", () => {
  it("uses a bounded retry policy for Windows-delayed temporary-file handles", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const directory = path.join(
      os.tmpdir(),
      "html-writer-zip-smoke-Ab12Cd",
    );

    await removeSmokeTemporaryTree(directory, remove);

    expect(remove).toHaveBeenCalledWith(directory, {
      force: true,
      maxRetries: 10,
      recursive: true,
      retryDelay: 100,
    });

    const finalFailure = new Error("temporary tree stayed locked");
    await expect(
      removeSmokeTemporaryTree(
        directory,
        vi.fn().mockRejectedValue(finalFailure),
      ),
    ).rejects.toBe(finalFailure);
  });

  it("routes both smoke temporary trees through bounded cleanup", async () => {
    const smokeSource = await readFile(
      path.join(process.cwd(), "scripts", "smoke-packaged.mjs"),
      "utf8",
    );

    expect(
      smokeSource.match(
        /removeSmokeTemporaryTree\((?:temporaryRoot|artifactRoot)\)/g,
      ),
    ).toHaveLength(2);
    expect(smokeSource).not.toMatch(
      /rm\((?:temporaryRoot|artifactRoot),/u,
    );
  });

  it.each([
    ["a relative path", "html-writer-zip-smoke-Ab12Cd"],
    ["a broad temporary root", os.tmpdir()],
    ["an unrelated temporary tree", path.join(os.tmpdir(), "unrelated-Ab12Cd")],
  ])("refuses to remove %s", async (_label, directory) => {
    await expect(
      removeSmokeTemporaryTree(directory, vi.fn()),
    ).rejects.toThrow(/confined smoke temporary directory/i);
  });

  it("terminates the exact spawned Windows application process tree", async () => {
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      pid: 4182,
      signalCode: null as NodeJS.Signals | null,
    });
    const executeFile = vi.fn().mockResolvedValue({ stderr: "", stdout: "" });
    const closed = new Promise<void>((resolve) => child.once("close", resolve));
    let completed = false;

    const termination = terminateWindowsProcessTree(
      child,
      closed,
      executeFile,
      5_000,
      { SystemRoot: "C:\\Windows", PATH: "C:\\attacker-bin" },
    ).then(() => {
      completed = true;
    });
    await vi.waitFor(() => expect(executeFile).toHaveBeenCalledOnce());

    expect(executeFile).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\taskkill.exe",
      ["/PID", "4182", "/T", "/F"],
      {
        cwd: "C:\\Windows\\System32",
        env: {
          SystemRoot: "C:\\Windows",
          WINDIR: "C:\\Windows",
          PATH: "C:\\Windows\\System32",
        },
        timeout: 5_000,
        windowsHide: true,
      },
    );
    child.emit("exit", 0, null);
    await Promise.resolve();
    expect(completed).toBe(false);
    child.exitCode = 0;
    child.emit("close", 0, null);
    await termination;
    expect(completed).toBe(true);
  });

  it("waits for taskkill even when the Windows root process closes first", async () => {
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      pid: 4182,
      signalCode: null as NodeJS.Signals | null,
    });
    let finishTaskkill!: (value: { stderr: string; stdout: string }) => void;
    const executeFile = vi.fn(
      () =>
        new Promise<{ stderr: string; stdout: string }>((resolve) => {
          finishTaskkill = resolve;
        }),
    );
    let completed = false;

    const termination = terminateWindowsProcessTree(
      child,
      Promise.resolve(),
      executeFile,
      5_000,
      { SystemRoot: "C:\\Windows" },
    ).then(() => {
      completed = true;
    });
    await vi.waitFor(() => expect(executeFile).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(completed).toBe(false);

    finishTaskkill({ stderr: "", stdout: "" });
    await termination;
    expect(completed).toBe(true);
  });

  it("handles stopped Windows children and surfaces tree-termination failures", async () => {
    const executeFile = vi.fn();
    const alreadyStopped = Object.assign(new EventEmitter(), {
      exitCode: 0,
      pid: 4182,
      signalCode: null,
    });

    await terminateWindowsProcessTree(
      alreadyStopped,
      Promise.resolve(),
      executeFile,
    );
    expect(executeFile).not.toHaveBeenCalled();

    await expect(
      terminateWindowsProcessTree(
        Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 0,
          signalCode: null,
        }),
        new Promise(() => undefined),
        executeFile,
      ),
    ).rejects.toThrow(/positive Windows process ID/i);

    const running = Object.assign(new EventEmitter(), {
      exitCode: null,
      pid: 4182,
      signalCode: null,
    });
    const denied = new Error("taskkill access denied");
    await expect(
      terminateWindowsProcessTree(
        running,
        new Promise(() => undefined),
        vi.fn().mockRejectedValue(denied),
        5_000,
        { SystemRoot: "C:\\Windows" },
      ),
    ).rejects.toBe(denied);
    await expect(
      terminateWindowsProcessTree(
        running,
        new Promise(() => undefined),
        vi.fn().mockResolvedValue({ stderr: "", stdout: "" }),
        0,
        { SystemRoot: "C:\\Windows" },
      ),
    ).rejects.toThrow(/did not terminate and close/i);

    await expect(
      terminateWindowsProcessTree(
        running,
        new Promise(() => undefined),
        vi.fn(() => new Promise(() => undefined)),
        1,
        { SystemRoot: "C:\\Windows" },
      ),
    ).rejects.toThrow(/within 1 ms/i);
  });

  it("preserves both a smoke failure and its cleanup failure", async () => {
    const smokeError = new Error("behavior smoke failed");
    const cleanupError = new Error("cleanup failed");
    const cleanup = vi.fn(async () => {
      throw cleanupError;
    });

    await expect(
      runWithCleanupPreservingFailure(async () => {
        throw smokeError;
      }, cleanup),
    ).rejects.toMatchObject({ errors: [smokeError, cleanupError] });
    expect(cleanup).toHaveBeenCalledOnce();

    const failedCleanupAfterSuccess = vi.fn(async () => {
      throw cleanupError;
    });
    await expect(
      runWithCleanupPreservingFailure(
        async () => "passed",
        failedCleanupAfterSuccess,
      ),
    ).rejects.toBe(cleanupError);
    expect(failedCleanupAfterSuccess).toHaveBeenCalledOnce();

    await expect(
      runWithCleanupPreservingFailure(
        async () => "passed",
        async () => undefined,
      ),
    ).resolves.toBe("passed");
  });

  it("runs every cleanup step and preserves all failures", async () => {
    const operations: string[] = [];
    const first = new Error("first cleanup failed");
    const second = new Error("third cleanup failed");

    await expect(
      runCleanupSteps([
        async () => {
          operations.push("first");
          throw first;
        },
        async () => {
          operations.push("second");
        },
        async () => {
          operations.push("third");
          throw second;
        },
      ]),
    ).rejects.toMatchObject({ errors: [first, second] });
    expect(operations).toEqual(["first", "second", "third"]);
  });
});
