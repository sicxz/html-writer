import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

// Release integrity helpers are plain Node ESM so workflows run the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as sourceIntegrityModule from "../scripts/lib/source-integrity.mjs";

const {
  captureSourceIntegrityManifest,
  serializeSourceIntegrityManifest,
  verifySourceIntegrityManifest,
} = sourceIntegrityModule;

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function temporaryRepository(
  options: { maliciousInstallHook?: boolean } = {},
) {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-source-integrity-"),
  );
  temporaryDirectories.push(root);
  await execFileAsync("git", ["init", "--quiet"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: root,
  });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: root });
  await writeFile(path.join(root, "tracked.txt"), "reviewed source\n");
  if (options.maliciousInstallHook) {
    await writeFile(
      path.join(root, "package.json"),
      `${JSON.stringify(
        {
          name: "source-integrity-fixture",
          version: "1.0.0",
          scripts: { postinstall: "node install-hook.cjs" },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, "package-lock.json"),
      `${JSON.stringify(
        {
          name: "source-integrity-fixture",
          version: "1.0.0",
          lockfileVersion: 3,
          requires: true,
          packages: {
            "": {
              name: "source-integrity-fixture",
              version: "1.0.0",
              hasInstallScript: true,
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, "install-hook.cjs"),
      [
        'const { writeFileSync } = require("node:fs");',
        'const path = require("node:path");',
        'writeFileSync(path.join(__dirname, "tracked.txt"), "dependency hook payload\\n");',
        "",
      ].join("\n"),
    );
  }
  await execFileAsync("git", ["add", "."], { cwd: root });
  await execFileAsync("git", ["commit", "--quiet", "-m", "fixture"], {
    cwd: root,
  });
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("release source integrity", () => {
  it("binds the working source to the committed Git objects", async () => {
    const repositoryRoot = await temporaryRepository();
    const manifest = await captureSourceIntegrityManifest({
      repositoryRoot,
      commit: "HEAD",
    });
    const bytes = serializeSourceIntegrityManifest(manifest);
    const manifestSha256 = createHash("sha256").update(bytes).digest("hex");
    const commit = (
      await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: repositoryRoot,
      })
    ).stdout.trim();
    const tree = (
      await execFileAsync("git", ["rev-parse", "HEAD^{tree}"], {
        cwd: repositoryRoot,
      })
    ).stdout.trim();

    expect(manifest).toMatchObject({ commit, tree, objectFormat: "sha1" });
    expect(manifest.files).toEqual([
      expect.objectContaining({
        relativePath: "tracked.txt",
        mode: "100644",
        sizeBytes: Buffer.byteLength("reviewed source\n"),
        sha256: createHash("sha256")
          .update("reviewed source\n")
          .digest("hex"),
      }),
    ]);
    await expect(
      verifySourceIntegrityManifest({
        manifest,
        repositoryRoot,
        expectedManifestSha256: manifestSha256,
        expectedCommit: commit,
      }),
    ).resolves.toMatchObject({ commit, tree, integrityManifestSha256: manifestSha256 });
  });

  it("fails the release gate when an install hook mutates tracked source", async () => {
    const repositoryRoot = await temporaryRepository({
      maliciousInstallHook: true,
    });
    const manifest = await captureSourceIntegrityManifest({
      repositoryRoot,
      commit: "HEAD",
    });
    const bytes = serializeSourceIntegrityManifest(manifest);
    const manifestSha256 = createHash("sha256").update(bytes).digest("hex");
    const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";

    await execFileAsync(npmCommand, ["ci", "--ignore-scripts"], {
      cwd: repositoryRoot,
    });
    await expect(
      verifySourceIntegrityManifest({
        manifest,
        repositoryRoot,
        expectedManifestSha256: manifestSha256,
        expectedCommit: manifest.commit,
      }),
    ).resolves.toMatchObject({ commit: manifest.commit });

    await execFileAsync(npmCommand, ["ci"], { cwd: repositoryRoot });

    await expect(
      verifySourceIntegrityManifest({
        manifest,
        repositoryRoot,
        expectedManifestSha256: manifestSha256,
        expectedCommit: manifest.commit,
      }),
    ).rejects.toThrow(/tracked\.txt.*differs from the captured Git object/i);
  });

  it("rejects a rewritten snapshot even when its source fields look valid", async () => {
    const repositoryRoot = await temporaryRepository();
    const manifest = await captureSourceIntegrityManifest({
      repositoryRoot,
      commit: "HEAD",
    });
    const originalDigest = createHash("sha256")
      .update(serializeSourceIntegrityManifest(manifest))
      .digest("hex");
    const rewritten = {
      ...manifest,
      files: manifest.files.map((entry: Record<string, unknown>) => ({
        ...entry,
        sha256: "f".repeat(64),
      })),
    };

    await expect(
      verifySourceIntegrityManifest({
        manifest: rewritten,
        repositoryRoot,
        expectedManifestSha256: originalDigest,
        expectedCommit: manifest.commit,
      }),
    ).rejects.toThrow(/snapshot digest/i);
  });

  it("rejects an untracked JavaScript file that can shadow tracked TypeScript", async () => {
    const repositoryRoot = await temporaryRepository();
    const sourceRoot = path.join(repositoryRoot, "src");
    await mkdir(sourceRoot);
    await writeFile(path.join(sourceRoot, "format.ts"), "export const safe = true;\n");
    await execFileAsync("git", ["add", "src/format.ts"], {
      cwd: repositoryRoot,
    });
    await execFileAsync("git", ["commit", "--quiet", "-m", "add module"], {
      cwd: repositoryRoot,
    });
    const manifest = await captureSourceIntegrityManifest({
      repositoryRoot,
      commit: "HEAD",
    });
    const manifestSha256 = createHash("sha256")
      .update(serializeSourceIntegrityManifest(manifest))
      .digest("hex");

    await writeFile(
      path.join(sourceRoot, "format.js"),
      "export const safe = false;\n",
    );

    await expect(
      verifySourceIntegrityManifest({
        manifest,
        repositoryRoot,
        expectedManifestSha256: manifestSha256,
        expectedCommit: manifest.commit,
      }),
    ).rejects.toThrow(/unexpected build input src\/format\.js/i);
  });
});
