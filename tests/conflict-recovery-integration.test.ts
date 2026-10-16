import { readFile } from "node:fs/promises";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "parse5";

interface HtmlAttribute {
  name: string;
  value: string;
}

interface HtmlNode {
  nodeName: string;
  attrs?: HtmlAttribute[];
  childNodes?: HtmlNode[];
}

let contracts = "";
let preload = "";
let main = "";
let renderer = "";
let htmlTree: HtmlNode;

beforeAll(async () => {
  const [html, loadedContracts, loadedPreload, loadedMain, loadedRenderer] =
    await Promise.all([
      readFile(path.resolve("src/index.html"), "utf8"),
      readFile(path.resolve("src/shared/contracts.ts"), "utf8"),
      readFile(path.resolve("src/preload.ts"), "utf8"),
      readFile(path.resolve("src/main.ts"), "utf8"),
      readFile(path.resolve("src/renderer.ts"), "utf8"),
    ]);
  contracts = loadedContracts;
  preload = loadedPreload;
  main = loadedMain;
  renderer = loadedRenderer;
  htmlTree = parse(html) as unknown as HtmlNode;
});

function elementById(node: HtmlNode, id: string): HtmlNode | undefined {
  if (
    node.attrs?.some(
      (attribute) => attribute.name === "id" && attribute.value === id,
    )
  ) {
    return node;
  }
  for (const child of node.childNodes ?? []) {
    const match = elementById(child, id);
    if (match) {
      return match;
    }
  }
  return undefined;
}

function sourceSection(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex + start.length);
  expect(startIndex, `Missing source marker: ${start}`).toBeGreaterThanOrEqual(0);
  expect(endIndex, `Missing source marker: ${end}`).toBeGreaterThan(startIndex);
  return source.slice(startIndex, endIndex);
}

describe("external-conflict recovery integration", () => {
  it("exposes one typed, shell-authorized discard-and-reload IPC path", () => {
    expect(contracts).toContain("export interface DiscardAndReloadOutcome");
    expect(contracts).toContain(
      "discardAndReloadDocument(): Promise<DiscardAndReloadOutcome>",
    );
    expect(preload).toContain(
      'discardAndReloadDocument: "document:discard-and-reload"',
    );
    expect(preload).toContain("discardAndReloadDocument: () =>");

    const handler = sourceSection(
      main,
      'ipcMain.handle("document:discard-and-reload"',
      'ipcMain.handle("document:export-pdf"',
    );
    expect(handler).toContain("assertShellSender(event)");
    expect(handler).toContain("discardAndReloadDocument()");
  });

  it("confirms the destructive choice, freezes the editor, and refreshes the view", () => {
    const saveLock = sourceSection(
      main,
      "function runSaveExclusive(",
      "function isShellSender(",
    );
    const recovery = sourceSection(
      main,
      "async function performDiscardAndReloadDocument(",
      "function discardAndReloadDocument(",
    );
    expect(recovery).toContain('active.state !== "conflict"');
    expect(recovery).toContain("suspendAndFlushEditor(initial.sessionId)");
    expect(recovery).toContain("conflictDiscardDialog(");
    expect(recovery).toContain("documents.discardAndReload()");
    expect(recovery).toContain("loadDocumentView(outcome.session)");
    expect(recovery).toContain("hideDocumentView()");
    expect(recovery).toContain('sendToShell("workspace:changed"');
    expect(recovery).toContain("notifyDocumentState(");
    expect(saveLock).toContain("if (discardReloadInProgress)");
  });

  it("keeps both explicit recovery actions visible for the entire conflict", () => {
    expect(elementById(htmlTree, "document-conflict-banner")).toBeDefined();
    expect(elementById(htmlTree, "save-conflict-copy-button")?.nodeName).toBe(
      "button",
    );
    expect(elementById(htmlTree, "discard-conflict-button")?.nodeName).toBe(
      "button",
    );
    expect(renderer).toContain("derivePrimarySaveAction(");
    expect(renderer).toContain("window.htmlWriter.saveDocumentAs()");
    expect(renderer).toContain("window.htmlWriter.discardAndReloadDocument()");

    const stateUpdate = sourceSection(
      renderer,
      "function updateDocumentState(",
      "function documentButton(",
    );
    expect(stateUpdate).toContain("applyPrimarySaveAction(state)");
    expect(stateUpdate).toContain("updateConflictPresentation(state)");
  });

  it("opens a Save As copy in a direct-file workspace instead of hiding it", () => {
    const saveAs = sourceSection(
      main,
      "async function performSaveDocumentAs(",
      "function saveDocumentAs(",
    );
    const directFileBranch = sourceSection(
      saveAs,
      'if (workspaceKind === "file")',
      "const refreshed = await workspace.refresh()",
    );
    expect(directFileBranch).toContain("documents.open(destination.id)");
    expect(directFileBranch).toContain("loadDocumentView(opened)");
    expect(directFileBranch.lastIndexOf("hideDocumentView()")).toBeLessThan(
      directFileBranch.indexOf("documents.open(destination.id)"),
    );
  });

  it("publishes the selected copy after folder Save As for native-menu callers", () => {
    const saveAs = sourceSection(
      main,
      "async function performSaveDocumentAs(",
      "function saveDocumentAs(",
    );
    const folderBranch = sourceSection(
      saveAs,
      "const refreshed = await workspace.refresh()",
      "} catch (error)",
    );
    expect(folderBranch).toContain("documents.open(destination.id)");
    expect(folderBranch.lastIndexOf('sendToShell("workspace:changed"')).toBeGreaterThan(
      folderBranch.indexOf("loadDocumentView(opened)"),
    );
    expect(folderBranch.lastIndexOf("notifyDocumentOpened(openedDocument)")).toBeGreaterThan(
      folderBranch.indexOf('sendToShell("workspace:changed"'),
    );
    expect(preload).toContain('documentOpened: "document:opened"');
    expect(renderer).toContain("window.htmlWriter.onDocumentOpened((opened)");
    expect(renderer).toContain(
      "shouldAcceptDocumentOpenEvent(workspace, currentDocument, opened)",
    );
  });

  it("gates main-opened documents against the selected workspace before presentation and focus", () => {
    const handler = sourceSection(
      renderer,
      "window.htmlWriter.onDocumentOpened((opened) => {",
      "window.htmlWriter.onDocumentStateChanged",
    );
    const gate = handler.indexOf(
      "shouldAcceptDocumentOpenEvent(workspace, currentDocument, opened)",
    );
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(handler.indexOf("presentOpenedDocument(opened")).toBeGreaterThan(
      gate,
    );
    expect(handler.indexOf("window.htmlWriter.focusEditor()")).toBeGreaterThan(
      gate,
    );
  });

  it("keeps a completed Save a Copy successful when only recents refresh fails", () => {
    const saveCopy = sourceSection(
      renderer,
      "async function saveDocumentCopy(",
      "async function discardAndReloadDocument(",
    );
    const openCopy = saveCopy.indexOf("await openDocument(outcome.document.id)");
    const refreshStatus = saveCopy.indexOf(
      "await savedCopyStatusAfterRecentRefresh(",
    );
    const reportStatus = saveCopy.indexOf(
      "setStatus(savedStatus.message, savedStatus.tone)",
    );
    expect(openCopy).toBeGreaterThanOrEqual(0);
    expect(refreshStatus).toBeGreaterThan(openCopy);
    expect(reportStatus).toBeGreaterThan(refreshStatus);
    expect(saveCopy).toContain("loadRecentWorkspaces");
    expect(saveCopy).toContain("Save a Copy failed:");
  });

  it("routes the native Save accelerator through the conflict-aware primary action", () => {
    const primarySave = sourceSection(
      main,
      "function savePrimaryDocument()",
      "async function performDiscardAndReloadDocument(",
    );
    const menu = sourceSection(
      main,
      "function installApplicationMenu()",
      'app.on("web-contents-created"',
    );
    expect(primarySave).toContain("dispatchPrimarySaveAction(");
    expect(primarySave).toContain("save: saveActiveDocument");
    expect(primarySave).toContain("saveCopy: saveDocumentAs");
    expect(menu).toContain("save: () => void savePrimaryDocument()");
  });
});
