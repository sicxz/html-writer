import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ConversionService,
  type ConversionEngineRunner,
  type ConversionServiceOptions,
} from "../src/main/conversion-service";
import {
  analyzeHtmlToMarkdown,
  analyzeMarkdownToHtml,
} from "../src/main/conversion-engine";
import type { DocumentSessionSnapshot } from "../src/main/document-session";
import {
  atomicWriteFile,
  fileRevision,
} from "../src/main/file-system";
import { TemplateService } from "../src/main/template-service";
import { WorkspaceService } from "../src/main/workspace";

const fixtureRoots: string[] = [];
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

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

afterEach(async () => {
  await Promise.all(
    fixtureRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function exists(candidate: string): Promise<boolean> {
  try {
    await stat(candidate);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function writeTemplatePack(
  directory: string,
  id: "builtin.foundry" | "builtin.plain",
): Promise<void> {
  await Promise.all([
    mkdir(path.join(directory, "styles"), { recursive: true }),
    mkdir(path.join(directory, "assets"), { recursive: true }),
  ]);
  await writeFile(
    path.join(directory, "html-writer-template.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id === "builtin.foundry" ? "Foundry Document" : "Plain Document",
      version: "1.0.0",
      entry: "document.html",
      preview: "preview.png",
      styles: ["styles/document.css", "styles/print.css"],
    }),
  );
  await writeFile(path.join(directory, "preview.png"), pixel);
  await writeFile(path.join(directory, "assets", "paper.bin"), "paper texture");
  await writeFile(
    path.join(directory, "styles", "document.css"),
    `@import "./type.css";
     body { color: #111; background-image: url("../assets/paper.bin"); }`,
  );
  await writeFile(
    path.join(directory, "styles", "type.css"),
    ".document { max-width: 70ch; }",
  );
  await writeFile(
    path.join(directory, "styles", "print.css"),
    "@media print { body { color: black; } }",
  );
  await writeFile(
    path.join(directory, "document.html"),
    `<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8">
        <title data-html-writer-field="title"></title>
        <meta name="description" data-html-writer-field="description">
        <meta name="author" data-html-writer-field="author">
        <link rel="stylesheet" href="styles/document.css">
        <link rel="stylesheet" href="styles/print.css" media="print">
      </head>
      <body>
        <header>
          <h1 data-html-writer-field="title"></h1>
          <p data-html-writer-field="description"></p>
          <p data-html-writer-field="author"></p>
          <time data-html-writer-field="date"></time>
          <img src="assets/paper.bin" alt="">
        </header>
        <main class="document" data-html-writer-content></main>
      </body>
    </html>`,
  );
}

interface Fixture {
  root: string;
  workspaceRoot: string;
  workspace: WorkspaceService;
  templates: TemplateService;
  documentId: string;
  htmlPath: string;
  snapshots: Map<string, DocumentSessionSnapshot>;
  createService(
    overrides?: Partial<ConversionServiceOptions>,
  ): ConversionService;
}

async function createFixture(html?: string): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "html-writer-conversion-service-"));
  fixtureRoots.push(root);
  const workspaceRoot = path.join(root, "workspace");
  const builtinsRoot = path.join(root, "templates", "builtins");
  const userTemplatesRoot = path.join(root, "templates", "custom");
  await Promise.all([
    mkdir(path.join(workspaceRoot, "images"), { recursive: true }),
    writeTemplatePack(path.join(builtinsRoot, "foundry"), "builtin.foundry"),
    writeTemplatePack(path.join(builtinsRoot, "plain"), "builtin.plain"),
  ]);
  await Promise.all([
    writeFile(path.join(workspaceRoot, "images", "a.png"), pixel),
    writeFile(path.join(workspaceRoot, "images", "same.png"), pixel),
  ]);
  const htmlPath = path.join(workspaceRoot, "notes.html");
  await writeFile(
    htmlPath,
    html ??
      `<!doctype html><html lang="en"><head><title>Notes</title></head><body>
        <main>
          <h1>Notes</h1>
          <p><img src="images/a.png" alt="A"></p>
          <p><img src="images/same.png" alt="Same bytes"></p>
          <p><img src="https://example.com/remote.png" alt="Remote"></p>
        </main>
      </body></html>`,
  );

  const workspace = new WorkspaceService(path.join(root, "preferences.json"));
  await workspace.initialize();
  const workspaceSnapshot = await workspace.openWorkspace(workspaceRoot);
  const documentId = workspaceSnapshot.documents[0]?.id;
  if (!documentId) {
    throw new Error("Fixture document was not discovered.");
  }
  const revision = await fileRevision(htmlPath);
  const source = await readFile(htmlPath, "utf8");
  const snapshots = new Map<string, DocumentSessionSnapshot>([
    [
      documentId,
      {
        sessionId: "fixture-session",
        documentId,
        filePath: htmlPath,
        relativePath: "notes.html",
        documentUrl: "html-writer://document/fixture-session/notes.html",
        originalRevision: revision,
        mode: "preview",
        state: "saved",
        dirty: false,
        readOnly: false,
        scriptCount: 0,
        islandCount: 1,
        pendingPatchCount: 0,
        pendingPatches: [],
        source,
        instrumentedHtml: source,
      },
    ],
  ]);
  const templates = new TemplateService({ builtinsRoot, userTemplatesRoot });

  return {
    root,
    workspaceRoot,
    workspace,
    templates,
    documentId,
    htmlPath,
    snapshots,
    createService(overrides = {}) {
      return new ConversionService({
        workspace,
        templates,
        getDocumentSnapshot: async (requestedId) => snapshots.get(requestedId),
        ...overrides,
      });
    },
  };
}

describe("ConversionService HTML export", () => {
  it("rejects destinations inside the reserved backup directory", async () => {
    const fixture = await createFixture();
    const service = fixture.createService();
    const backupRoot = path.join(
      fixture.workspaceRoot,
      ".html-writer-backups",
    );
    await mkdir(backupRoot);

    await expect(
      service.registerDestination(path.join(backupRoot, "hidden.md")),
    ).rejects.toThrow(/backup directory/i);
  });

  it("accepts an async engine runner so callers can execute AST work off the main thread", async () => {
    const fixture = await createFixture("<main><p>Worker result</p></main>");
    const calls: string[] = [];
    const service = fixture.createService({
      engineRunner: {
        async analyzeHtmlToMarkdown(source, options) {
          await Promise.resolve();
          calls.push("html-to-markdown");
          return analyzeHtmlToMarkdown(source, options);
        },
        async analyzeMarkdownToHtml(source, options) {
          await Promise.resolve();
          calls.push("markdown-to-html");
          return analyzeMarkdownToHtml(source, options);
        },
      },
    });
    const destination = await service.registerDestination(
      path.join(fixture.workspaceRoot, "worker.md"),
    );

    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      destination.destinationHandle,
      { includeFrontMatter: false },
    );

    expect(preview.preview).toContain("Worker result");
    expect(calls).toEqual(["html-to-markdown"]);
  });

  it("aborts a superseded analysis after its worker resolves without invalidating a newer preview", async () => {
    const fixture = await createFixture("<main><p>Current content</p></main>");
    const oldWorkerStarted = deferred<void>();
    const oldWorkerResult = deferred<ReturnType<typeof analyzeHtmlToMarkdown>>();
    const service = fixture.createService({
      engineRunner: {
        analyzeHtmlToMarkdown(source, options, context) {
          if (context?.analysisId === "analysis-old") {
            oldWorkerStarted.resolve(undefined);
            return oldWorkerResult.promise;
          }
          return analyzeHtmlToMarkdown(source, options);
        },
        analyzeMarkdownToHtml,
      },
    });
    const destinationPath = path.join(
      fixture.workspaceRoot,
      "latest-analysis.md",
    );
    const destination = await service.registerDestination(destinationPath);
    const oldController = new AbortController();
    const oldAnalysis = service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      destination.destinationHandle,
      { includeFrontMatter: false },
      {
        analysisId: "analysis-old",
        signal: oldController.signal,
      },
    );
    await oldWorkerStarted.promise;

    const currentController = new AbortController();
    const currentPreview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      destination.destinationHandle,
      { includeFrontMatter: false },
      {
        analysisId: "analysis-current",
        signal: currentController.signal,
      },
    );

    oldController.abort();
    oldWorkerResult.resolve(
      analyzeHtmlToMarkdown("<main><p>Stale content</p></main>", {
        includeFrontMatter: false,
      }),
    );

    await expect(oldAnalysis).rejects.toThrow(/cancelled/i);
    const outcome = await service.commitConversion(currentPreview.id);
    expect(outcome.status).toBe("committed");
    expect(await readFile(destinationPath, "utf8")).toContain(
      "Current content",
    );
  });

  it("creates an immutable preview, deduplicates local images by hash, and commits assets before Markdown", async () => {
    const fixture = await createFixture();
    const service = fixture.createService();
    const destination = path.join(fixture.workspaceRoot, "notes-export.md");
    const destinationChoice = await service.registerDestination(destination);

    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      destinationChoice.destinationHandle,
      { includeFrontMatter: true },
    );

    expect(preview.direction).toBe("html-to-markdown");
    expect(preview.previewKind).toBe("markdown");
    expect(preview.canCommit).toBe(true);
    expect(preview.contentRoots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tagName: "main" }),
      ]),
    );
    expect(preview.preview).toContain('title: "Notes"');
    expect(preview.preview).toContain("https://example.com/remote.png");
    expect(Object.isFrozen(preview)).toBe(true);
    expect(Object.isFrozen(preview.assets)).toBe(true);
    const localAssets = preview.assets.filter(
      (asset) => asset.kind === "content" && asset.status === "copy",
    );
    expect(localAssets).toHaveLength(2);
    expect(new Set(localAssets.map((asset) => asset.destination)).size).toBe(1);
    expect(preview.assets).toContainEqual(
      expect.objectContaining({
        kind: "remote",
        source: "https://example.com/remote.png",
        status: "reference",
      }),
    );

    const outcome = await service.commitConversion(preview.id);

    expect(outcome.status).toBe("committed");
    const markdown = await readFile(destination, "utf8");
    const copiedReferences =
      markdown.match(/notes-export\.assets\/[^)\s]+/g) ?? [];
    expect(copiedReferences).toHaveLength(2);
    expect(new Set(copiedReferences).size).toBe(1);
    expect(markdown).toContain("https://example.com/remote.png");
    const copiedFiles = await readdir(
      path.join(fixture.workspaceRoot, "notes-export.assets"),
    );
    expect(copiedFiles).toHaveLength(1);
    expect(
      createHash("sha256")
        .update(
          await readFile(
            path.join(
              fixture.workspaceRoot,
              "notes-export.assets",
              copiedFiles[0]!,
            ),
          ),
        )
        .digest("hex"),
    ).toBe(createHash("sha256").update(pixel).digest("hex"));
  });

  it("copies contained parent-relative and workspace-root HTML assets", async () => {
    const fixture = await createFixture();
    await mkdir(path.join(fixture.workspaceRoot, "pages"));
    await writeFile(
      path.join(fixture.workspaceRoot, "pages", "nested.html"),
      `<main>
        <p><img src="../images/a.png" alt="Parent"></p>
        <p><img src="/images/same.png" alt="Root"></p>
      </main>`,
    );
    const refreshed = await fixture.workspace.refresh();
    const nested = refreshed.documents.find(
      (document) => document.relativePath === path.join("pages", "nested.html"),
    );
    expect(nested).toBeTruthy();
    const service = fixture.createService();
    const target = await service.registerDestination(
      path.join(fixture.workspaceRoot, "nested-export.md"),
    );

    const preview = await service.analyzeMarkdownExport(
      nested!.id,
      undefined,
      target.destinationHandle,
      { includeFrontMatter: false },
    );

    expect(preview.canCommit).toBe(true);
    expect(
      preview.assets.filter((asset) => asset.status === "copy"),
    ).toHaveLength(2);
    expect(preview.preview).not.toContain("../images/a.png");
    expect(preview.preview).not.toContain("/images/same.png");
  });

  it("blocks active local image payloads instead of copying them into a portable export", async () => {
    const fixture = await createFixture(
      '<main><p><img src="images/payload.svg" alt="Payload"></p></main>',
    );
    await writeFile(
      path.join(fixture.workspaceRoot, "images", "payload.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    const service = fixture.createService();
    const destination = await service.registerDestination(
      path.join(fixture.workspaceRoot, "safe.md"),
    );

    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      destination.destinationHandle,
      { includeFrontMatter: false },
    );

    expect(preview.canCommit).toBe(true);
    expect(preview.findings).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        code: "asset-blocked",
        source: "images/payload.svg",
      }),
    );
    expect(preview.preview).toContain("Payload");
    expect(preview.preview).not.toContain("payload.svg");
    expect(preview.files).toEqual([destination.displayPath]);
  });

  it("invalidates a preview before staging when the bound document changes", async () => {
    const fixture = await createFixture("<main><p>Original</p></main>");
    const service = fixture.createService();
    const destination = path.join(fixture.workspaceRoot, "bound.md");
    const handle = await service.registerDestination(destination);
    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      handle.destinationHandle,
      { includeFrontMatter: false },
    );
    const previous = fixture.snapshots.get(fixture.documentId)!;
    fixture.snapshots.set(fixture.documentId, {
      ...previous,
      source: "<main><p>Changed in editor</p></main>",
      dirty: true,
    });

    const outcome = await service.commitConversion(preview.id);

    expect(outcome.status).toBe("invalidated");
    expect(await exists(destination)).toBe(false);
  });

  it("invalidates a preview when the active workspace changes", async () => {
    const fixture = await createFixture("<main><p>Workspace bound</p></main>");
    const service = fixture.createService();
    const destination = path.join(fixture.workspaceRoot, "workspace-bound.md");
    const target = await service.registerDestination(destination);
    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      target.destinationHandle,
      { includeFrontMatter: false },
    );
    const otherWorkspace = path.join(fixture.root, "other-workspace");
    await mkdir(otherWorkspace);
    await fixture.workspace.openWorkspace(otherWorkspace);

    const outcome = await service.commitConversion(preview.id);

    expect(outcome.status).toBe("invalidated");
    expect(await exists(destination)).toBe(false);
  });

  it("requires explicit overwrite confirmation and backs up a confirmed existing output", async () => {
    const fixture = await createFixture("<main><p>Replacement</p></main>");
    const service = fixture.createService();
    const destination = path.join(fixture.workspaceRoot, "existing.md");
    await writeFile(destination, "original output");

    const unconfirmed = await service.registerDestination(destination);
    const blocked = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      unconfirmed.destinationHandle,
      { includeFrontMatter: false },
    );
    expect(blocked.canCommit).toBe(false);
    expect(blocked.findings).toContainEqual(
      expect.objectContaining({
        severity: "blocker",
        code: "destination-exists",
      }),
    );

    const confirmed = await service.registerDestination(destination, {
      overwrite: true,
    });
    const ready = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      confirmed.destinationHandle,
      { includeFrontMatter: false },
    );
    const outcome = await service.commitConversion(ready.id);

    expect(outcome.status).toBe("committed");
    expect(await readFile(destination, "utf8")).toContain("Replacement");
    const backupDirectory = path.join(
      fixture.workspaceRoot,
      ".html-writer-backups",
      "existing.md",
    );
    const backups = await readdir(backupDirectory);
    expect(backups).toHaveLength(1);
    expect(
      await readFile(path.join(backupDirectory, backups[0]!), "utf8"),
    ).toBe("original output");
  });

  it("blocks an existing asset directory, retargets into a new immutable preview, and cancels without writing", async () => {
    const fixture = await createFixture();
    const service = fixture.createService();
    const colliding = path.join(fixture.workspaceRoot, "collision.md");
    await mkdir(path.join(fixture.workspaceRoot, "collision.assets"));
    const firstHandle = await service.registerDestination(colliding);
    const first = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      firstHandle.destinationHandle,
      { includeFrontMatter: false },
    );
    expect(first.canCommit).toBe(false);
    expect(first.findings).toContainEqual(
      expect.objectContaining({ code: "asset-directory-collision" }),
    );

    const retargetedPath = path.join(fixture.workspaceRoot, "safe.md");
    const secondHandle = await service.registerDestination(retargetedPath);
    const second = await service.reanalyzeConversion(
      first.id,
      secondHandle.destinationHandle,
    );
    expect(second.id).not.toBe(first.id);
    expect(second.destinationLabel).toBe(secondHandle.displayPath);
    expect(second.canCommit).toBe(true);

    await service.cancelConversion(second.id);
    expect(await exists(retargetedPath)).toBe(false);
    expect(await exists(path.join(fixture.workspaceRoot, "safe.assets"))).toBe(
      false,
    );
  });

  it("rolls back an already-published asset directory when final output publication fails", async () => {
    const fixture = await createFixture();
    const destination = path.join(fixture.workspaceRoot, "rollback.md");
    const service = fixture.createService({
      fileSystem: {
        async publishNewOutput() {
          throw new Error("simulated disk failure");
        },
      },
    });
    const choice = await service.registerDestination(destination);
    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      choice.destinationHandle,
      { includeFrontMatter: false },
    );

    const outcome = await service.commitConversion(preview.id);

    expect(outcome.status).toBe("failed");
    expect(await exists(destination)).toBe(false);
    expect(await exists(path.join(fixture.workspaceRoot, "rollback.assets"))).toBe(
      false,
    );
  });

  it("reports a recoverable asset collision when partial publication cleanup fails", async () => {
    const fixture = await createFixture();
    const markdownPath = path.join(fixture.workspaceRoot, "recovery.md");
    const destination = path.join(fixture.workspaceRoot, "recovery.html");
    let assetRoot = "";
    await writeFile(
      markdownPath,
      "# Recovery\n\n![Local image](images/a.png)\n",
    );

    let publishedEntryCount = 0;
    let rollbackAttemptCount = 0;
    const renameDestinations: string[] = [];
    const removalTargets: string[] = [];
    const service = fixture.createService({
      fileSystem: {
        async rename(sourcePath, destinationPath) {
          renameDestinations.push(destinationPath);
          await rename(sourcePath, destinationPath);
          publishedEntryCount += 1;
          throw new Error("simulated asset publication failure after rename");
        },
        async rm(targetPath, options) {
          removalTargets.push(targetPath);
          if (targetPath === assetRoot) {
            rollbackAttemptCount += 1;
            throw new Error("simulated rollback cleanup failure");
          }
          await rm(targetPath, options);
        },
      },
    });
    const source = await service.registerMarkdownSource(markdownPath);
    const target = await service.registerDestination(destination);
    assetRoot = path.join(path.dirname(target.displayPath), "recovery.assets");
    const preview = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.foundry",
      target.destinationHandle,
    );

    expect(preview.canCommit).toBe(true);
    expect(
      preview.assets.some((asset) => asset.destination?.includes("/content/")),
    ).toBe(true);
    expect(
      preview.assets.some((asset) => asset.destination?.includes("/template/")),
    ).toBe(true);

    const outcome = await service.commitConversion(preview.id);

    expect(outcome.status).toBe("failed");
    expect(outcome.message).toContain(
      "simulated asset publication failure after rename",
    );
    expect(outcome.message).toContain("simulated rollback cleanup failure");
    expect(outcome.message).toContain(assetRoot);
    expect(outcome.message).toMatch(/move or delete.*before retrying/i);
    expect(publishedEntryCount).toBe(1);
    expect(renameDestinations).toHaveLength(1);
    expect(removalTargets).toContain(assetRoot);
    expect(rollbackAttemptCount).toBe(1);
    expect(await exists(destination)).toBe(false);
    expect(await exists(assetRoot)).toBe(true);

    const retry = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.foundry",
      target.destinationHandle,
    );

    expect(retry.canCommit).toBe(false);
    expect(retry.findings).toContainEqual(
      expect.objectContaining({
        severity: "blocker",
        code: "asset-directory-collision",
        message: expect.stringMatching(
          /choose another destination or move that directory/i,
        ),
        source: assetRoot,
      }),
    );
  });

  it("honors cancellation while a commit is still staging and publishes nothing", async () => {
    const fixture = await createFixture();
    const destination = path.join(fixture.workspaceRoot, "cancelled.md");
    let releaseStaging!: () => void;
    let stagingStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      stagingStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseStaging = resolve;
    });
    const service = fixture.createService({
      fileSystem: {
        async atomicWriteFile(filePath, data) {
          if (path.basename(filePath) === "output") {
            stagingStarted();
            await release;
          }
          await atomicWriteFile(filePath, data);
        },
      },
    });
    const choice = await service.registerDestination(destination);
    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      choice.destinationHandle,
      { includeFrontMatter: false },
    );

    const committing = service.commitConversion(preview.id);
    await started;
    await service.cancelConversion(preview.id);
    releaseStaging();
    const outcome = await committing;

    expect(outcome.status).toBe("cancelled");
    expect(await exists(destination)).toBe(false);
    expect(await exists(path.join(fixture.workspaceRoot, "cancelled.assets"))).toBe(
      false,
    );
  });

  it("reports cancellation as failed when staging cleanup leaves recoverable files", async () => {
    const fixture = await createFixture();
    const destination = path.join(fixture.workspaceRoot, "cancelled-residue.md");
    let releaseStaging!: () => void;
    let stagingStarted!: () => void;
    let stagingRoot = "";
    const started = new Promise<void>((resolve) => {
      stagingStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseStaging = resolve;
    });
    const service = fixture.createService({
      fileSystem: {
        async atomicWriteFile(filePath, data) {
          if (path.basename(filePath) === "output") {
            stagingRoot = path.dirname(filePath);
            stagingStarted();
            await release;
          }
          await atomicWriteFile(filePath, data);
        },
        async rm(targetPath, options) {
          if (targetPath === stagingRoot) {
            throw new Error("simulated staging cleanup failure");
          }
          await rm(targetPath, options);
        },
      },
    });
    const choice = await service.registerDestination(destination);
    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      choice.destinationHandle,
      { includeFrontMatter: false },
    );

    const committing = service.commitConversion(preview.id);
    await started;
    await service.cancelConversion(preview.id);
    releaseStaging();
    const outcome = await committing;

    expect(outcome.status).toBe("failed");
    expect(outcome.message).toContain("The conversion was cancelled.");
    expect(outcome.message).toContain("simulated staging cleanup failure");
    expect(outcome.message).toContain(stagingRoot);
    expect(outcome.message).not.toContain("Nothing was written");
    expect(await exists(stagingRoot)).toBe(true);
    expect(await exists(destination)).toBe(false);
  });

  it("removes missing reference-style images and their definitions", async () => {
    const fixture = await createFixture();
    const engineRunner: ConversionEngineRunner = {
      analyzeHtmlToMarkdown: () => ({
        content:
          "Before ![Missing image][asset] after.\n\n[asset]: images/missing.png",
        metadata: {},
        findings: [],
        assets: [
          {
            kind: "content",
            source: "images/missing.png",
            status: "copy",
          },
        ],
        rootCandidates: [
          {
            id: "root-1",
            tagName: "main",
            selector: "main",
            label: "main",
            textPreview: "Before Missing image after.",
          },
        ],
        selectedRoot: {
          id: "root-1",
          tagName: "main",
          selector: "main",
          label: "main",
          textPreview: "Before Missing image after.",
        },
      }),
      analyzeMarkdownToHtml: () => {
        throw new Error("Unexpected import analysis.");
      },
    };
    const service = fixture.createService({ engineRunner });
    const destination = await service.registerDestination(
      path.join(fixture.workspaceRoot, "missing-reference.md"),
    );

    const preview = await service.analyzeMarkdownExport(
      fixture.documentId,
      undefined,
      destination.destinationHandle,
      { includeFrontMatter: false },
    );

    expect(preview.preview).toContain("Missing image");
    expect(preview.preview).not.toContain("images/missing.png");
    expect(preview.preview).not.toContain("[asset]");
    expect(preview.findings).toContainEqual(
      expect.objectContaining({ code: "asset-missing", severity: "warning" }),
    );
  });
});

describe("ConversionService Markdown import", () => {
  it("blocks output that violates final generated-HTML invariants", async () => {
    const fixture = await createFixture();
    const markdownPath = path.join(fixture.workspaceRoot, "invariant.md");
    await writeFile(markdownPath, "# Invariant");
    const engineRunner: ConversionEngineRunner = {
      analyzeHtmlToMarkdown: () => {
        throw new Error("Unexpected export analysis.");
      },
      analyzeMarkdownToHtml: () => ({
        content: "<script>alert('unsafe')</script><p>Readable</p>",
        metadata: { title: "Invariant" },
        title: "Invariant",
        titleHeadingId: "hw-invariant",
        findings: [],
        assets: [],
      }),
    };
    const service = fixture.createService({ engineRunner });
    const source = await service.registerMarkdownSource(markdownPath);
    const destination = await service.registerDestination(
      path.join(fixture.workspaceRoot, "invariant.html"),
    );

    const preview = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.plain",
      destination.destinationHandle,
    );

    expect(preview.canCommit).toBe(false);
    expect(preview.findings).toContainEqual(
      expect.objectContaining({
        severity: "blocker",
        code: "generated-html-invariant",
      }),
    );
  });

  it("reports invalid UTF-8 as a blocker and writes nothing", async () => {
    const fixture = await createFixture();
    const markdownPath = path.join(fixture.workspaceRoot, "invalid.md");
    await writeFile(markdownPath, Buffer.from([0x23, 0x20, 0xff, 0xfe]));
    const service = fixture.createService();
    const source = await service.registerMarkdownSource(markdownPath);
    const destination = await service.registerDestination(
      path.join(fixture.workspaceRoot, "invalid.html"),
    );

    const preview = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.plain",
      destination.destinationHandle,
    );

    expect(preview.canCommit).toBe(false);
    expect(preview.findings).toContainEqual(
      expect.objectContaining({
        severity: "blocker",
        code: "source-invalid-utf8",
      }),
    );
    expect((await service.commitConversion(preview.id)).status).toBe("failed");
    expect(
      await exists(path.join(fixture.workspaceRoot, "invalid.html")),
    ).toBe(false);
  });

  it("renders semantic HTML into a validated template, inlines CSS, copies both asset classes, and opens the result", async () => {
    const fixture = await createFixture();
    const markdownPath = path.join(fixture.workspaceRoot, "field-notes.md");
    await writeFile(
      markdownPath,
      `---
title: Field Notes
description: A portable brief
author: Ada Lovelace
date: 2026-07-27
lang: fr
---
# Field Notes

## First Step

![Chart](images/a.png)
`,
    );
    const service = fixture.createService();
    const source = await service.registerMarkdownSource(markdownPath);
    const destination = path.join(fixture.workspaceRoot, "field-notes.html");
    const target = await service.registerDestination(destination);

    const preview = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.foundry",
      target.destinationHandle,
    );

    expect(preview.canCommit).toBe(true);
    expect(preview.template?.id).toBe("builtin.foundry");
    expect(preview.preview).toContain("<style>");
    expect(preview.preview).not.toMatch(/<link[^>]+stylesheet/i);
    expect(preview.preview).toContain("<title>Field Notes</title>");
    expect(preview.preview).toContain('<h1 id="hw-field-notes">Field Notes</h1>');
    expect(preview.preview).toContain('<html lang="fr">');
    expect(preview.preview).toContain('name="description" content="A portable brief"');
    expect(preview.preview).toContain(
      "field-notes.assets/content/",
    );
    expect(preview.displayPreview).toContain("data:image/png;base64,");
    expect(preview.displayPreview).not.toContain(
      "field-notes.assets/content/",
    );
    expect(preview.preview).toContain(
      "field-notes.assets/template/assets/paper.bin",
    );
    expect(preview.preview).not.toContain("data-html-writer-content");
    expect(preview.preview).not.toContain("data-html-writer-field");

    const outcome = await service.commitConversion(preview.id);

    expect(outcome.status).toBe("committed");
    expect(outcome.openedDocumentId).toBeTruthy();
    const output = await readFile(destination, "utf8");
    expect(output).toBe(preview.preview);
    expect(
      await exists(
        path.join(
          fixture.workspaceRoot,
          "field-notes.assets",
          "template",
          "assets",
          "paper.bin",
        ),
      ),
    ).toBe(true);
    const contentDirectory = path.join(
      fixture.workspaceRoot,
      "field-notes.assets",
      "content",
    );
    expect((await readdir(contentDirectory)).length).toBe(1);
  });

  it("uses validation-identical CSS parsing when inlining comments, media imports, and URLs", async () => {
    const fixture = await createFixture();
    const foundryRoot = path.join(
      fixture.root,
      "templates",
      "builtins",
      "foundry",
    );
    await writeFile(
      path.join(foundryRoot, "styles", "document.css"),
      `/* @import "./missing.css"; url("./missing.png") */
       @import /* lead */ url( /* inner */ "./type.css" ) screen and (min-width: 40rem);
       body { background-image: url( "../assets/paper.bin" ); }`,
    );
    const markdownPath = path.join(fixture.workspaceRoot, "css-parity.md");
    await writeFile(markdownPath, "# CSS Parity\n\nBody");
    const service = fixture.createService();
    const source = await service.registerMarkdownSource(markdownPath);
    const destination = await service.registerDestination(
      path.join(fixture.workspaceRoot, "css-parity.html"),
    );

    const preview = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.foundry",
      destination.destinationHandle,
    );
    const activeCss = preview.preview.replaceAll(/\/\*[\s\S]*?\*\//g, "");

    expect(preview.canCommit).toBe(true);
    expect(preview.preview).toContain('@import "./missing.css"');
    expect(activeCss).not.toMatch(/@import/i);
    expect(activeCss).toContain("@media screen and (min-width: 40rem)");
    expect(activeCss).toContain(".document { max-width: 70ch; }");
    expect(activeCss).toContain(
      'url("css-parity.assets/template/assets/paper.bin")',
    );
  });

  it("blocks image-set string references before render-time asset rewriting", async () => {
    const fixture = await createFixture();
    const foundryCss = path.join(
      fixture.root,
      "templates",
      "builtins",
      "foundry",
      "styles",
      "document.css",
    );
    await writeFile(
      foundryCss,
      '.hero { background: -webkit-image-set("../assets/paper.bin" 1x); }',
    );
    const markdownPath = path.join(fixture.workspaceRoot, "image-set.md");
    await writeFile(markdownPath, "# Image Set\n\nBody");
    const service = fixture.createService();
    const source = await service.registerMarkdownSource(markdownPath);
    const destination = await service.registerDestination(
      path.join(fixture.workspaceRoot, "image-set.html"),
    );

    const preview = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.foundry",
      destination.destinationHandle,
    );

    expect(preview.canCommit).toBe(false);
    expect(preview.findings).toContainEqual(
      expect.objectContaining({
        severity: "blocker",
        code: "template-invalid",
      }),
    );
  });

  it("binds previews to Markdown and template hashes and writes nothing when either changes", async () => {
    const fixture = await createFixture();
    const markdownPath = path.join(fixture.workspaceRoot, "bound.md");
    await writeFile(markdownPath, "# Bound\n\nBody");
    const service = fixture.createService();
    const source = await service.registerMarkdownSource(markdownPath);
    const destination = path.join(fixture.workspaceRoot, "bound.html");
    const target = await service.registerDestination(destination);
    const preview = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.plain",
      target.destinationHandle,
    );

    await writeFile(markdownPath, "# Changed\n\nBody");
    const sourceChanged = await service.commitConversion(preview.id);
    expect(sourceChanged.status).toBe("invalidated");
    expect(await exists(destination)).toBe(false);

    await writeFile(markdownPath, "# Bound\n\nBody");
    const second = await service.analyzeMarkdownImport(
      source.sourceHandle,
      "builtin.plain",
      target.destinationHandle,
    );
    const templateCss = path.join(
      fixture.root,
      "templates",
      "builtins",
      "plain",
      "styles",
      "document.css",
    );
    await writeFile(templateCss, "body { color: rebeccapurple; }");
    const templateChanged = await service.commitConversion(second.id);
    expect(templateChanged.status).toBe("invalidated");
    expect(await exists(destination)).toBe(false);
  });
});
