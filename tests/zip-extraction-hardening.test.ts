import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

// Release helpers are ordinary Node ESM so native smoke and tests execute the
// same archive verifier.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import { verifyReleaseZip } from "../scripts/lib/artifact-finalizer.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import { prepareReleaseArtifact } from "../scripts/lib/smoke-package.mjs";
import { createStoredZip, crc32 } from "./zip-fixture";

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-hostile-zip-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

async function expectMissing(candidate: string): Promise<void> {
  await expect(access(candidate)).rejects.toMatchObject({ code: "ENOENT" });
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

describe("release ZIP parser differentials", () => {
  it("rejects a local filename that disagrees with its safe central name", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "name-disagreement.zip");
    await writeFile(
      archive,
      createStoredZip([
        {
          centralName: "HTML Writer.app/Contents/Resources/payload.txt",
          localName: "../escaped-local-header.txt",
          data: "payload",
        },
      ]),
    );

    await expect(
      verifyReleaseZip(archive, { platform: "darwin" }),
    ).rejects.toThrow(/local.*filename.*central|central.*filename.*local/i);
    await expectMissing(path.join(root, "escaped-local-header.txt"));
  });

  it("rejects an escaping symlink before a later entry can traverse it", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "symlink-before-child.zip");
    await writeFile(
      archive,
      createStoredZip([
        { centralName: "HTML Writer.app/" },
        {
          centralName: "HTML Writer.app/link",
          data: "../../escaped-directory",
          unixMode: 0o120777,
        },
        {
          centralName: "HTML Writer.app/link/payload.txt",
          data: "payload",
        },
      ]),
    );

    await expect(
      verifyReleaseZip(archive, { platform: "darwin" }),
    ).rejects.toThrow(/symbolic link/i);
    await expectMissing(path.join(root, "escaped-directory", "payload.txt"));
  });

  it("rejects a child entry beneath a contained symlink", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "contained-symlink-before-child.zip");
    await writeFile(
      archive,
      createStoredZip([
        { centralName: "HTML Writer.app/" },
        {
          centralName: "HTML Writer.app/link",
          data: "target",
          unixMode: 0o120777,
        },
        { centralName: "HTML Writer.app/target/" },
        {
          centralName: "HTML Writer.app/link/payload.txt",
          data: "payload",
        },
      ]),
    );

    await expect(
      verifyReleaseZip(archive, { platform: "darwin" }),
    ).rejects.toThrow(/entry beneath symbolic link/i);
  });

  it("rejects local CRC and sizes that disagree with the central directory", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "size-disagreement.zip");
    const unsafeTarget = Buffer.from("../../escaped");
    await writeFile(
      archive,
      createStoredZip([
        {
          centralName: "HTML Writer.app/link",
          data: unsafeTarget,
          unixMode: 0o120777,
          centralCrc32: crc32(unsafeTarget.subarray(0, 1)),
          centralCompressedSize: 1,
          centralUncompressedSize: 1,
        },
      ]),
    );

    await expect(
      verifyReleaseZip(archive, { platform: "darwin" }),
    ).rejects.toThrow(/CRC or size metadata disagrees/i);
  });

  it("fails closed for symbolic links that use data descriptors", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "symlink-data-descriptor.zip");
    await writeFile(
      archive,
      createStoredZip([
        {
          centralName: "HTML Writer.app/link",
          data: "target",
          unixMode: 0o120777,
          localFlags: 0x0808,
          centralFlags: 0x0808,
          localCrc32: 0,
          localCompressedSize: 0,
          localUncompressedSize: 0,
        },
      ]),
    );

    await expect(
      verifyReleaseZip(archive, { platform: "darwin" }),
    ).rejects.toThrow(/symbolic link.*data descriptor/i);
  });

  it("fails closed for ZIP64 entry sentinels", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "zip64-entry.zip");
    await writeFile(
      archive,
      createStoredZip([
        {
          centralName: "HTML Writer.app/payload",
          centralCompressedSize: 0xffffffff,
        },
      ]),
    );

    await expect(
      verifyReleaseZip(archive, { platform: "darwin" }),
    ).rejects.toThrow(/ZIP64/i);
  });
});

const describeMacExtraction = process.platform === "darwin" ? describe : describe.skip;

describeMacExtraction("native macOS ZIP extraction boundary", () => {
  it.each([
    {
      name: "central/local filename disagreement",
      expectedError: /local.*filename.*central|central.*filename.*local/i,
      entries: [
        {
          centralName: "HTML Writer.app/Contents/Resources/payload.txt",
          localName: "../escaped-local-header.txt",
          data: "payload",
        },
      ],
      escapedRelativePath: "escaped-local-header.txt",
      prepareOutside: false,
    },
    {
      name: "symlink-before-child traversal",
      expectedError: /symbolic link/i,
      entries: [
        { centralName: "HTML Writer.app/" },
        {
          centralName: "HTML Writer.app/link",
          data: "../../escaped-directory",
          unixMode: 0o120777,
        },
        {
          centralName: "HTML Writer.app/link/payload.txt",
          data: "payload",
        },
      ],
      escapedRelativePath: "escaped-directory/payload.txt",
      prepareOutside: true,
    },
  ])("rejects $name before native extraction writes outside its root", async ({
    expectedError,
    entries,
    escapedRelativePath,
    prepareOutside,
  }) => {
    const root = await makeTemporaryDirectory();
    const privateRoot = path.join(root, "private");
    const archive = path.join(root, "hostile.zip");
    await mkdir(privateRoot);
    if (prepareOutside) {
      await mkdir(path.join(privateRoot, "escaped-directory"));
    }
    await writeFile(archive, createStoredZip(entries));

    await expect(
      prepareReleaseArtifact({
        artifact: { kind: "zip", path: archive },
        target: { id: "darwin-arm64", platform: "darwin", arch: "arm64" },
        manifest: {
          product: { name: "HTML Writer", executableName: "HTML Writer" },
        },
        temporaryRoot: privateRoot,
      }),
    ).rejects.toThrow(expectedError);

    await expectMissing(path.join(privateRoot, "zip"));
    await expectMissing(path.join(privateRoot, escapedRelativePath));
  });

  it("rejects a local/central symlink-size differential before ditto runs", async () => {
    const root = await makeTemporaryDirectory();
    const privateRoot = path.join(root, "private");
    const archive = path.join(root, "unsafe-local-symlink.zip");
    const unsafeTarget = Buffer.from("../../escaped");
    await mkdir(privateRoot);
    await writeFile(
      archive,
      createStoredZip([
        { centralName: "HTML Writer.app/" },
        {
          centralName: "HTML Writer.app/link",
          data: unsafeTarget,
          unixMode: 0o120777,
          centralCrc32: crc32(unsafeTarget.subarray(0, 1)),
          centralCompressedSize: 1,
          centralUncompressedSize: 1,
        },
      ]),
    );

    await expect(
      prepareReleaseArtifact({
        artifact: { kind: "zip", path: archive },
        target: { id: "darwin-arm64", platform: "darwin", arch: "arm64" },
        manifest: {
          product: { name: "HTML Writer", executableName: "HTML Writer" },
        },
        temporaryRoot: privateRoot,
      }),
    ).rejects.toThrow(/CRC or size metadata disagrees/i);

    await expectMissing(path.join(privateRoot, "zip"));
    await expectMissing(path.join(root, "escaped"));
  });
});
