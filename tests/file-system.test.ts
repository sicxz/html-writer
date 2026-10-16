import {
  mkdtemp,
  mkdir,
  open,
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const { linkMock } = vi.hoisted(() => ({
  linkMock: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  linkMock.mockImplementation(actual.link);
  return {
    ...actual,
    link: linkMock,
  };
});

import {
  FileConflictError,
  UnsafePathError,
  atomicWriteFile,
  fileRevision,
  saveWithBackup,
} from "../src/main/file-system";

const roots: string[] = [];

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "html-writer-fs-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("atomicWriteFile", () => {
  it("replaces a file without leaving sibling temporary files", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "document.html");
    await writeFile(target, "before", { mode: 0o640 });

    await atomicWriteFile(target, "after");

    expect(await readFile(target, "utf8")).toBe("after");
    expect((await stat(target)).mode & 0o777).toBe(0o640);
    expect(await readdir(root)).toEqual(["document.html"]);
  });
});

describe("saveWithBackup", () => {
  it("creates a pre-save backup and returns the new revision", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "pages", "document.html");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "before");
    const expectedRevision = await fileRevision(target);

    const revision = await saveWithBackup({
      workspaceRoot: root,
      filePath: target,
      data: "after",
      expectedRevision,
    });

    expect(revision.hash).not.toBe(expectedRevision.hash);
    expect(await readFile(target, "utf8")).toBe("after");
    const backupDir = path.join(root, ".html-writer-backups", "pages", "document.html");
    const backups = await readdir(backupDir);
    expect(backups).toHaveLength(1);
    expect(await readFile(path.join(backupDir, backups[0]!), "utf8")).toBe("before");
  });

  it("rejects an external modification before writing or backing up", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "document.html");
    await writeFile(target, "version one");
    const expectedRevision = await fileRevision(target);
    await writeFile(target, "external version");

    await expect(
      saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: "editor version",
        expectedRevision,
      }),
    ).rejects.toBeInstanceOf(FileConflictError);

    expect(await readFile(target, "utf8")).toBe("external version");
    await expect(readdir(path.join(root, ".html-writer-backups"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects an external modification after staging but before publication", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "document.html");
    await writeFile(target, "version one");
    const expectedRevision = await fileRevision(target);

    await expect(
      saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: "editor version",
        expectedRevision,
        beforePublish: async () => {
          await writeFile(target, "external version");
        },
      }),
    ).rejects.toBeInstanceOf(FileConflictError);

    expect(await readFile(target, "utf8")).toBe("external version");
    expect(
      (await readdir(root)).filter((name) =>
        name.endsWith(".tmp"),
      ),
    ).toEqual([]);
  });

  it("keeps a recoverable copy when an open external writer finishes after publication", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "document.html");
    await writeFile(target, "version one");
    const expectedRevision = await fileRevision(target);
    let externalHandle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      await saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: "editor version",
        expectedRevision,
        beforePublish: async () => {
          // Model an external process that already has the original file object
          // open when HTML Writer atomically replaces its directory entry.
          externalHandle = await open(target, "r+");
        },
      });

      await externalHandle!.truncate(0);
      await externalHandle!.writeFile("late external version");
      await externalHandle!.sync();
    } finally {
      await externalHandle?.close();
    }

    expect(await readFile(target, "utf8")).toBe("editor version");
    const backupDir = path.join(root, ".html-writer-backups", "document.html");
    const backups = await readdir(backupDir);
    expect(backups).toHaveLength(1);
    expect(await readFile(path.join(backupDir, backups[0]!), "utf8")).toBe(
      "late external version",
    );
  });

  it.each([
    "EXDEV",
    "ENOTSUP",
    "EOPNOTSUPP",
    "ENOSYS",
    "EPERM",
    "EACCES",
  ])(
    "copies the verified source into an exclusive backup when hard links fail with %s",
    async (code) => {
      const root = await fixtureRoot();
      const target = path.join(root, "document.html");
      await writeFile(target, "before");
      const expectedRevision = await fileRevision(target);
      linkMock.mockRejectedValueOnce(Object.assign(new Error("link unavailable"), { code }));

      await saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: "after",
        expectedRevision,
      });

      const backupDir = path.join(root, ".html-writer-backups", "document.html");
      const backups = await readdir(backupDir);
      expect(backups).toHaveLength(1);
      const backupPath = path.join(backupDir, backups[0]!);
      expect(await readFile(backupPath, "utf8")).toBe("before");
      expect(await readFile(target, "utf8")).toBe("after");
    },
  );

  it("still rejects a source conflict when the hard-link fallback is needed", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "document.html");
    await writeFile(target, "version one");
    const expectedRevision = await fileRevision(target);
    linkMock.mockImplementationOnce(async () => {
      await writeFile(target, "external version");
      throw Object.assign(new Error("link unavailable"), { code: "EXDEV" });
    });

    await expect(
      saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: "editor version",
        expectedRevision,
      }),
    ).rejects.toBeInstanceOf(FileConflictError);

    expect(await readFile(target, "utf8")).toBe("external version");
  });

  it.each(["EEXIST", "EIO"])(
    "does not copy when hard-link creation fails unexpectedly with %s",
    async (code) => {
      const root = await fixtureRoot();
      const target = path.join(root, "document.html");
      await writeFile(target, "before");
      linkMock.mockRejectedValueOnce(
        Object.assign(new Error("hard-link failure"), { code }),
      );

      await expect(
        saveWithBackup({
          workspaceRoot: root,
          filePath: target,
          data: "after",
        }),
      ).rejects.toThrow(/could not create a recoverable pre-save backup/i);

      expect(await readFile(target, "utf8")).toBe("before");
      const backupDir = path.join(root, ".html-writer-backups", "document.html");
      expect(await readdir(backupDir)).toEqual([]);
    },
  );

  it("rejects a symbolic-link backup root without writing outside the workspace", async () => {
    const root = await fixtureRoot();
    const outside = await fixtureRoot();
    const target = path.join(root, "document.html");
    await writeFile(target, "before");
    await symlink(outside, path.join(root, ".html-writer-backups"), "dir");

    await expect(
      saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: "after",
      }),
    ).rejects.toBeInstanceOf(UnsafePathError);

    expect(await readFile(target, "utf8")).toBe("before");
    expect(await readdir(outside)).toEqual([]);
  });

  it("rejects a symbolic link in a nested backup path component", async () => {
    const root = await fixtureRoot();
    const outside = await fixtureRoot();
    const target = path.join(root, "pages", "document.html");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "before");
    const backupRoot = path.join(root, ".html-writer-backups");
    await mkdir(backupRoot);
    await symlink(outside, path.join(backupRoot, "pages"), "dir");

    await expect(
      saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: "after",
      }),
    ).rejects.toBeInstanceOf(UnsafePathError);

    expect(await readFile(target, "utf8")).toBe("before");
    expect(await readdir(outside)).toEqual([]);
  });

  it("retains only the newest ten successful backups", async () => {
    const root = await fixtureRoot();
    const target = path.join(root, "document.html");
    await writeFile(target, "version 0");
    let revision = await fileRevision(target);

    for (let index = 1; index <= 12; index += 1) {
      revision = await saveWithBackup({
        workspaceRoot: root,
        filePath: target,
        data: `version ${index}`,
        expectedRevision: revision,
      });
    }

    const backupDir = path.join(root, ".html-writer-backups", "document.html");
    expect(await readdir(backupDir)).toHaveLength(10);
  });
});
