import { Buffer } from "node:buffer";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  readdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DocumentSessionService,
  UnsavedDocumentError,
} from "../src/main/document-session";
import { resolveHtmlWriterProtocolUrl } from "../src/main/protocol";
import { WorkspaceService } from "../src/main/workspace";

const roots: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function createService(files: Record<string, string | Uint8Array>): Promise<{
  root: string;
  workspace: WorkspaceService;
  service: DocumentSessionService;
  ids: Record<string, string>;
}> {
  const root = await temporaryDirectory("html-writer-session-workspace-");
  const appData = await temporaryDirectory("html-writer-session-app-data-");
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(root, relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }

  const workspace = new WorkspaceService(path.join(appData, "preferences.json"));
  await workspace.initialize();
  const snapshot = await workspace.openWorkspace(root);
  const ids = Object.fromEntries(
    snapshot.documents.map((document) => [document.relativePath, document.id]),
  );
  return {
    root,
    workspace,
    service: new DocumentSessionService(workspace),
    ids,
  };
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("DocumentSessionService", () => {
  it("opens an editable source-mapped session in edit mode and exposes it through an opaque protocol handle", async () => {
    const { workspace, service, ids } = await createService({
      "pages/report one.html":
        "<!doctype html><html><body><script>window.bad = true</script><p>Editable</p></body></html>",
    });
    const documentId = ids["pages/report one.html"]!;

    const session = await service.open(documentId);

    expect(session.documentId).toBe(documentId);
    expect(session.sessionId).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(session.sessionId).not.toContain(documentId);
    expect(session.relativePath).toBe("pages/report one.html");
    expect(session.filePath).toBe(workspace.resolveDocumentPath(documentId));
    expect(session.mode).toBe("edit");
    expect(session.state).toBe("saved");
    expect(session.scriptCount).toBe(1);
    expect(session.pendingPatchCount).toBe(0);
    expect(session.instrumentedHtml).toMatch(
      /<p data-hw-island="hw-[^"]+">Editable<\/p>/,
    );
    expect(session.source).not.toContain("data-hw-island");
    expect(session.documentUrl).toBe(
      `html-writer://document/${session.sessionId}/pages/report%20one.html`,
    );
    expect(workspace.snapshot().selectedDocumentId).toBe(documentId);

    await expect(service.getDocumentSession(session.sessionId)).resolves.toEqual({
      workspaceRoot: await workspace.rootPath(),
      documentRelativePath: "pages/report one.html",
      documentHtml: session.instrumentedHtml,
    });
    await expect(service.getAssetWorkspaceRoot()).resolves.toBe(
      await workspace.rootPath(),
    );
    await expect(service.getDocumentSession("not-the-current-session")).resolves.toBeUndefined();
  });

  it("confines root-relative passive assets to the active workspace", async () => {
    const { root, service, ids } = await createService({
      "pages/report.html": '<link rel="stylesheet" href="/assets/report.css"><p>Report</p>',
      "assets/report.css": "body { color: navy; }",
      "other.html": "<p>Other</p>",
    });
    const session = await service.open(ids["pages/report.html"]!);
    const assetUrl = new URL("/assets/report.css?v=1#screen", session.documentUrl);

    expect(assetUrl.href).toBe(
      "html-writer://document/assets/report.css?v=1#screen",
    );
    await expect(
      resolveHtmlWriterProtocolUrl(assetUrl.href, service),
    ).resolves.toMatchObject({
      filePath: path.join(await realpath(root), "assets", "report.css"),
      kind: "asset",
      mimeType: "text/css; charset=utf-8",
    });
    await expect(
      resolveHtmlWriterProtocolUrl(
        new URL("/other.html", session.documentUrl).href,
        service,
      ),
    ).resolves.toBeNull();
  });

  it("validates pending islands, marks the document dirty, and saves only mapped ranges", async () => {
    const source =
      '<!doctype html>\n<html><head><style>.lead { color: red }</style></head><body><!--keep--><p class="lead">Before</p><aside>Locked</aside></body></html>';
    const { root, workspace, service, ids } = await createService({
      "document.html": source,
    });
    const opened = await service.open(ids["document.html"]!);
    const islandId = /data-hw-island="([^"]+)"/.exec(opened.instrumentedHtml)?.[1];
    expect(islandId).toBeTruthy();

    const dirty = service.setPendingPatches(opened.sessionId, [
      {
        islandId: islandId!,
        html: `<h2 data-hw-island="${islandId}" class="pasted" onclick="bad()">After <strong style="color:blue">bold</strong></h2>`,
      },
    ]);

    expect(dirty.state).toBe("dirty");
    expect(dirty.pendingPatchCount).toBe(1);
    expect(workspace.snapshot().documents[0]?.state).toBe("dirty");
    const outcome = await service.save();

    expect(outcome.status).toBe("saved");
    expect(outcome.revision?.hash).not.toBe(opened.originalRevision.hash);
    const saved = await readFile(path.join(root, "document.html"), "utf8");
    expect(saved).toBe(
      '<!doctype html>\n<html><head><style>.lead { color: red }</style></head><body><!--keep--><h2 class="lead">After <strong>bold</strong></h2><aside>Locked</aside></body></html>',
    );
    expect(saved).not.toMatch(/data-hw-island|onclick|class="pasted"|style="color:blue"/);

    const after = service.getActiveSession()!;
    expect(after.state).toBe("saved");
    expect(after.pendingPatchCount).toBe(0);
    expect(after.source).toBe(saved);
    expect(after.originalRevision).toEqual(outcome.revision);
    expect(after.instrumentedHtml).toContain("data-hw-island");
    expect(workspace.snapshot().documents[0]?.state).toBe("saved");

    const backupDirectory = path.join(
      root,
      ".html-writer-backups",
      "document.html",
    );
    const backups = await readdir(backupDirectory);
    expect(backups).toHaveLength(1);
    expect(await readFile(path.join(backupDirectory, backups[0]!), "utf8")).toBe(
      source,
    );
  });

  it("rejects patches from a stale editor session even when island ids collide", async () => {
    const { service, ids } = await createService({
      "one.html": "<p>One</p>",
      "two.html": "<p>Two</p>",
    });
    const first = await service.open(ids["one.html"]!);
    await service.discardAndReload();
    const second = await service.open(ids["two.html"]!);
    const islandId = /data-hw-island="([^"]+)"/.exec(second.instrumentedHtml)?.[1];

    expect(() =>
      service.setPendingPatches(first.sessionId, [
        {
          islandId: islandId!,
          html: `<p data-hw-island="${islandId}">Stale edit</p>`,
        },
      ]),
    ).toThrow(/stale document session/i);
    expect(service.getActiveSession()?.source).toBe("<p>Two</p>");
    expect(service.getActiveSession()?.pendingPatchCount).toBe(0);
  });

  it("does not mark a sanitized no-op as dirty or create a backup for a clean save", async () => {
    const { root, service, ids } = await createService({
      "document.html": '<p class="kept">Same</p>',
    });
    const opened = await service.open(ids["document.html"]!);
    const islandId = /data-hw-island="([^"]+)"/.exec(opened.instrumentedHtml)?.[1];

    const unchanged = service.setPendingPatches(opened.sessionId, [
      {
        islandId: islandId!,
        html: `<p data-hw-island="${islandId}" class="ignored">Same</p>`,
      },
    ]);
    const outcome = await service.save();

    expect(unchanged.state).toBe("saved");
    expect(unchanged.pendingPatchCount).toBe(0);
    expect(outcome.status).toBe("saved");
    await expect(
      readdir(path.join(root, ".html-writer-backups")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed for a read-only model", async () => {
    const invalidUtf8 = Buffer.from([
      0x3c, 0x70, 0x3e, 0x66, 0x6f, 0x6f, 0xc3, 0x28, 0x3c, 0x2f, 0x70, 0x3e,
    ]);
    const { service, ids } = await createService({
      "invalid.html": invalidUtf8,
    });

    const opened = await service.open(ids["invalid.html"]!);

    expect(opened.state).toBe("read-only");
    expect(opened.readOnlyReason).toMatch(/UTF-8/i);
    expect(() => service.setMode("edit")).toThrow(/read-only/i);
    expect(() => service.setPendingPatches(opened.sessionId, [])).toThrow(/read-only/i);
    await expect(service.save()).resolves.toMatchObject({ status: "read-only" });
  });

  it("auto-reloads an externally changed clean document without changing its protocol ID", async () => {
    const { root, workspace, service, ids } = await createService({
      "document.html": "<p>First</p>",
    });
    const opened = await service.open(ids["document.html"]!);
    await writeFile(path.join(root, "document.html"), "<p>External</p><p>Added</p>");

    const result = await service.checkExternalRevision();

    expect(result.status).toBe("reloaded");
    expect(result.session.sessionId).toBe(opened.sessionId);
    expect(result.session.source).toBe("<p>External</p><p>Added</p>");
    expect(result.session.instrumentedHtml.match(/data-hw-island=/g)).toHaveLength(2);
    expect(result.session.originalRevision.hash).not.toBe(
      opened.originalRevision.hash,
    );
    expect(workspace.snapshot().documents[0]?.state).toBe("saved");
    await expect(
      service.getDocumentSession(opened.sessionId),
    ).resolves.toMatchObject({
      documentHtml: result.session.instrumentedHtml,
    });
  });

  it("reports a conflict for an externally changed dirty document and reloads only on discard", async () => {
    const { root, workspace, service, ids } = await createService({
      "document.html": "<p>First</p>",
    });
    const opened = await service.open(ids["document.html"]!);
    const islandId = /data-hw-island="([^"]+)"/.exec(opened.instrumentedHtml)?.[1];
    service.setPendingPatches(opened.sessionId, [
      {
        islandId: islandId!,
        html: `<p data-hw-island="${islandId}">Editor</p>`,
      },
    ]);
    await writeFile(path.join(root, "document.html"), "<p>External</p>");

    const check = await service.checkExternalRevision();

    expect(check.status).toBe("conflict");
    expect(check.session.state).toBe("conflict");
    expect(check.session.source).toBe("<p>First</p>");
    expect(check.session.pendingPatchCount).toBe(1);
    expect(workspace.snapshot().documents[0]?.state).toBe("conflict");
    await expect(service.save()).resolves.toMatchObject({ status: "conflict" });
    expect(await readFile(path.join(root, "document.html"), "utf8")).toBe(
      "<p>External</p>",
    );

    const discarded = await service.discardAndReload();
    expect(discarded.status).toBe("reloaded");
    expect(discarded.session.state).toBe("saved");
    expect(discarded.session.source).toBe("<p>External</p>");
    expect(discarded.session.pendingPatchCount).toBe(0);
    expect(discarded.session.sessionId).toBe(opened.sessionId);
  });

  it("reports a missing active document without dropping its session metadata", async () => {
    const { root, workspace, service, ids } = await createService({
      "document.html": "<p>First</p>",
    });
    const opened = await service.open(ids["document.html"]!);
    const { unlink } = await import("node:fs/promises");
    await unlink(path.join(root, "document.html"));

    const check = await service.checkExternalRevision();

    expect(check.status).toBe("missing");
    expect(check.session.state).toBe("missing");
    expect(check.session.sessionId).toBe(opened.sessionId);
    expect(check.session.source).toBe("<p>First</p>");
    expect(workspace.snapshot().documents[0]?.state).toBe("missing");
    await expect(service.discardAndReload()).resolves.toMatchObject({
      status: "missing",
    });
  });

  it("keeps dirty edits recoverable when the backing file is deleted", async () => {
    const { root, workspace, service, ids } = await createService({
      "document.html": "<p>First</p>",
    });
    const opened = await service.open(ids["document.html"]!);
    const islandId = /data-hw-island="([^"]+)"/.exec(opened.instrumentedHtml)?.[1];
    service.setPendingPatches(opened.sessionId, [
      {
        islandId: islandId!,
        html: `<p data-hw-island="${islandId}">Recover me</p>`,
      },
    ]);
    const { unlink } = await import("node:fs/promises");
    await unlink(path.join(root, "document.html"));

    const check = await service.checkExternalRevision();

    expect(check.status).toBe("conflict");
    expect(check.session.state).toBe("conflict");
    expect(check.session.pendingPatchCount).toBe(1);
    expect(workspace.snapshot().documents[0]?.state).toBe("conflict");

    const discarded = await service.discardAndReload();
    expect(discarded.status).toBe("missing");
    expect(discarded.session.pendingPatchCount).toBe(0);
  });

  it("keeps one active session, preserves same-document edits, and blocks a dirty switch", async () => {
    const { service, ids } = await createService({
      "one.html": "<p>One</p>",
      "two.html": "<p>Two</p>",
    });
    const first = await service.open(ids["one.html"]!);
    const islandId = /data-hw-island="([^"]+)"/.exec(first.instrumentedHtml)?.[1];
    service.setPendingPatches(first.sessionId, [
      {
        islandId: islandId!,
        html: `<p data-hw-island="${islandId}">Changed</p>`,
      },
    ]);

    await expect(service.open(ids["one.html"]!)).resolves.toMatchObject({
      sessionId: first.sessionId,
      state: "dirty",
    });
    await expect(service.open(ids["two.html"]!)).rejects.toBeInstanceOf(
      UnsavedDocumentError,
    );

    await service.discardAndReload();
    const second = await service.open(ids["two.html"]!);
    expect(second.sessionId).not.toBe(first.sessionId);
    await expect(
      service.getDocumentSession(first.sessionId),
    ).resolves.toBeUndefined();
    expect(second.source).toBe("<p>Two</p>");
  });

  it("updates edit mode for writable documents", async () => {
    const { service, ids } = await createService({
      "document.html": "<p>Text</p>",
    });
    await service.open(ids["document.html"]!);

    expect(service.setMode("edit").mode).toBe("edit");
    expect(service.setMode("preview").mode).toBe("preview");
  });
});
