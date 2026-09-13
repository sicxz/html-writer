import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// Packaged-smoke helpers are plain Node ESM so CI runs the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageModule from "../scripts/lib/smoke-package.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokeResultModule from "../scripts/lib/smoke-result.mjs";

const {
  assertPackagedPreviewVisibility,
  createAtMostOnceAsync,
  createIsolatedWindowsProfile,
  createMacDmgMountLifecycle,
  createWindowsPowerShellInvocation,
  findInstalledWindowsApplicationExecutable,
  getSquirrelAppUserModelId,
  getSquirrelShortcutPaths,
  getPackagedSmokeWindowSizes,
  getRemainingSquirrelUninstallArtifacts,
  getSquirrelUninstallArtifacts,
  inspectSquirrelArtifactForDiagnostics,
  lipoOutputMatchesTargetArchitecture,
  parseWindowsShellState,
  parseSmokeArguments,
  prepareReleaseArtifact,
  readPortableExecutableArchitecture,
  resolveWindowsShellState,
  runCleanupSteps,
  runWithFallbackPreservingFailure,
  waitForSquirrelUpdateExecutable,
  windowsPathIsInside,
} = smokePackageModule;
const {
  REQUIRED_SMOKE_BEHAVIORS,
  createSmokeResult,
  validateSmokeResult,
} = smokeResultModule;

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("packaged smoke command contract", () => {
  it("requires an explicit target, artifact directory, and result path", () => {
    expect(
      parseSmokeArguments([
        "--target-id",
        "darwin-arm64",
        "--artifact-dir",
        "out/release/darwin-arm64",
        "--result",
        "out/smoke/darwin-arm64/smoke-result.json",
      ], "/repo"),
    ).toEqual({
      targetId: "darwin-arm64",
      artifactDirectory: "/repo/out/release/darwin-arm64",
      resultPath: "/repo/out/smoke/darwin-arm64/smoke-result.json",
      screenshotPath: undefined,
    });
    expect(() => parseSmokeArguments([], "/repo")).toThrow(/target-id/i);
    expect(() =>
      parseSmokeArguments([
        "--target-id",
        "darwin-arm64",
        "--artifact-dir",
        "artifacts",
        "--result",
        "result.json",
        "--mystery",
      ], "/repo"),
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

  it("matches lipo architecture names to strict release targets", () => {
    expect(lipoOutputMatchesTargetArchitecture("x86_64", "x64")).toBe(
      true,
    );
    expect(lipoOutputMatchesTargetArchitecture("arm64", "arm64")).toBe(
      true,
    );
    expect(
      lipoOutputMatchesTargetArchitecture("x86_64 arm64", "x64"),
    ).toBe(false);
    expect(
      lipoOutputMatchesTargetArchitecture("x86_64 arm64", "arm64"),
    ).toBe(false);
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
        PATH: "C:\\Windows\\System32",
        PSModulePath: "C:\\Program Files\\PowerShell\\Modules",
        pSmOdUlEpAtH: "C:\\Poisoned\\Modules",
        HTML_WRITER_EXECUTABLE_PATH: "inherited-value-must-lose",
        HTML_WRITER_SENTINEL: "preserved",
      },
    );

    expect(invocation.executable).toBe("powershell.exe");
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
    expect(invocation.options.env.PATH).toBe("C:\\Windows\\System32");
    expect(invocation.options.env.HTML_WRITER_SENTINEL).toBe("preserved");
    expect(
      Object.keys(invocation.options.env).filter(
        (name) => name.toLowerCase() === "psmodulepath",
      ),
    ).toEqual([]);
    expect(invocation.options.windowsHide).toBe(true);
  });

  it("parses the real Windows shell folders independently of synthetic app data", () => {
    const shellState = parseWindowsShellState(
      JSON.stringify({
        startMenuRoot:
          "C:\\Users\\Runner Admin\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu",
        desktopRoot: "C:\\Users\\Runner Admin\\Desktop",
        uninstallRegistrationPresent: false,
        topLevelUninstallKeyPresent: true,
        topLevelUninstallKeyEmpty: false,
      }),
    );

    expect(shellState).toEqual({
      startMenuRoot:
        "C:\\Users\\Runner Admin\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu",
      desktopRoot: "C:\\Users\\Runner Admin\\Desktop",
      uninstallRegistrationPresent: false,
      topLevelUninstallKeyPresent: true,
      topLevelUninstallKeyEmpty: false,
    });
    expect(() =>
      parseWindowsShellState(
        '{"startMenuRoot":"relative","desktopRoot":"","uninstallRegistrationPresent":false,"topLevelUninstallKeyPresent":false,"topLevelUninstallKeyEmpty":false}',
      ),
    ).toThrow(/absolute Windows path/i);
    expect(() => parseWindowsShellState("not json")).toThrow(
      /shell state/i,
    );
  });

  it("resolves shell folders and registry state through module-free PowerShell", async () => {
    let invokedCommand = "";
    let invokedEnvironment: Record<string, string> | undefined;
    const environment = {
      APPDATA: "C:\\isolated\\AppData\\Roaming",
      USERPROFILE: "C:\\isolated",
    };
    const state = await resolveWindowsShellState(
      async (
        command: string,
        _environmentOverrides: Record<string, string>,
        inheritedEnvironment: Record<string, string>,
      ) => {
        invokedCommand = command;
        invokedEnvironment = inheritedEnvironment;
        return {
          stdout: JSON.stringify({
            startMenuRoot: "C:\\Users\\Renée\\Start Menu",
            desktopRoot: "C:\\Users\\Renée\\Desktop",
            uninstallRegistrationPresent: true,
            topLevelUninstallKeyPresent: true,
            topLevelUninstallKeyEmpty: false,
          }),
        };
      },
      environment,
    );

    expect(invokedCommand).toContain("[Environment]::GetFolderPath");
    expect(invokedEnvironment).toBe(environment);
    expect(invokedCommand).toContain(
      "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\HTMLWriter",
    );
    expect(state.desktopRoot).toBe("C:\\Users\\Renée\\Desktop");
    expect(state.uninstallRegistrationPresent).toBe(true);
  });

  it("creates the physical shell folders required by an isolated Windows profile", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-windows-profile-"),
    );
    temporaryDirectories.push(temporaryDirectory);

    const profile = await createIsolatedWindowsProfile(temporaryDirectory);

    const directories = await Promise.all(
      [
        profile.localAppData,
        profile.roamingAppData,
        profile.startMenuDirectory,
        profile.desktopDirectory,
        profile.tempDirectory,
      ].map((directory) => stat(directory)),
    );
    expect(directories.every((directory) => directory.isDirectory())).toBe(
      true,
    );
  });

  it("derives both Squirrel shortcut paths and its space-free identity", () => {
    expect(
      getSquirrelShortcutPaths(
        {
          startMenuRoot:
            "C:\\Users\\Runner Admin\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu",
          desktopRoot: "C:\\Users\\Runner Admin\\Desktop",
          uninstallRegistrationPresent: false,
          topLevelUninstallKeyPresent: false,
          topLevelUninstallKeyEmpty: false,
        },
        "HTML Writer",
        "Travis Masingale",
      ),
    ).toEqual([
      {
        label: "Start Menu shortcut",
        path: "C:\\Users\\Runner Admin\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Travis Masingale\\HTML Writer.lnk",
      },
      {
        label: "Desktop shortcut",
        path: "C:\\Users\\Runner Admin\\Desktop\\HTML Writer.lnk",
      },
    ]);
    expect(
      getSquirrelAppUserModelId("HTMLWriter", "HTML Writer.exe"),
    ).toBe("com.squirrel.HTMLWriter.HTMLWriter");
    expect(
      windowsPathIsInside(
        "C:\\isolated\\HTMLWriter",
        "c:\\isolated\\HTMLWriter\\app-0.2.0-beta.1\\HTML Writer.exe",
      ),
    ).toBe(true);
    expect(
      windowsPathIsInside(
        "C:\\isolated\\HTMLWriter",
        "C:\\isolated\\HTMLWriter-old\\HTML Writer.exe",
      ),
    ).toBe(false);
    expect(
      windowsPathIsInside(
        "C:\\isolated\\HTMLWriter",
        "D:\\isolated\\HTMLWriter\\HTML Writer.exe",
      ),
    ).toBe(false);
  });
});

describe("smoke result contract", () => {
  it("emits the release receipt fields for both exact native packages", () => {
    const result = createSmokeResult({
      targetId: "darwin-arm64",
      signingClass: "ad-hoc",
      packages: [
        {
          fileName: "HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg",
          kind: "dmg",
          sha256: "a".repeat(64),
          sizeBytes: 100,
          smokeStatus: "passed",
          verificationResults: ["canonical-name", "behavior-suite"],
        },
        {
          fileName: "HTML-Writer-0.2.0-beta.1-macOS-arm64.zip",
          kind: "zip",
          sha256: "b".repeat(64),
          sizeBytes: 200,
          smokeStatus: "passed",
          verificationResults: ["canonical-name", "behavior-suite"],
        },
      ],
    });

    expect(result.schemaVersion).toBe(1);
    expect(result.status).toBe("passed");
    expect(result.completedBehaviors).toEqual(
      expect.arrayContaining(REQUIRED_SMOKE_BEHAVIORS),
    );
    expect(result.completedBehaviors).toContain("restart-persistence");
    expect(validateSmokeResult(result)).toEqual(result);
  });

  it("rejects incomplete behavior evidence and duplicate package kinds", () => {
    const base = createSmokeResult({
      targetId: "win32-x64",
      signingClass: "unsigned",
      packages: [
        {
          fileName: "setup.exe",
          kind: "squirrel",
          sha256: "c".repeat(64),
          sizeBytes: 300,
          smokeStatus: "passed",
          verificationResults: ["behavior-suite"],
        },
        {
          fileName: "portable.zip",
          kind: "zip",
          sha256: "d".repeat(64),
          sizeBytes: 400,
          smokeStatus: "passed",
          verificationResults: ["behavior-suite"],
        },
      ],
    });
    expect(() =>
      validateSmokeResult({
        ...base,
        completedBehaviors: ["package-inspection"],
      }),
    ).toThrow(/completed behavior/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [base.packages[0], base.packages[0]],
      }),
    ).toThrow(/duplicate package kind/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [
          { ...base.packages[0], sha256: "not-a-digest" },
          base.packages[1],
        ],
      }),
    ).toThrow(/SHA-256/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [
          base.packages[0],
          { ...base.packages[1], sizeBytes: 0 },
        ],
      }),
    ).toThrow(/byte size/i);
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
      }),
    ).toEqual({ fullyVisible: true, waivedForLockedMac: false });

    for (const evidence of [
      {
        platform: "win32",
        screenLocked: false,
        shellVisibility: "hidden",
        documentVisibility: "hidden",
      },
      {
        platform: "darwin",
        screenLocked: false,
        shellVisibility: "hidden",
        documentVisibility: "hidden",
      },
      {
        platform: "darwin",
        screenLocked: false,
        shellVisibility: "visible",
        documentVisibility: "hidden",
      },
    ]) {
      expect(() => assertPackagedPreviewVisibility(evidence)).toThrow(
        /not fully visible/i,
      );
    }
  });

  it("allows geometry-only evidence only on a positively locked Mac", () => {
    expect(
      assertPackagedPreviewVisibility({
        platform: "darwin",
        screenLocked: true,
        shellVisibility: "hidden",
        documentVisibility: "hidden",
      }),
    ).toEqual({ fullyVisible: false, waivedForLockedMac: true });
  });
});

describe("packaged smoke window sizing", () => {
  it("uses the preferred dialog size when the host display can fit it", () => {
    expect(
      getPackagedSmokeWindowSizes({ width: 1440, height: 847 }),
    ).toEqual({
      dialog: { width: 1200, height: 760 },
      minimum: { width: 760, height: 560 },
    });
  });

  it("constrains the dialog exercise to the host's available launch bounds", () => {
    expect(
      getPackagedSmokeWindowSizes({ width: 1024, height: 684 }),
    ).toEqual({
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
    expect(
      getPackagedSmokeWindowSizes({ width: 760, height: 560 }),
    ).toEqual({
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

describe("Squirrel uninstall proof", () => {
  it("selects the versioned Electron executable instead of Squirrel stubs", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-installed-app-"),
    );
    temporaryDirectories.push(temporaryDirectory);
    const installRoot = path.join(temporaryDirectory, "HTMLWriter");
    const applicationRoot = path.join(installRoot, "app-0.2.0-beta1");
    await mkdir(path.join(applicationRoot, "resources"), { recursive: true });
    await Promise.all([
      writeFile(path.join(installRoot, "HTML Writer.exe"), "stub", "utf8"),
      writeFile(
        path.join(applicationRoot, "HTML Writer.exe"),
        "electron",
        "utf8",
      ),
      writeFile(
        path.join(applicationRoot, "resources", "app.asar"),
        "asar",
        "utf8",
      ),
    ]);

    await expect(
      findInstalledWindowsApplicationExecutable(
        installRoot,
        "HTML Writer.exe",
      ),
    ).resolves.toBe(path.join(applicationRoot, "HTML Writer.exe"));
  });

  it("runs an ownership-checked fallback but preserves the uninstall failure", async () => {
    const uninstallError = new Error("Squirrel uninstall failed");
    const fallback = vi.fn(async () => undefined);

    await expect(
      runWithFallbackPreservingFailure(
        async () => {
          throw uninstallError;
        },
        fallback,
      ),
    ).rejects.toBe(uninstallError);
    expect(fallback).toHaveBeenCalledOnce();

    const fallbackError = new Error("ownership check failed");
    await expect(
      runWithFallbackPreservingFailure(
        async () => {
          throw uninstallError;
        },
        async () => {
          throw fallbackError;
        },
      ),
    ).rejects.toMatchObject({ errors: [uninstallError, fallbackError] });
  });

  it("runs cleanup at most once, including concurrent calls", async () => {
    let calls = 0;
    const cleanup = createAtMostOnceAsync(async () => {
      calls += 1;
      return "clean";
    });

    await expect(Promise.all([cleanup(), cleanup(), cleanup()])).resolves.toEqual(
      ["clean", "clean", "clean"],
    );
    await expect(cleanup()).resolves.toBe("clean");
    expect(calls).toBe(1);
  });

  it("reconciles a delayed Update.exe after a failed installer process", async () => {
    let attempts = 0;
    const inspectedPaths: string[] = [];
    const updateExecutable = await waitForSquirrelUpdateExecutable(
      "C:\\isolated-local-app-data",
      {
        timeoutMilliseconds: 100,
        pollMilliseconds: 0,
        inspectPath: async (candidate: string) => {
          inspectedPaths.push(candidate);
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error("not installed yet"), {
              code: "ENOENT",
            });
          }
          return {
            isFile: () => true,
            isSymbolicLink: () => false,
          };
        },
        pause: async () => undefined,
      },
    );

    expect(updateExecutable).toBe(
      "C:\\isolated-local-app-data\\HTMLWriter\\Update.exe",
    );
    expect(attempts).toBe(3);
    expect(new Set(inspectedPaths)).toEqual(
      new Set([
        "C:\\isolated-local-app-data\\HTMLWriter\\Update.exe",
      ]),
    );
    expect(inspectedPaths).not.toContain(
      "C:\\isolated-local-app-data\\SquirrelTemp\\Update.exe",
    );
  });

  it("runs every cleanup step and preserves all failures", async () => {
    const operations: string[] = [];
    const first = new Error("uninstall failed");
    const second = new Error("registry cleanup failed");

    await expect(
      runCleanupSteps([
        async () => {
          operations.push("uninstall");
          throw first;
        },
        async () => {
          operations.push("shortcuts");
        },
        async () => {
          operations.push("registry");
          throw second;
        },
      ]),
    ).rejects.toMatchObject({ errors: [first, second] });
    expect(operations).toEqual(["uninstall", "shortcuts", "registry"]);
  });

  it("tracks both shell shortcuts and every owned install artifact", () => {
    const installRoot = path.join("profile", "AppData", "Local", "HTMLWriter");
    const executablePath = path.join(
      installRoot,
      "app-0.2.0-beta.1",
      "HTML Writer.exe",
    );
    const shortcutPaths = [
      {
        label: "Start Menu shortcut",
        path: path.join("real-profile", "Start Menu", "HTML Writer.lnk"),
      },
      {
        label: "Desktop shortcut",
        path: path.join("real-profile", "Desktop", "HTML Writer.lnk"),
      },
    ];
    const updateExecutable = path.join(installRoot, "Update.exe");
    const artifacts = getSquirrelUninstallArtifacts({
      executablePath,
      shortcutPaths,
      updateExecutable,
    });

    expect(artifacts).toEqual([
      { label: "application executable", path: executablePath },
      ...shortcutPaths,
      {
        label: "Squirrel package cache",
        path: path.join(installRoot, "packages"),
      },
      {
        allowedRemainingEntries: [".dead", "Update.exe"],
        label: "isolated install root contents",
        path: installRoot,
        requiredRemainingEntries: [".dead"],
      },
    ]);

    const unrelatedParent = path.dirname(installRoot);
    expect(
      getRemainingSquirrelUninstallArtifacts(
        artifacts,
        (candidate: { path: string }) => candidate.path === unrelatedParent,
      ),
    ).toEqual([]);

    for (const artifact of artifacts) {
      expect(
        getRemainingSquirrelUninstallArtifacts(
          artifacts,
          (candidate: { path: string }) => candidate.path === artifact.path,
        ),
      ).toEqual([artifact]);
    }
  });

  it("accepts an absent root or exactly Squirrel's regular .dead tombstone", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-squirrel-state-"),
    );
    temporaryDirectories.push(temporaryDirectory);
    const installRoot = path.join(temporaryDirectory, "HTMLWriter");
    await mkdir(installRoot);
    const artifacts = [
      {
        allowedRemainingEntries: [".dead"],
        label: "isolated install root contents",
        path: installRoot,
      },
    ];

    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual(
      artifacts,
    );
    await writeFile(path.join(installRoot, ".dead"), "", "utf8");
    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual([]);
    await mkdir(path.join(installRoot, "app-0.2.0-beta.1"));
    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual(
      artifacts,
    );
    await rm(installRoot, { recursive: true });
    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual([]);
  });

  it("accepts Squirrel's regular updater beside its required uninstall tombstone", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-squirrel-updater-tombstone-"),
    );
    temporaryDirectories.push(temporaryDirectory);
    const installRoot = path.join(temporaryDirectory, "HTMLWriter");
    await mkdir(installRoot);
    const artifacts = getSquirrelUninstallArtifacts({
      executablePath: undefined,
      shortcutPaths: [],
      updateExecutable: path.join(installRoot, "Update.exe"),
    });

    await writeFile(path.join(installRoot, "Update.exe"), "updater", "utf8");
    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual([
      artifacts.at(-1),
    ]);

    await writeFile(path.join(installRoot, ".dead"), "", "utf8");
    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual([]);

    await mkdir(path.join(installRoot, "app-0.2.0-beta.1"));
    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual([
      artifacts.at(-1),
    ]);
  });

  it("reports bounded install-root entries when uninstall proof fails", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-squirrel-diagnostics-"),
    );
    temporaryDirectories.push(temporaryDirectory);
    const installRoot = path.join(temporaryDirectory, "HTMLWriter");
    await mkdir(path.join(installRoot, "00-unexpected-directory"), {
      recursive: true,
    });
    await Promise.all(
      Array.from({ length: 22 }, (_, index) =>
        writeFile(
          path.join(installRoot, `unexpected-${String(index).padStart(2, "0")}.log`),
          "diagnostic",
          "utf8",
        ),
      ),
    );

    const diagnostic = inspectSquirrelArtifactForDiagnostics({
      allowedRemainingEntries: [".dead", "Update.exe"],
      label: "isolated install root contents",
      path: installRoot,
      requiredRemainingEntries: [".dead"],
    });

    expect(diagnostic).toMatchObject({
      entryCount: 23,
      label: "isolated install root contents",
      omittedEntryCount: 3,
      path: installRoot,
    });
    expect(diagnostic.entries).toHaveLength(20);
    expect(diagnostic.entries).toContainEqual({
      kind: "directory",
      name: "00-unexpected-directory",
    });
  });

  it("can prove cleanup after a partial install without a discovered app executable", () => {
    const updateExecutable = path.join(
      "profile",
      "AppData",
      "Local",
      "HTMLWriter",
      "Update.exe",
    );
    const artifacts = getSquirrelUninstallArtifacts({
      executablePath: undefined,
      shortcutPaths: [],
      updateExecutable,
    });

    expect(artifacts.some((artifact: { path?: string }) => !artifact.path)).toBe(
      false,
    );
    expect(artifacts.map((artifact: { label: string }) => artifact.label)).toEqual([
      "Squirrel package cache",
      "isolated install root contents",
    ]);
  });

  it("rejects a .dead directory instead of treating it as a tombstone", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-squirrel-dead-directory-"),
    );
    temporaryDirectories.push(temporaryDirectory);
    const installRoot = path.join(temporaryDirectory, "HTMLWriter");
    await mkdir(path.join(installRoot, ".dead"), { recursive: true });
    const artifacts = [
      {
        allowedRemainingEntries: [".dead"],
        label: "isolated install root contents",
        path: installRoot,
      },
    ];

    expect(getRemainingSquirrelUninstallArtifacts(artifacts)).toEqual(
      artifacts,
    );
  });
});
