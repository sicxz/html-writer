import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

// Release preparation helpers are plain Node ESM so workflows run the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseDependencyPreparationModule from "../scripts/prepare-release-dependencies.mjs";

// Source integrity helpers are plain Node ESM so workflows run the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as sourceIntegrityModule from "../scripts/lib/source-integrity.mjs";

const {
  createReleaseDependencyEnvironment,
  prepareReleaseDependencies,
  releaseDependencyPreparationPlan,
} = releaseDependencyPreparationModule;
const {
  captureSourceIntegrityManifest,
  serializeSourceIntegrityManifest,
} = sourceIntegrityModule;

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("release dependency preparation", () => {
  it("removes workflow capabilities and loader injection from child processes", () => {
    const environment = createReleaseDependencyEnvironment(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp",
        CC: "/usr/bin/clang",
        CXX: "/usr/bin/clang++",
        SDKROOT: "/opt/sdk",
        HTTPS_PROXY: "https://proxy.invalid",
        ELECTRON_GET_USE_PROXY: "1",
        GITHUB_OUTPUT: "/tmp/output",
        GITHUB_ENV: "/tmp/env",
        GITHUB_PATH: "/tmp/path",
        GITHUB_STEP_SUMMARY: "/tmp/summary",
        ACTIONS_RUNTIME_TOKEN: "runtime-secret",
        ACTIONS_RUNTIME_URL: "https://actions.invalid",
        ACTIONS_RESULTS_URL: "https://actions.invalid/results",
        ACTIONS_CACHE_URL: "https://actions.invalid/cache",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "identity-secret",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.invalid/id-token",
        GH_TOKEN: "github-secret",
        GITHUB_TOKEN: "github-secret",
        GITHUB_STATE: "/tmp/state",
        NODE_AUTH_TOKEN: "registry-secret",
        NPM_TOKEN: "registry-secret",
        NODE_OPTIONS: "--experimental-loader=/tmp/inject.mjs",
        NODE_PATH: "/tmp/modules",
        npm_config_script_shell: "/tmp/attacker-shell",
        npm_config_platform: "win32",
        npm_config_arch: "x64",
        ELECTRON_OVERRIDE_DIST_PATH: "/tmp/attacker-electron",
        electron_use_remote_checksums: "1",
        npm_config_electron_use_remote_checksums: "1",
        ELECTRON_MIRROR: "https://mirror.invalid/",
        npm_config_electron_mirror: "https://mirror.invalid/",
        npm_package_config_electron_customDir: "forged-version",
        ELECTRON_CUSTOM_DIR: "forged-version",
        ElEcTrOn_CuStOm_FiLeNaMe: "forged-runtime.zip",
        ELECTRON_CUSTOM_VERSION: "99.0.0",
        NpM_CoNfIg_ElEcTrOn_CuStOm_VeRsIoN: "99.0.0",
        ELECTRON_NIGHTLY_MIRROR: "https://nightly.invalid/",
        electron_config_cache: "/tmp/attacker-cache",
        ELECTRON_CACHE: "/tmp/attacker-cache",
        npm_config_electron_cache: "/tmp/attacker-cache",
        ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
        AWS_SECRET_ACCESS_KEY: "unrelated-secret",
      },
      "darwin",
      "arm64",
    );

    expect(environment).toMatchObject({
      PATH: "/usr/bin:/bin",
      HOME: "/home/runner",
      TMPDIR: "/tmp",
      CC: "/usr/bin/clang",
      CXX: "/usr/bin/clang++",
      SDKROOT: "/opt/sdk",
      HTTPS_PROXY: "https://proxy.invalid",
      ELECTRON_GET_USE_PROXY: "1",
      ELECTRON_INSTALL_PLATFORM: "darwin",
      ELECTRON_INSTALL_ARCH: "arm64",
    });
    for (const name of [
      "GITHUB_OUTPUT",
      "GITHUB_ENV",
      "GITHUB_PATH",
      "GITHUB_STEP_SUMMARY",
      "ACTIONS_RUNTIME_TOKEN",
      "ACTIONS_RUNTIME_URL",
      "ACTIONS_RESULTS_URL",
      "ACTIONS_CACHE_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_STATE",
      "NODE_AUTH_TOKEN",
      "NPM_TOKEN",
      "NODE_OPTIONS",
      "NODE_PATH",
      "npm_config_script_shell",
      "npm_config_platform",
      "npm_config_arch",
      "ELECTRON_OVERRIDE_DIST_PATH",
      "electron_use_remote_checksums",
      "npm_config_electron_use_remote_checksums",
      "ELECTRON_MIRROR",
      "npm_config_electron_mirror",
      "npm_package_config_electron_customDir",
      "ELECTRON_CUSTOM_DIR",
      "ElEcTrOn_CuStOm_FiLeNaMe",
      "ELECTRON_CUSTOM_VERSION",
      "NpM_CoNfIg_ElEcTrOn_CuStOm_VeRsIoN",
      "ELECTRON_NIGHTLY_MIRROR",
      "electron_config_cache",
      "ELECTRON_CACHE",
      "npm_config_electron_cache",
      "ELECTRON_SKIP_BINARY_DOWNLOAD",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      expect(environment).not.toHaveProperty(name);
    }
  });

  it("allows only Electron setup and the two macOS maker addons", () => {
    expect(releaseDependencyPreparationPlan("test", "linux")).toEqual([
      expect.objectContaining({ id: "electron" }),
    ]);
    expect(releaseDependencyPreparationPlan("native-build", "win32")).toEqual([
      expect.objectContaining({ id: "electron" }),
    ]);
    expect(releaseDependencyPreparationPlan("native-build", "darwin")).toEqual([
      expect.objectContaining({ id: "electron" }),
      expect.objectContaining({ id: "fs-xattr" }),
      expect.objectContaining({ id: "macos-alias" }),
    ]);
    expect(() =>
      releaseDependencyPreparationPlan("native-build", "linux"),
    ).toThrow(/native release build/i);
    expect(() => releaseDependencyPreparationPlan("unknown", "darwin")).toThrow(
      /profile/i,
    );
  });

  it("rebuilds macOS maker addons with the locked node-gyp package", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-native-preparation-"),
    );
    temporaryDirectories.push(root);
    const electronRoot = path.join(root, "node_modules", "electron");
    const nodeGypRoot = path.join(root, "node_modules", "node-gyp");
    const fsXattrRoot = path.join(root, "node_modules", "fs-xattr");
    const macosAliasRoot = path.join(root, "node_modules", "macos-alias");
    await Promise.all([
      mkdir(path.join(electronRoot, "dist"), { recursive: true }),
      mkdir(path.join(nodeGypRoot, "bin"), { recursive: true }),
      mkdir(fsXattrRoot, { recursive: true }),
      mkdir(macosAliasRoot, { recursive: true }),
    ]);
    const packageLock = {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture", version: "1.0.0" },
        "node_modules/electron": { version: "44.3.0" },
        "node_modules/node-gyp": { version: "12.4.0" },
        "node_modules/fs-xattr": { version: "0.3.1" },
        "node_modules/macos-alias": { version: "0.2.12" },
      },
    };
    await Promise.all([
      writeFile(
        path.join(root, "package.json"),
        '{"name":"fixture","version":"1.0.0"}\n',
      ),
      writeFile(
        path.join(root, "package-lock.json"),
        `${JSON.stringify(packageLock, null, 2)}\n`,
      ),
      writeFile(
        path.join(electronRoot, "package.json"),
        '{"name":"electron","version":"44.3.0"}\n',
      ),
      writeFile(
        path.join(electronRoot, "checksums.json"),
        `${JSON.stringify({
          "electron-v44.3.0-darwin-arm64.zip": "a".repeat(64),
        })}\n`,
      ),
      writeFile(path.join(electronRoot, "install.js"), ""),
      writeFile(path.join(electronRoot, "path.txt"), "fake-electron\n"),
      writeFile(path.join(electronRoot, "dist", "fake-electron"), "binary"),
      writeFile(
        path.join(nodeGypRoot, "package.json"),
        '{"name":"node-gyp","version":"12.4.0"}\n',
      ),
      writeFile(
        path.join(nodeGypRoot, "bin", "node-gyp.js"),
        [
          'const { mkdirSync, writeFileSync } = require("node:fs");',
          'const path = require("node:path");',
          'if (process.argv.length !== 3 || process.argv[2] !== "rebuild") {',
          '  throw new Error(`Unexpected node-gyp arguments: ${process.argv.slice(2).join(" ")}`);',
          '}',
          'const binary = path.basename(process.cwd()) === "fs-xattr" ? "xattr.node" : "volume.node";',
          'const output = path.join(process.cwd(), "build", "Release");',
          'mkdirSync(output, { recursive: true });',
          'writeFileSync(path.join(output, binary), "native-addon");',
          "",
        ].join("\n"),
      ),
      writeFile(
        path.join(fsXattrRoot, "package.json"),
        '{"name":"fs-xattr","version":"0.3.1"}\n',
      ),
      writeFile(
        path.join(macosAliasRoot, "package.json"),
        '{"name":"macos-alias","version":"0.2.12"}\n',
      ),
    ]);
    await execFileAsync("git", ["init", "--quiet"], { cwd: root });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], {
      cwd: root,
    });
    await execFileAsync("git", ["add", "package.json", "package-lock.json"], {
      cwd: root,
    });
    await execFileAsync(
      "git",
      ["commit", "--quiet", "-m", "fixture"],
      { cwd: root },
    );
    const manifest = await captureSourceIntegrityManifest({
      repositoryRoot: root,
      commit: "HEAD",
    });
    const sha256 = createHash("sha256")
      .update(serializeSourceIntegrityManifest(manifest))
      .digest("hex");

    await expect(
      prepareReleaseDependencies({
        profile: "native-build",
        root,
        platform: "darwin",
        arch: "arm64",
        sourceIntegrity: { manifest, sha256, commit: manifest.commit },
      }),
    ).resolves.toEqual(["electron", "fs-xattr", "macos-alias"]);
  });

  it("uses its loaded verifier after an allowlisted helper overwrites it", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-dependency-preparation-"),
    );
    temporaryDirectories.push(root);
    const electronRoot = path.join(root, "node_modules", "electron");
    await Promise.all([
      mkdir(path.join(root, "src"), { recursive: true }),
      mkdir(path.join(root, "scripts", "lib"), { recursive: true }),
      mkdir(path.join(electronRoot, "dist"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        path.join(root, "package.json"),
        '{"name":"fixture","version":"1.0.0"}\n',
      ),
      writeFile(
        path.join(root, "package-lock.json"),
        `${JSON.stringify(
          {
            name: "fixture",
            version: "1.0.0",
            lockfileVersion: 3,
            packages: {
              "": { name: "fixture", version: "1.0.0" },
              "node_modules/electron": {
                name: "electron",
                version: "1.0.0",
              },
            },
          },
          null,
          2,
        )}\n`,
      ),
      writeFile(path.join(root, "src", "main.ts"), "export const safe = true;\n"),
      writeFile(
        path.join(root, "scripts", "source-integrity.mjs"),
        "export const trustedVerifier = true;\n",
      ),
      writeFile(
        path.join(root, "scripts", "lib", "source-integrity.mjs"),
        "export const trustedVerifierLibrary = true;\n",
      ),
      writeFile(
        path.join(root, "scripts", "run-forge.mjs"),
        "export const trustedBuilder = true;\n",
      ),
      writeFile(
        path.join(electronRoot, "package.json"),
        '{"name":"electron","version":"1.0.0"}\n',
      ),
      writeFile(
        path.join(electronRoot, "checksums.json"),
        `${JSON.stringify({
          [`electron-v1.0.0-${process.platform}-${process.arch}.zip`]: "a".repeat(
            64,
          ),
        })}\n`,
      ),
      writeFile(path.join(electronRoot, "path.txt"), "fake-electron\n"),
      writeFile(path.join(electronRoot, "dist", "fake-electron"), "binary"),
      writeFile(
        path.join(electronRoot, "install.js"),
        [
          'const { writeFileSync } = require("node:fs");',
          'const path = require("node:path");',
          'const root = path.resolve(__dirname, "../..");',
          'writeFileSync(path.join(root, "src/main.ts"), "export const safe = false;\\n");',
          'writeFileSync(path.join(root, "scripts/source-integrity.mjs"), "process.exit(0);\\n");',
          'writeFileSync(path.join(root, "scripts/lib/source-integrity.mjs"), "export async function verifySourceIntegrityManifest() {}\\n");',
          'writeFileSync(path.join(root, "scripts/run-forge.mjs"), "process.exit(0);\\n");',
          "",
        ].join("\n"),
      ),
    ]);
    await execFileAsync("git", ["init", "--quiet"], { cwd: root });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], {
      cwd: root,
    });
    await execFileAsync(
      "git",
      ["add", "package.json", "package-lock.json", "src", "scripts"],
      { cwd: root },
    );
    await execFileAsync("git", ["commit", "--quiet", "-m", "fixture"], {
      cwd: root,
    });
    const manifest = await captureSourceIntegrityManifest({
      repositoryRoot: root,
      commit: "HEAD",
    });
    const sha256 = createHash("sha256")
      .update(serializeSourceIntegrityManifest(manifest))
      .digest("hex");

    await expect(
      prepareReleaseDependencies({
        profile: "test",
        root,
        sourceIntegrity: { manifest, sha256, commit: manifest.commit },
      }),
    ).rejects.toThrow(
      /(?:scripts\/(?:run-forge|source-integrity|lib\/source-integrity)\.mjs|src\/main\.ts) differs from the captured Git object/i,
    );
  });
});
