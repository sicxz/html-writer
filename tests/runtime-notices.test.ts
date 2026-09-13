import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

// The release helper is ordinary Node ESM so packaging and tests run the same code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as runtimeNoticesModule from "../scripts/prepare-runtime-notices.mjs";

const {
  prepareInstalledElectronRuntimeNotices,
  prepareRuntimeNotices,
} = runtimeNoticesModule;

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-runtime-notices-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

const electronVersion = "44.3.0";
const platform = "darwin";
const arch = "arm64";
const archiveName = `electron-v${electronVersion}-${platform}-${arch}.zip`;

async function createInstalledElectronPackageFixture(
  root: string,
  {
    dependencyVersion = electronVersion,
    lockVersion = electronVersion,
    installedVersion = electronVersion,
    checksum = "a".repeat(64),
    installScript,
  }: {
    dependencyVersion?: string;
    lockVersion?: string;
    installedVersion?: string;
    checksum?: string | null;
    installScript: string;
  },
): Promise<string> {
  const electronPackageDirectory = path.join(root, "node_modules", "electron");
  await mkdir(electronPackageDirectory, { recursive: true });
  await Promise.all([
    writeFile(
      path.join(root, "package.json"),
      `${JSON.stringify(
        { devDependencies: { electron: dependencyVersion } },
        null,
        2,
      )}\n`,
    ),
    writeFile(
      path.join(root, "package-lock.json"),
      `${JSON.stringify(
        {
          lockfileVersion: 3,
          packages: {
            "node_modules/electron": { version: lockVersion },
          },
        },
        null,
        2,
      )}\n`,
    ),
    writeFile(
      path.join(electronPackageDirectory, "package.json"),
      `${JSON.stringify({ name: "electron", version: installedVersion })}\n`,
    ),
    writeFile(
      path.join(electronPackageDirectory, "checksums.json"),
      `${JSON.stringify(checksum === null ? {} : { [archiveName]: checksum })}\n`,
    ),
    writeFile(path.join(electronPackageDirectory, "install.js"), installScript),
  ]);
  return electronPackageDirectory;
}

const successfulInstallScript = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const packageRoot = __dirname;
const dist = path.join(packageRoot, "dist");
const executable = "Electron.app/Contents/MacOS/Electron";
fs.mkdirSync(path.join(dist, path.dirname(executable)), { recursive: true });
fs.writeFileSync(path.join(dist, executable), "runtime\n");
fs.writeFileSync(path.join(dist, "version"), "44.3.0\n");
fs.writeFileSync(path.join(dist, "LICENSE"), "electron runtime license\n");
fs.writeFileSync(path.join(dist, "LICENSES.chromium.html"), "<html>chromium runtime notices</html>\n");
fs.writeFileSync(path.join(packageRoot, "path.txt"), executable);
const countPath = path.join(packageRoot, "install-count.txt");
let count = 0;
try {
  count = Number(fs.readFileSync(countPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
fs.writeFileSync(countPath, String(count + 1));
fs.writeFileSync(path.join(packageRoot, "install-environment.json"), JSON.stringify({
  platform: process.env.ELECTRON_INSTALL_PLATFORM,
  arch: process.env.ELECTRON_INSTALL_ARCH,
  remoteChecksums: process.env.electron_use_remote_checksums ?? null,
  npmRemoteChecksums: process.env.npm_config_electron_use_remote_checksums ?? null,
  overrideDist: process.env.ELECTRON_OVERRIDE_DIST_PATH ?? null,
}));
`;

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

describe("Electron runtime notices", () => {
  it("copies both exact notices and atomically replaces stale output", async () => {
    const root = await temporaryDirectory();
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    await Promise.all([
      mkdir(source, { recursive: true }),
      mkdir(destination, { recursive: true }),
    ]);
    await writeFile(path.join(source, "LICENSE"), "electron license\n");
    await writeFile(
      path.join(source, "LICENSES.chromium.html"),
      "<html>chromium notices</html>\n",
    );
    await writeFile(path.join(destination, "stale.txt"), "stale\n");

    const prepared = await prepareRuntimeNotices({
      sourceDirectory: source,
      destinationDirectory: destination,
    });

    expect(prepared.map(({ fileName }: { fileName: string }) => fileName)).toEqual([
      "LICENSE",
      "LICENSES.chromium.html",
    ]);
    await expect(readFile(path.join(destination, "LICENSE"), "utf8")).resolves.toBe(
      "electron license\n",
    );
    await expect(readFile(path.join(destination, "stale.txt"))).rejects.toThrow();
  });

  it("fails without publishing partial output when a notice is missing", async () => {
    const root = await temporaryDirectory();
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    await Promise.all([
      mkdir(source, { recursive: true }),
      mkdir(destination, { recursive: true }),
    ]);
    await writeFile(path.join(source, "LICENSE"), "electron license\n");
    await writeFile(path.join(destination, "kept.txt"), "kept\n");

    await expect(
      prepareRuntimeNotices({
        sourceDirectory: source,
        destinationDirectory: destination,
      }),
    ).rejects.toThrow(/missing or empty/i);
    await expect(readFile(path.join(destination, "kept.txt"), "utf8")).resolves.toBe(
      "kept\n",
    );
  });

  it("bootstraps a fresh pinned Electron runtime before copying notices", async () => {
    const root = await temporaryDirectory();
    const destination = path.join(root, "destination");
    const electronPackageDirectory = await createInstalledElectronPackageFixture(
      root,
      { installScript: successfulInstallScript },
    );

    const environment = {
      ...process.env,
      ELECTRON_INSTALL_PLATFORM: "win32",
      ELECTRON_INSTALL_ARCH: "x64",
      ELECTRON_OVERRIDE_DIST_PATH: path.join(root, "untrusted-dist"),
      electron_use_remote_checksums: "true",
      npm_config_electron_use_remote_checksums: "true",
    };
    const prepared = await prepareInstalledElectronRuntimeNotices({
      repositoryRoot: root,
      destinationDirectory: destination,
      platform,
      arch,
      environment,
    });

    expect(prepared.map(({ fileName }: { fileName: string }) => fileName)).toEqual([
      "LICENSE",
      "LICENSES.chromium.html",
    ]);
    await expect(
      readFile(path.join(destination, "LICENSE"), "utf8"),
    ).resolves.toBe("electron runtime license\n");
    await expect(
      readFile(path.join(electronPackageDirectory, "install-count.txt"), "utf8"),
    ).resolves.toBe("1");
    await expect(
      readFile(
        path.join(electronPackageDirectory, "install-environment.json"),
        "utf8",
      ).then((value) => JSON.parse(value)),
    ).resolves.toEqual({
      platform,
      arch,
      remoteChecksums: null,
      npmRemoteChecksums: null,
      overrideDist: null,
    });

    await prepareInstalledElectronRuntimeNotices({
      repositoryRoot: root,
      destinationDirectory: destination,
      platform,
      arch,
      environment,
    });
    await expect(
      readFile(path.join(electronPackageDirectory, "install-count.txt"), "utf8"),
    ).resolves.toBe("1");
  });

  it("rejects an unpinned Electron dependency before running its installer", async () => {
    const root = await temporaryDirectory();
    const electronPackageDirectory = await createInstalledElectronPackageFixture(
      root,
      {
        dependencyVersion: `^${electronVersion}`,
        installScript: successfulInstallScript,
      },
    );

    await expect(
      prepareInstalledElectronRuntimeNotices({
        repositoryRoot: root,
        destinationDirectory: path.join(root, "destination"),
        platform,
        arch,
      }),
    ).rejects.toThrow(/must pin Electron exactly/i);
    await expect(
      readFile(path.join(electronPackageDirectory, "install-count.txt")),
    ).rejects.toThrow();
  });

  it("fails closed when the installed checksum map does not cover the runtime", async () => {
    const root = await temporaryDirectory();
    const electronPackageDirectory = await createInstalledElectronPackageFixture(
      root,
      { checksum: null, installScript: successfulInstallScript },
    );

    await expect(
      prepareInstalledElectronRuntimeNotices({
        repositoryRoot: root,
        destinationDirectory: path.join(root, "destination"),
        platform,
        arch,
      }),
    ).rejects.toThrow(new RegExp(archiveName));
    await expect(
      readFile(path.join(electronPackageDirectory, "install-count.txt")),
    ).rejects.toThrow();
  });

  it("keeps existing notices when Electron's installer fails", async () => {
    const root = await temporaryDirectory();
    const destination = path.join(root, "destination");
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, "kept.txt"), "kept\n");
    await createInstalledElectronPackageFixture(root, {
      installScript: "process.exit(17);\n",
    });

    await expect(
      prepareInstalledElectronRuntimeNotices({
        repositoryRoot: root,
        destinationDirectory: destination,
        platform,
        arch,
      }),
    ).rejects.toThrow(/installer exited with code 17/i);
    await expect(readFile(path.join(destination, "kept.txt"), "utf8")).resolves.toBe(
      "kept\n",
    );
  });
});
