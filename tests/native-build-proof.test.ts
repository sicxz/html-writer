import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";

// Native build-proof helpers are plain Node ESM so CI runs the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as nativeBuildProofModule from "../scripts/lib/native-build-proof.mjs";

const {
  assertNativeApplicationTree,
  captureNativeApplicationTree,
  createNativeBuildProof,
  createNativeTreeManifestRecord,
  loadNativeBuildProofFiles,
  nativeTreeManifestFileName,
  serializeNativeApplicationTree,
  serializeNativeBuildProof,
} = nativeBuildProofModule;

const temporaryDirectories: string[] = [];
const product = {
  name: "HTML Writer",
  executableName: "HTML Writer",
  applicationId: "io.github.sicxz.htmlwriter",
  version: "0.2.0-beta.1",
};
const source = {
  commit: "c".repeat(40),
  tree: "d".repeat(40),
  integrityManifestFileName: "win32-x64.source-integrity.json",
  integrityManifestSizeBytes: 123,
  integrityManifestSha256: "e".repeat(64),
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("native packaged-application tree proof", () => {
  it("rejects substituted runtime bytes and added extensionless payloads", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-native-tree-win-"),
    );
    temporaryDirectories.push(root);
    await mkdir(path.join(root, "resources"), { recursive: true });
    await Promise.all([
      writeFile(path.join(root, "HTML Writer.exe"), "portable executable"),
      writeFile(path.join(root, "electron.dll"), "trusted electron runtime"),
      writeFile(path.join(root, "resources", "app.asar"), "trusted asar"),
    ]);
    const target = { id: "win32-x64", platform: "win32", arch: "x64" };
    const proof = await captureNativeApplicationTree({
      applicationRoot: root,
      target,
      product,
    });

    expect(
      proof.entries
        .filter((entry: { type: string }) => entry.type === "file")
        .every((entry: { mode: null }) => entry.mode === null),
    ).toBe(true);
    await expect(
      assertNativeApplicationTree({
        applicationRoot: root,
        target,
        product,
        expected: proof,
      }),
    ).resolves.toBeUndefined();

    await writeFile(path.join(root, "electron.dll"), "forged electron runtime");
    await expect(
      assertNativeApplicationTree({
        applicationRoot: root,
        target,
        product,
        expected: proof,
      }),
    ).rejects.toThrow(/native application tree differs/i);

    await writeFile(path.join(root, "electron.dll"), "trusted electron runtime");
    await writeFile(path.join(root, "extensionless-loader"), "malicious code");
    await expect(
      assertNativeApplicationTree({
        applicationRoot: root,
        target,
        product,
        expected: proof,
      }),
    ).rejects.toThrow(/native application tree differs/i);
  });

  it("binds macOS file modes and symbolic-link targets", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-native-tree-mac-"),
    );
    temporaryDirectories.push(root);
    const applicationRoot = path.join(root, "HTML Writer.app");
    const frameworkExecutable = path.join(
      applicationRoot,
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
      "A",
      "Electron Framework",
    );
    await Promise.all([
      mkdir(path.join(applicationRoot, "Contents", "MacOS"), {
        recursive: true,
      }),
      mkdir(path.dirname(frameworkExecutable), { recursive: true }),
    ]);
    const executable = path.join(
      applicationRoot,
      "Contents",
      "MacOS",
      "HTML Writer",
    );
    const alternate = path.join(
      applicationRoot,
      "Contents",
      "MacOS",
      "alternate",
    );
    await Promise.all([
      writeFile(executable, "runtime"),
      writeFile(alternate, "alternate"),
      writeFile(frameworkExecutable, "trusted electron framework"),
    ]);
    await chmod(executable, 0o755);
    await chmod(frameworkExecutable, 0o755);
    await chmod(alternate, 0o644);
    await chmod(applicationRoot, 0o750);
    const linkPath = path.join(applicationRoot, "Contents", "current-runtime");
    await symlink("MacOS/HTML Writer", linkPath);
    const target = { id: "darwin-arm64", platform: "darwin", arch: "arm64" };
    const proof = await captureNativeApplicationTree({
      applicationRoot,
      target,
      product,
    });

    expect(
      proof.entries.find(
        (entry: { relativePath: string }) =>
          entry.relativePath === "Contents/MacOS/HTML Writer",
      )?.mode,
    ).toBe(0o755);
    expect(
      proof.entries.find(
        (entry: { relativePath: string }) =>
          entry.relativePath === "Contents/current-runtime",
      ),
    ).toMatchObject({ type: "symlink", target: "MacOS/HTML Writer" });
    expect(proof.applicationRootMode).toBe(0o750);

    await chmod(applicationRoot, 0o755);
    await expect(
      assertNativeApplicationTree({
        applicationRoot,
        target,
        product,
        expected: proof,
      }),
    ).rejects.toThrow(/native application tree differs/i);
    await chmod(applicationRoot, 0o750);

    await writeFile(frameworkExecutable, "forged electron framework");
    await expect(
      assertNativeApplicationTree({
        applicationRoot,
        target,
        product,
        expected: proof,
      }),
    ).rejects.toThrow(/native application tree differs/i);
    await writeFile(frameworkExecutable, "trusted electron framework");
    await chmod(frameworkExecutable, 0o755);

    await chmod(executable, 0o644);
    await expect(
      assertNativeApplicationTree({
        applicationRoot,
        target,
        product,
        expected: proof,
      }),
    ).rejects.toThrow(/native application tree differs/i);

    await chmod(executable, 0o755);
    await unlink(linkPath);
    await symlink("MacOS/alternate", linkPath);
    await expect(
      assertNativeApplicationTree({
        applicationRoot,
        target,
        product,
        expected: proof,
      }),
    ).rejects.toThrow(/native application tree differs/i);
  });
});

describe("external compiler/native proof carrier", () => {
  it("binds canonical sidecar name, bytes, digest, target, and compiler carriers", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-native-proof-files-"),
    );
    temporaryDirectories.push(directory);
    const target = { id: "win32-x64", platform: "win32", arch: "x64" };
    const tree = {
      $schema:
        "https://raw.githubusercontent.com/sicxz/html-writer/v0.2.0-beta.1/config/native-application-tree.schema.json",
      schemaVersion: 1,
      target,
      product,
      applicationRootName: ".",
      applicationRootMode: null,
      entries: [
        {
          relativePath: "HTML Writer.exe",
          type: "file",
          mode: null,
          sizeBytes: 3,
          sha256: createHash("sha256").update("exe").digest("hex"),
        },
      ],
    };
    const treeBytes = serializeNativeApplicationTree(tree);
    const treeRecord = createNativeTreeManifestRecord(target.id, treeBytes);
    const compiler = {
      schemaVersion: 1,
      assets: [
        {
          relativePath: "main/index.cjs",
          sizeBytes: 2,
          sha256: "a".repeat(64),
        },
      ],
      carriers: [
        {
          relativePath: `main/html-writer-compilation-proof-${"b".repeat(64)}.json`,
          sizeBytes: 3,
          sha256: "b".repeat(64),
        },
      ],
    };
    const buildProof = createNativeBuildProof({
      target,
      source,
      compiler,
      treeRecord,
    });
    const buildProofBytes = serializeNativeBuildProof(buildProof);
    const buildProofPath = path.join(directory, `${target.id}.json`);
    const treePath = path.join(directory, nativeTreeManifestFileName(target.id));
    await Promise.all([
      writeFile(buildProofPath, buildProofBytes),
      writeFile(treePath, treeBytes),
    ]);
    const [treeSchema, buildProofSchema] = await Promise.all(
      [
        "config/native-application-tree.schema.json",
        "config/native-build-proof.schema.json",
      ].map(async (filePath) =>
        JSON.parse(await readFile(path.resolve(filePath), "utf8")),
      ),
    );
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    expect(
      ajv.validate(treeSchema, tree),
      JSON.stringify(ajv.errors),
    ).toBe(true);
    expect(
      ajv.validate(buildProofSchema, buildProof),
      JSON.stringify(ajv.errors),
    ).toBe(true);
    expect(
      ajv.validate(treeSchema, {
        ...tree,
        target: { id: "win32-x64", platform: "darwin", arch: "x64" },
      }),
    ).toBe(false);
    expect(
      ajv.validate(buildProofSchema, {
        ...buildProof,
        nativeApplicationTree: {
          ...buildProof.nativeApplicationTree,
          fileName: "darwin-x64.native-application-tree.json",
        },
      }),
    ).toBe(false);

    await expect(
      loadNativeBuildProofFiles({
        buildProofPath,
        buildProofSha256: createHash("sha256")
          .update(buildProofBytes)
          .digest("hex"),
        nativeTreePath: treePath,
        nativeTreeSha256: treeRecord.sha256,
        expectedTarget: target,
        expectedProduct: product,
        expectedSourceCommit: source.commit,
        expectedSourceIntegritySha256: source.integrityManifestSha256,
        confinementRoot: directory,
      }),
    ).resolves.toEqual({ buildProof, nativeTreeManifest: tree });

    await expect(
      loadNativeBuildProofFiles({
        buildProofPath,
        buildProofSha256: createHash("sha256")
          .update(buildProofBytes)
          .digest("hex"),
        nativeTreePath: treePath,
        nativeTreeSha256: treeRecord.sha256,
        expectedTarget: target,
        expectedProduct: product,
        expectedSourceCommit: "f".repeat(40),
        confinementRoot: directory,
      }),
    ).rejects.toThrow(/source commit differs/i);

    await expect(
      loadNativeBuildProofFiles({
        buildProofPath,
        buildProofSha256: createHash("sha256")
          .update(buildProofBytes)
          .digest("hex"),
        nativeTreePath: treePath,
        nativeTreeSha256: treeRecord.sha256,
        expectedTarget: target,
        expectedProduct: product,
        expectedSourceCommit: source.commit,
        expectedSourceIntegritySha256: "f".repeat(64),
        confinementRoot: directory,
      }),
    ).rejects.toThrow(/source integrity digest differs/i);

    const confinedDirectory = path.join(directory, "confined");
    await mkdir(confinedDirectory);
    await symlink("..", path.join(confinedDirectory, "escape"), "dir");
    await expect(
      loadNativeBuildProofFiles({
        buildProofPath: path.join(
          confinedDirectory,
          "escape",
          path.basename(buildProofPath),
        ),
        buildProofSha256: createHash("sha256")
          .update(buildProofBytes)
          .digest("hex"),
        nativeTreePath: path.join(
          confinedDirectory,
          "escape",
          path.basename(treePath),
        ),
        nativeTreeSha256: treeRecord.sha256,
        expectedTarget: target,
        expectedProduct: product,
        confinementRoot: confinedDirectory,
      }),
    ).rejects.toThrow(/escapes its confined proof directory/i);

    const renamedTreePath = path.join(directory, "renamed-tree.json");
    await writeFile(renamedTreePath, treeBytes);
    await expect(
      loadNativeBuildProofFiles({
        buildProofPath,
        buildProofSha256: createHash("sha256")
          .update(buildProofBytes)
          .digest("hex"),
        nativeTreePath: renamedTreePath,
        nativeTreeSha256: treeRecord.sha256,
        expectedTarget: target,
        expectedProduct: product,
        confinementRoot: directory,
      }),
    ).rejects.toThrow(/canonical native-tree filename/i);

    const reformattedTree = Buffer.from(JSON.stringify(tree), "utf8");
    await writeFile(treePath, reformattedTree);
    await expect(
      loadNativeBuildProofFiles({
        buildProofPath,
        buildProofSha256: createHash("sha256")
          .update(buildProofBytes)
          .digest("hex"),
        nativeTreePath: treePath,
        nativeTreeSha256: createHash("sha256")
          .update(reformattedTree)
          .digest("hex"),
        expectedTarget: target,
        expectedProduct: product,
        confinementRoot: directory,
      }),
    ).rejects.toThrow(/native-tree digest differs|canonical serialized bytes/i);

    expect(await readFile(buildProofPath)).toEqual(buildProofBytes);
  });
});
