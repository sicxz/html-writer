import {
  mkdtemp,
  mkdir,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  WorkspaceService,
  discoverHtmlDocuments,
  type DiscoveryResult,
} from "../src/main/workspace";

const roots: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function discoveryWithDocument(rootPath: string, relativePath: string): DiscoveryResult {
  return {
    documents: [
      {
        absolutePath: path.join(rootPath, relativePath),
        relativePath,
      },
    ],
    warnings: [],
  };
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("discoverHtmlDocuments", () => {
  it("recursively discovers HTML files case-insensitively and sorts by relative path", async () => {
    const root = await temporaryDirectory("html-writer-workspace-");
    await mkdir(path.join(root, "nested"), { recursive: true });
    await writeFile(path.join(root, "z.HTML"), "<p>Z</p>");
    await writeFile(path.join(root, "nested", "a.htm"), "<p>A</p>");
    await writeFile(path.join(root, "notes.md"), "not html");

    const result = await discoverHtmlDocuments(root);

    expect(result.documents.map((document) => document.relativePath)).toEqual([
      "nested/a.htm",
      "z.HTML",
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("excludes backups and symbolic links instead of following them", async () => {
    const root = await temporaryDirectory("html-writer-workspace-");
    const outside = await temporaryDirectory("html-writer-outside-");
    await mkdir(path.join(root, ".html-writer-backups"), { recursive: true });
    await writeFile(path.join(root, ".html-writer-backups", "old.html"), "backup");
    await writeFile(path.join(outside, "outside.html"), "outside");
    await symlink(
      outside,
      path.join(root, "linked-folder"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await symlink(path.join(outside, "outside.html"), path.join(root, "linked-file.html"));
    await writeFile(path.join(root, "inside.html"), "inside");

    const result = await discoverHtmlDocuments(root);

    expect(result.documents.map((document) => document.relativePath)).toEqual(["inside.html"]);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.every((warning) => warning.message.includes("symbolic link"))).toBe(true);
  });
});

describe("WorkspaceService", () => {
  it("opens one HTML file as a selected virtual workspace without discovering siblings", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const root = await temporaryDirectory("html-writer-single-file-");
    const requestedFile = path.join(root, "chosen.html");
    await writeFile(requestedFile, "<p>Chosen</p>");
    await writeFile(path.join(root, "sibling.html"), "<p>Sibling</p>");
    const canonicalFile = await realpath(requestedFile);
    const service = new WorkspaceService(path.join(appData, "preferences.json"));
    await service.initialize();

    const snapshot = await service.openFile(requestedFile);

    expect(await service.rootPath()).toBe(await realpath(root));
    expect(snapshot).toMatchObject({
      kind: "file",
      name: "chosen.html",
      displayPath: canonicalFile,
    });
    expect(snapshot.documents).toHaveLength(1);
    expect(snapshot.documents[0]).toMatchObject({
      name: "chosen.html",
      relativePath: "chosen.html",
      directory: "ROOT",
      selected: true,
    });
    expect(snapshot.selectedDocumentId).toBe(snapshot.documents[0]?.id);
    expect(service.getRecentWorkspaces()).toMatchObject([
      {
        kind: "file",
        name: "chosen.html",
        displayPath: canonicalFile,
      },
    ]);
  });

  it("rejects non-HTML, non-file, symbolic-link, and backup paths in single-file mode", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const root = await temporaryDirectory("html-writer-single-file-invalid-");
    const textFile = path.join(root, "notes.txt");
    const htmlFile = path.join(root, "document.html");
    const linkedFile = path.join(root, "linked.html");
    const backupDirectory = path.join(root, ".html-writer-backups", "nested");
    const backupFile = path.join(backupDirectory, "backup.html");
    await writeFile(textFile, "notes");
    await writeFile(htmlFile, "<p>Document</p>");
    await symlink(htmlFile, linkedFile);
    await mkdir(backupDirectory, { recursive: true });
    await writeFile(backupFile, "<p>Backup</p>");
    const service = new WorkspaceService(path.join(appData, "preferences.json"));
    await service.initialize();

    await expect(service.openFile(textFile)).rejects.toThrow("HTML file");
    await expect(service.openFile(root)).rejects.toThrow("regular file");
    await expect(service.openFile(linkedFile)).rejects.toThrow("symbolic link");
    await expect(service.openFile(backupFile)).rejects.toThrow("backup");
  });

  it("refreshes only the selected file in single-file mode", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const root = await temporaryDirectory("html-writer-single-file-refresh-");
    const selectedFile = path.join(root, "selected.htm");
    await writeFile(selectedFile, "<p>Selected</p>");
    const service = new WorkspaceService(path.join(appData, "preferences.json"));
    await service.initialize();
    const opened = await service.openFile(selectedFile);
    const selectedDocumentId = opened.selectedDocumentId;

    await writeFile(path.join(root, "later-sibling.html"), "<p>Later</p>");
    const refreshed = await service.refresh();

    expect(refreshed.kind).toBe("file");
    expect(refreshed.documents.map((document) => document.relativePath)).toEqual([
      "selected.htm",
    ]);
    expect(refreshed.selectedDocumentId).toBe(selectedDocumentId);
  });

  it("persists kind-aware file recents and treats legacy schema-v1 recents as folders", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const preferencesPath = path.join(appData, "preferences.json");
    const folder = await temporaryDirectory("html-writer-legacy-folder-");
    const folderFile = path.join(folder, "folder-document.html");
    await writeFile(folderFile, "<p>Folder</p>");
    const canonicalFolder = await realpath(folder);
    await writeFile(
      preferencesPath,
      JSON.stringify({
        schemaVersion: 1,
        recentWorkspaces: [
          {
            handle: "legacy-folder",
            name: path.basename(canonicalFolder),
            displayPath: canonicalFolder,
            path: canonicalFolder,
            lastOpenedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const legacyService = new WorkspaceService(preferencesPath);
    await legacyService.initialize();

    expect(legacyService.getRecentWorkspaces()[0]).toMatchObject({
      handle: "legacy-folder",
      kind: "folder",
    });
    const legacySnapshot = await legacyService.openRecentWorkspace("legacy-folder");
    expect(legacySnapshot.kind).toBe("folder");
    expect(legacySnapshot.documents[0]?.relativePath).toBe("folder-document.html");

    const singleFile = path.join(folder, "direct.html");
    await writeFile(singleFile, "<p>Direct</p>");
    const fileSnapshot = await legacyService.openFile(singleFile);
    const reopenedService = new WorkspaceService(preferencesPath);
    await reopenedService.initialize();
    const fileRecent = reopenedService
      .getRecentWorkspaces()
      .find((recent) => recent.handle === fileSnapshot.handle);

    expect(fileRecent).toMatchObject({
      kind: "file",
      displayPath: await realpath(singleFile),
    });
    const reopened = await reopenedService.openRecentWorkspace(fileSnapshot.handle);
    expect(reopened.kind).toBe("file");
    expect(reopened.documents.map((document) => document.relativePath)).toEqual([
      "direct.html",
    ]);
  });

  it("uses opaque handles and retains only five recent workspaces", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const service = new WorkspaceService(path.join(appData, "preferences.json"));
    await service.initialize();

    for (let index = 0; index < 6; index += 1) {
      const root = await temporaryDirectory(`html-writer-recent-${index}-`);
      await writeFile(path.join(root, `${index}.html`), `<p>${index}</p>`);
      await service.openWorkspace(root);
    }

    const recent = service.getRecentWorkspaces();
    expect(recent).toHaveLength(5);
    expect(recent[0]?.displayPath).toContain("html-writer-recent-5-");
    expect(recent.every((item) => !item.handle.includes(item.displayPath))).toBe(true);
  });

  it("resolves only document IDs issued by the active workspace", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const root = await temporaryDirectory("html-writer-workspace-");
    await writeFile(path.join(root, "document.html"), "<p>Text</p>");
    const service = new WorkspaceService(path.join(appData, "preferences.json"));
    await service.initialize();
    const snapshot = await service.openWorkspace(root);
    const documentId = snapshot.documents[0]!.id;

    expect(service.resolveDocumentPath(documentId)).toBe(path.join(await service.rootPath(), "document.html"));
    expect(() => service.resolveDocumentPath("../document.html")).toThrow("Unknown document");
  });

  it("discards a late workspace open instead of contaminating a newer workspace", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const firstRoot = await temporaryDirectory("html-writer-first-");
    const secondRoot = await temporaryDirectory("html-writer-second-");
    await writeFile(path.join(firstRoot, "first.html"), "<p>First</p>");
    await writeFile(path.join(secondRoot, "second.html"), "<p>Second</p>");
    const canonicalFirstRoot = await realpath(firstRoot);
    const canonicalSecondRoot = await realpath(secondRoot);
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const firstResult = deferred<DiscoveryResult>();
    const secondResult = deferred<DiscoveryResult>();
    const service = new WorkspaceService(
      path.join(appData, "preferences.json"),
      (rootPath) => {
        if (rootPath === canonicalFirstRoot) {
          firstStarted.resolve(undefined);
          return firstResult.promise;
        }
        if (rootPath === canonicalSecondRoot) {
          secondStarted.resolve(undefined);
          return secondResult.promise;
        }
        throw new Error(`Unexpected workspace root: ${rootPath}`);
      },
    );
    await service.initialize();

    const firstOpen = service.openWorkspace(firstRoot);
    await firstStarted.promise;
    const secondOpen = service.openWorkspace(secondRoot);
    await secondStarted.promise;
    secondResult.resolve(discoveryWithDocument(canonicalSecondRoot, "second.html"));
    const secondSnapshot = await secondOpen;
    firstResult.resolve(discoveryWithDocument(canonicalFirstRoot, "first.html"));

    await expect(firstOpen).rejects.toThrow("superseded");
    expect(await service.rootPath()).toBe(canonicalSecondRoot);
    expect(service.snapshot().documents.map((document) => document.relativePath)).toEqual([
      "second.html",
    ]);
    expect(service.resolveDocumentPath(secondSnapshot.documents[0]!.id)).toBe(
      path.join(canonicalSecondRoot, "second.html"),
    );
    expect(service.getRecentWorkspaces().map((workspace) => workspace.displayPath)).toEqual([
      canonicalSecondRoot,
    ]);
  });

  it("ignores a stale refresh after a newer workspace opens", async () => {
    const appData = await temporaryDirectory("html-writer-app-data-");
    const firstRoot = await temporaryDirectory("html-writer-first-");
    const secondRoot = await temporaryDirectory("html-writer-second-");
    await writeFile(path.join(firstRoot, "first.html"), "<p>First</p>");
    await writeFile(path.join(secondRoot, "second.html"), "<p>Second</p>");
    const canonicalFirstRoot = await realpath(firstRoot);
    const canonicalSecondRoot = await realpath(secondRoot);
    const staleRefreshStarted = deferred<void>();
    const staleRefreshResult = deferred<DiscoveryResult>();
    let firstRootDiscoveries = 0;
    const service = new WorkspaceService(
      path.join(appData, "preferences.json"),
      async (rootPath) => {
        if (rootPath === canonicalFirstRoot) {
          firstRootDiscoveries += 1;
          if (firstRootDiscoveries === 1) {
            return discoveryWithDocument(canonicalFirstRoot, "first.html");
          }
          staleRefreshStarted.resolve(undefined);
          return staleRefreshResult.promise;
        }
        if (rootPath === canonicalSecondRoot) {
          return discoveryWithDocument(canonicalSecondRoot, "second.html");
        }
        throw new Error(`Unexpected workspace root: ${rootPath}`);
      },
    );
    await service.initialize();
    await service.openWorkspace(firstRoot);

    const staleRefresh = service.refresh();
    await staleRefreshStarted.promise;
    const secondSnapshot = await service.openWorkspace(secondRoot);
    const secondDocumentId = secondSnapshot.documents[0]!.id;
    service.selectDocument(secondDocumentId);
    service.setDocumentState(secondDocumentId, "conflict");
    staleRefreshResult.resolve(discoveryWithDocument(canonicalFirstRoot, "late-first.html"));

    const staleRefreshSnapshot = await staleRefresh;
    expect(await service.rootPath()).toBe(canonicalSecondRoot);
    expect(staleRefreshSnapshot.displayPath).toBe(canonicalSecondRoot);
    expect(staleRefreshSnapshot.documents.map((document) => document.relativePath)).toEqual([
      "second.html",
    ]);
    expect(staleRefreshSnapshot.selectedDocumentId).toBe(secondDocumentId);
    expect(staleRefreshSnapshot.documents[0]?.state).toBe("conflict");
    expect(service.snapshot()).toEqual(staleRefreshSnapshot);
    expect(service.getRecentWorkspaces().map((workspace) => workspace.displayPath)).toEqual([
      canonicalSecondRoot,
      canonicalFirstRoot,
    ]);
  });
});
