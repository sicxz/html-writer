import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

// These release helpers are ordinary Node ESM so CI, Forge, and tests execute
// the same code instead of maintaining a TypeScript-only copy.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseManifestModule from "../scripts/lib/release-manifest.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as artifactFinalizerModule from "../scripts/lib/artifact-finalizer.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releasePreflightModule from "../scripts/release-preflight.mjs";

const {
  canonicalArtifactName,
  loadReleaseManifest,
  validateReleaseManifest,
} = releaseManifestModule;
const { containsForbiddenArchivePath, finalizeReleaseArtifacts, verifyReleaseZip } =
  artifactFinalizerModule;
const { runReleasePreflight, validateChangelogVersion } = releasePreflightModule;

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "html-writer-release-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

describe("release manifest", () => {
  it("defines each supported native target and canonical public artifact", async () => {
    const manifest = await loadReleaseManifest();

    expect(manifest.product.applicationId).toBe("io.github.sicxz.htmlwriter");
    expect(manifest.product.version).toBe("0.2.0-beta.1");
    expect(manifest.targets.map((target: { id: string }) => target.id)).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "win32-x64",
    ]);
    expect(
      manifest.targets.flatMap(
        (target: { artifacts: Array<{ fileName: string }> }) =>
          target.artifacts.map((artifact) => artifact.fileName),
      ),
    ).toEqual([
      "HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg",
      "HTML-Writer-0.2.0-beta.1-macOS-arm64.zip",
      "HTML-Writer-0.2.0-beta.1-macOS-x64.dmg",
      "HTML-Writer-0.2.0-beta.1-macOS-x64.zip",
      "HTML-Writer-0.2.0-beta.1-Windows-x64-Setup.exe",
      "HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip",
    ]);
  });

  it("derives an artifact name only from validated release metadata", async () => {
    const manifest = await loadReleaseManifest();

    expect(canonicalArtifactName(manifest, "win32-x64", "squirrel")).toBe(
      "HTML-Writer-0.2.0-beta.1-Windows-x64-Setup.exe",
    );
    expect(() =>
      canonicalArtifactName(manifest, "win32-x64", "dmg"),
    ).toThrow(/does not define artifact kind dmg/i);
  });

  it("rejects traversal and duplicate public artifact names", async () => {
    const traversalManifest = structuredClone(await loadReleaseManifest());
    traversalManifest.requiredResources[0].path = "../LICENSE";
    expect(() => validateReleaseManifest(traversalManifest)).toThrow(
      /relative path/i,
    );

    const duplicateManifest = structuredClone(await loadReleaseManifest());
    duplicateManifest.targets[1].artifacts[0].fileName =
      duplicateManifest.targets[0].artifacts[0].fileName;
    expect(() => validateReleaseManifest(duplicateManifest)).toThrow(
      /canonical name|duplicated/i,
    );
  });
});

describe("release artifact finalizer", () => {
  it.each([
    "__MACOSX/._HTML Writer.app",
    "HTML Writer.app/Contents/Resources/._app.asar",
    "HTML Writer.app/Contents/.DS_Store",
  ])("recognizes forbidden archive path %s", (entry) => {
    expect(containsForbiddenArchivePath(entry)).toBe(true);
  });

  it("reads only the ZIP central directory when checking archive entries", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "large-prefix.zip");
    const fileName = "HTML Writer.app/Contents/Resources/app.asar";
    const localPayload = Buffer.alloc(2 * 1024 * 1024, 0x61);
    const centralDirectory = Buffer.alloc(46 + Buffer.byteLength(fileName));
    centralDirectory.writeUInt32LE(0x02014b50, 0);
    centralDirectory.writeUInt16LE(Buffer.byteLength(fileName), 28);
    centralDirectory.writeUInt32LE(localPayload.length, 42);
    centralDirectory.write(fileName, 46, "utf8");
    const endOfCentralDirectory = Buffer.alloc(22);
    endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
    endOfCentralDirectory.writeUInt16LE(1, 8);
    endOfCentralDirectory.writeUInt16LE(1, 10);
    endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
    endOfCentralDirectory.writeUInt32LE(localPayload.length, 16);
    await writeFile(
      archive,
      Buffer.concat([localPayload, centralDirectory, endOfCentralDirectory]),
    );

    await expect(verifyReleaseZip(archive)).resolves.toEqual([fileName]);
    expect((await stat(archive)).size).toBeGreaterThan(centralDirectory.length);
  });

  it("replaces only the current target output and never carries a stale artifact", async () => {
    const manifest = await loadReleaseManifest();
    const root = await makeTemporaryDirectory();
    const source = path.join(root, "maker-output");
    const destination = path.join(root, "release");
    await writeFile(source, "new installer");
    await writeFile(path.join(root, "unrelated-output"), "keep me");

    const first = await finalizeReleaseArtifacts({
      manifest,
      targetId: "win32-x64",
      artifacts: [{ kind: "squirrel", path: source }],
      destinationRoot: destination,
      allowIncomplete: true,
    });
    await writeFile(path.join(destination, "win32-x64", "stale.exe"), "stale");
    const second = await finalizeReleaseArtifacts({
      manifest,
      targetId: "win32-x64",
      artifacts: [{ kind: "squirrel", path: source }],
      destinationRoot: destination,
      allowIncomplete: true,
    });

    expect(first).toEqual(second);
    await expect(
      readFile(path.join(destination, "win32-x64", "stale.exe")),
    ).rejects.toThrow();
    await expect(readFile(path.join(root, "unrelated-output"), "utf8")).resolves.toBe(
      "keep me",
    );
    await expect(readFile(second[0], "utf8")).resolves.toBe("new installer");
  });
});

describe("release preflight", () => {
  it("requires one exact release-version changelog heading", () => {
    expect(
      validateChangelogVersion(
        "# Changes\n\n## 0.2.0-beta.1 — 2026-09-12\n\nReady.\n",
        "0.2.0-beta.1",
      ),
    ).toEqual({ version: "0.2.0-beta.1", line: 3 });
    expect(() =>
      validateChangelogVersion(
        "## 0.2.0-beta.10\n\n## v0.2.0-beta.1\n",
        "0.2.0-beta.1",
      ),
    ).toThrow(/Found 0/i);
    expect(() =>
      validateChangelogVersion(
        "## 0.2.0-beta.1\n\n## 0.2.0-beta.1 — 2026-09-12\n",
        "0.2.0-beta.1",
      ),
    ).toThrow(/Found 2/i);
  });

  it("ignores changelog-looking text inside fenced examples", () => {
    expect(
      validateChangelogVersion(
        "```md\n## 0.2.0-beta.1\n```\n\n## 0.2.0-beta.1\n",
        "0.2.0-beta.1",
      ),
    ).toEqual({ version: "0.2.0-beta.1", line: 5 });
  });

  it("passes the repository changelog through full preflight", async () => {
    await expect(runReleasePreflight()).resolves.toMatchObject({
      version: "0.2.0-beta.1",
      changelogLine: expect.any(Number),
    });
  });
});
