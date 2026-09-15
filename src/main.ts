import path from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { realpath } from "node:fs/promises";

import {
  app,
  BrowserWindow,
  dialog as nativeDialog,
  ipcMain,
  Menu,
  protocol,
  session,
  WebContentsView,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";

import type {
  AnalysisId,
  ConversionId,
  ConversionOutcome,
  ConversionPreview,
  CreateTemplateFromCssRequest,
  DestinationHandle,
  DiscardAndReloadOutcome,
  DocumentMode,
  DocumentOpenResult,
  EditorCommand,
  EditorFindCommand,
  EditorFindEnvelope,
  EditorFindState,
  EditorFocusBoundary,
  EditorFlushRequest,
  EditorPatch,
  EditorPatchEnvelope,
  EditorSelectionState,
  EditorViewBounds,
  MarkdownExportOptions,
  PdfOutcome,
  ReportOutcome,
  SaveOutcome,
  SourceHandle,
  TemplateId,
  WorkspaceHandle,
  WorkspaceSnapshot,
} from "./shared/contracts";
import {
  FIND_MATCH_LIMIT,
  FIND_QUERY_MAX_LENGTH,
  FIND_REPLACEMENT_MAX_LENGTH,
} from "./shared/find-replace";
import {
  isRealPathContained,
  isSafeLinkHref,
  isSafePassiveRemoteAssetUrl,
} from "./shared/security";
import { applyIslandPatches, buildDocumentModel } from "./main/document-model";
import {
  DocumentSessionService,
  UnsavedDocumentError,
  type DocumentSessionSnapshot,
} from "./main/document-session";
import {
  ConversionService,
  type ConversionAnalysisContext,
  type ConversionEngineRunner,
} from "./main/conversion-service";
import {
  ConversionWorkerRunner,
  type ConversionRun,
} from "./main/conversion-runner";
import {
  atomicWriteFile,
  fileRevision,
  saveWithBackup,
} from "./main/file-system";
import {
  APP_PROTOCOL_SCHEME,
  APP_SHELL_URL,
  registerHtmlWriterAppProtocol,
} from "./main/app-protocol";
import { registerHtmlWriterProtocol } from "./main/protocol";
import { TemplateService } from "./main/template-service";
import { WorkspaceService } from "./main/workspace";
import {
  buildApplicationMenuTemplate,
  deriveApplicationMenuState,
  pathsReferToSameLocation,
  windowChromeOptions,
} from "./main/runtime-platform";
import { desktopPlatformFromNode } from "./shared/desktop-platform";
import { dispatchPrimarySaveAction } from "./shared/document-actions";
import { preparePlatformStartup } from "./main/startup-platform";
import { createDialogAdapter } from "./main/dialog-adapter";
import {
  applyDocumentZoom,
  type DocumentZoomAction,
} from "./main/document-zoom";
import { conflictDiscardDialog } from "./main/conflict-recovery";

const runtimePlatform = desktopPlatformFromNode(process.platform);
const dialog = createDialogAdapter({
  native: nativeDialog,
  isPackaged: app.isPackaged,
});
preparePlatformStartup({
  platform: process.platform,
  setAppUserModelId: (id) => app.setAppUserModelId(id),
});

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
  {
    scheme: "html-writer",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const DOCUMENT_PARTITION = "html-writer-documents";
const MAX_EDITOR_PATCH_BYTES = 8 * 1024 * 1024;

let mainWindow: BrowserWindow | undefined;
let documentView: WebContentsView | undefined;
let mainWindowCreation: Promise<void> | undefined;
let workspace: WorkspaceService;
let documents: DocumentSessionService;
let templates: TemplateService;
let conversions: ConversionService;
let workspaceWatcher: FSWatcher | undefined;
let workspaceRefreshTimer: NodeJS.Timeout | undefined;
let allowWindowClose = false;
let allowAppQuit = false;
let quitConfirmationInProgress = false;
let pendingWindowClose = false;
let pendingAppQuit = false;
let blockedAssetCount = 0;
let conversionCommitInProgress = false;
const conversionPreviews = new Map<ConversionId, ConversionPreview>();
const confirmedConversionDestinations = new Set<ConversionId>();
const activeConversionRuns = new Map<
  AnalysisId,
  ConversionRun<unknown>
>();
const activeConversionAnalyses = new Map<
  AnalysisId,
  AbortController
>();
let latestAnalysisId: AnalysisId | undefined;
const editorFlushWaiters = new Map<
  string,
  {
    sessionId: string;
    resolve: () => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
  }
>();
let saveInProgress: Promise<SaveOutcome> | undefined;
let discardReloadInProgress: Promise<DiscardAndReloadOutcome> | undefined;
let latestEditorSelection: EditorSelectionState | undefined;

function runSaveExclusive(
  operation: () => Promise<SaveOutcome>,
): Promise<SaveOutcome> {
  if (discardReloadInProgress) {
    return Promise.resolve({
      status: "failed",
      message: "Finish resolving the document conflict before saving.",
    });
  }
  if (saveInProgress) {
    return saveInProgress;
  }
  const current = operation().finally(() => {
    if (saveInProgress === current) {
      saveInProgress = undefined;
    }
  });
  saveInProgress = current;
  return current;
}

function isShellSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return Boolean(mainWindow && event.sender === mainWindow.webContents);
}

function isDocumentSender(event: IpcMainEvent): boolean {
  return Boolean(documentView && event.sender === documentView.webContents);
}

function assertShellSender(event: IpcMainInvokeEvent | IpcMainEvent): void {
  if (!isShellSender(event)) {
    throw new Error("Untrusted IPC sender.");
  }
}

function sendToShell(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function validateOpaqueId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 256 ||
    !/^[A-Za-z0-9_.-]+$/.test(value)
  ) {
    throw new TypeError(`Invalid ${label}.`);
  }
  return value;
}

function validateOptionalOpaqueId(
  value: unknown,
  label: string,
): string | undefined {
  return value === undefined ? undefined : validateOpaqueId(value, label);
}

function validateTemplateId(value: unknown): TemplateId {
  if (
    typeof value !== "string" ||
    value.length < 3 ||
    value.length > 128 ||
    !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(value)
  ) {
    throw new TypeError("Invalid template ID.");
  }
  return value;
}

function validateContentRootId(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 256 ||
    !/^[A-Za-z0-9_.:#()[\]="' -]+$/.test(value)
  ) {
    throw new TypeError("Invalid content root ID.");
  }
  return value;
}

function validateMarkdownExportOptions(value: unknown): MarkdownExportOptions {
  if (
    !value ||
    typeof value !== "object" ||
    typeof (value as { includeFrontMatter?: unknown }).includeFrontMatter !==
      "boolean"
  ) {
    throw new TypeError("Invalid Markdown export options.");
  }
  return {
    includeFrontMatter: (value as MarkdownExportOptions).includeFrontMatter,
  };
}

function validateCreateTemplateRequest(
  value: unknown,
): CreateTemplateFromCssRequest | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object") {
    throw new TypeError("Invalid template settings.");
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.name !== "string" ||
    candidate.name.trim().length < 1 ||
    candidate.name.trim().length > 120
  ) {
    throw new TypeError("Template name must contain 1–120 characters.");
  }
  if (
    candidate.wrapperClass !== undefined &&
    (typeof candidate.wrapperClass !== "string" ||
      candidate.wrapperClass.length > 128)
  ) {
    throw new TypeError("Invalid content-wrapper class.");
  }
  return {
    name: candidate.name.trim(),
    ...(candidate.wrapperClass
      ? { wrapperClass: candidate.wrapperClass.trim() }
      : {}),
  };
}

function validateBounds(value: unknown): EditorViewBounds {
  if (!value || typeof value !== "object") {
    throw new TypeError("Invalid editor bounds.");
  }
  const candidate = value as Record<string, unknown>;
  const numbers = ["x", "y", "width", "height"] as const;
  for (const property of numbers) {
    const number = candidate[property];
    if (
      typeof number !== "number" ||
      !Number.isFinite(number) ||
      number < 0 ||
      number > 20_000
    ) {
      throw new TypeError("Invalid editor bounds.");
    }
  }
  return {
    x: Math.round(candidate.x as number),
    y: Math.round(candidate.y as number),
    width: Math.round(candidate.width as number),
    height: Math.round(candidate.height as number),
  };
}

function validateMode(value: unknown): DocumentMode {
  if (value !== "edit" && value !== "preview") {
    throw new TypeError("Invalid document mode.");
  }
  return value;
}

function validateEditorCommand(value: unknown): EditorCommand {
  if (!value || typeof value !== "object" || typeof (value as { name?: unknown }).name !== "string") {
    throw new TypeError("Invalid editor command.");
  }
  const command = value as EditorCommand;
  const simple = new Set([
    "bold",
    "italic",
    "underline",
    "unordered-list",
    "ordered-list",
    "undo",
    "redo",
    "unlink",
  ]);
  if (simple.has(command.name)) {
    return { name: command.name } as EditorCommand;
  }
  if (
    command.name === "format-block" &&
    ["p", "h1", "h2", "h3", "h4", "h5", "h6"].includes(command.value)
  ) {
    return command;
  }
  if (command.name === "link" && isSafeLinkHref(command.href)) {
    return command;
  }
  throw new TypeError("Invalid editor command.");
}

function validateFindText(
  value: unknown,
  label: string,
  maximumLength: number,
): string {
  if (typeof value !== "string" || value.length > maximumLength) {
    throw new TypeError(`Invalid ${label}.`);
  }
  return value;
}

function validateEditorFindCommand(value: unknown): EditorFindCommand {
  if (!value || typeof value !== "object") {
    throw new TypeError("Invalid find command.");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.name === "clear-find") {
    return { name: "clear-find" };
  }
  if (
    candidate.name !== "find" &&
    candidate.name !== "find-next" &&
    candidate.name !== "find-previous" &&
    candidate.name !== "replace-current" &&
    candidate.name !== "replace-all"
  ) {
    throw new TypeError("Invalid find command.");
  }
  if (typeof candidate.matchCase !== "boolean") {
    throw new TypeError("Invalid find case setting.");
  }
  const query = validateFindText(
    candidate.query,
    "find query",
    FIND_QUERY_MAX_LENGTH,
  );
  if (candidate.name === "replace-current" || candidate.name === "replace-all") {
    return {
      name: candidate.name,
      query,
      matchCase: candidate.matchCase,
      replacement: validateFindText(
        candidate.replacement,
        "replacement text",
        FIND_REPLACEMENT_MAX_LENGTH,
      ),
    };
  }
  return {
    name: candidate.name,
    query,
    matchCase: candidate.matchCase,
  };
}

function validateEditorFindEnvelope(value: unknown): EditorFindEnvelope {
  if (!value || typeof value !== "object") {
    throw new TypeError("Invalid find state.");
  }
  const candidate = value as Record<string, unknown>;
  const integer = (property: string, maximum: number): number => {
    const number = candidate[property];
    if (
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number < 0 ||
      number > maximum
    ) {
      throw new TypeError("Invalid find state.");
    }
    return number;
  };
  if (
    typeof candidate.matchCase !== "boolean" ||
    typeof candidate.truncated !== "boolean" ||
    typeof candidate.scopeAvailable !== "boolean" ||
    typeof candidate.replaceAllowed !== "boolean" ||
    typeof candidate.editingUnavailable !== "boolean"
  ) {
    throw new TypeError("Invalid find state.");
  }
  const matchCount = integer("matchCount", FIND_MATCH_LIMIT);
  const activeMatch = integer("activeMatch", matchCount);
  const replacements =
    candidate.replacements === undefined
      ? undefined
      : integer("replacements", FIND_MATCH_LIMIT);
  return {
    sessionId: validateOpaqueId(candidate.sessionId, "editor session ID"),
    query: validateFindText(
      candidate.query,
      "find query",
      FIND_QUERY_MAX_LENGTH,
    ),
    matchCase: candidate.matchCase,
    matchCount,
    activeMatch,
    truncated: candidate.truncated,
    scopeAvailable: candidate.scopeAvailable,
    replaceAllowed: candidate.replaceAllowed,
    editingUnavailable: candidate.editingUnavailable,
    ...(replacements === undefined ? {} : { replacements }),
    sequence: integer("sequence", Number.MAX_SAFE_INTEGER),
  };
}

function validateEditorPatches(value: unknown): EditorPatch[] {
  if (!Array.isArray(value) || value.length > 10_000) {
    throw new TypeError("Invalid editor patches.");
  }
  let totalBytes = 0;
  const patches = value.map((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as EditorPatch).islandId !== "string" ||
      typeof (item as EditorPatch).html !== "string"
    ) {
      throw new TypeError("Invalid editor patch.");
    }
    const patch = item as EditorPatch;
    totalBytes += Buffer.byteLength(patch.html, "utf8");
    if (
      !/^hw-[a-z0-9]+-[a-z0-9]+$/.test(patch.islandId) ||
      totalBytes > MAX_EDITOR_PATCH_BYTES
    ) {
      throw new TypeError("Editor patch payload is too large or malformed.");
    }
    return { islandId: patch.islandId, html: patch.html };
  });
  return patches;
}

function validateEditorPatchEnvelope(value: unknown): EditorPatchEnvelope {
  if (!value || typeof value !== "object") {
    throw new TypeError("Invalid editor patch envelope.");
  }
  const candidate = value as Partial<EditorPatchEnvelope>;
  return {
    sessionId: validateOpaqueId(candidate.sessionId, "editor session ID"),
    patches: validateEditorPatches(candidate.patches),
  };
}

function validateEditorFlushRequest(value: unknown): EditorFlushRequest {
  if (!value || typeof value !== "object") {
    throw new TypeError("Invalid editor flush request.");
  }
  const candidate = value as Partial<EditorFlushRequest>;
  return {
    sessionId: validateOpaqueId(candidate.sessionId, "editor session ID"),
    token: validateOpaqueId(candidate.token, "editor flush token"),
  };
}

function currentDocumentResult(snapshot: DocumentSessionSnapshot): DocumentOpenResult {
  const summary = workspace
    .snapshot()
    .documents.find((document) => document.id === snapshot.documentId);
  if (!summary) {
    throw new Error("The active document is no longer present in the workspace.");
  }
  return {
    document: summary,
    revision: snapshot.originalRevision,
    mode: snapshot.mode,
    readOnlyReason: snapshot.readOnlyReason,
    scriptCount: snapshot.scriptCount,
    blockedAssetCount,
    viewAttached: Boolean(documentView),
  };
}

function notifyDocumentState(snapshot: DocumentSessionSnapshot, message?: string): void {
  syncApplicationChrome(snapshot);
  sendToShell("document:state-changed", {
    documentId: snapshot.documentId,
    state: snapshot.state,
    message,
  });
}

function notifyDocumentOpened(document: DocumentOpenResult): void {
  sendToShell("document:opened", document);
}

function syncApplicationChrome(
  snapshot: DocumentSessionSnapshot | undefined = documents?.getActiveSession(),
): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (snapshot) {
      if (runtimePlatform === "macos") {
        mainWindow.setRepresentedFilename(snapshot.filePath);
        mainWindow.setDocumentEdited(
          snapshot.dirty ||
            snapshot.state === "saving" ||
            snapshot.state === "conflict",
        );
      }
      mainWindow.setTitle(`${path.basename(snapshot.relativePath)} — HTML Writer`);
    } else {
      if (runtimePlatform === "macos") {
        mainWindow.setRepresentedFilename("");
        mainWindow.setDocumentEdited(false);
      }
      mainWindow.setTitle("HTML Writer");
    }
  }

  const menu = Menu.getApplicationMenu();
  if (!menu) {
    return;
  }
  const state = deriveApplicationMenuState(snapshot, latestEditorSelection);
  for (const [id, enabled] of Object.entries(state.enabled)) {
    const item = menu.getMenuItemById(id);
    if (item) {
      item.enabled = enabled;
    }
  }
  const previewItem = menu.getMenuItemById("view-preview");
  if (previewItem) {
    previewItem.checked = state.preview.checked;
    previewItem.label = state.preview.label;
  }
  const saveItem = menu.getMenuItemById("file-save");
  if (saveItem) {
    saveItem.label =
      runtimePlatform === "windows"
        ? state.save.command === "save"
          ? "&Save"
          : "Save a &Copy…"
        : state.save.label;
  }
}

async function loadDocumentView(snapshot: DocumentSessionSnapshot): Promise<void> {
  if (!documentView) {
    throw new Error("The document view is unavailable.");
  }
  blockedAssetCount = 0;
  latestEditorSelection = undefined;
  documentView.setVisible(true);
  await documentView.webContents.loadURL(snapshot.documentUrl);
  documentView.webContents.send("editor:set-mode", snapshot.mode);
  syncApplicationChrome(snapshot);
}

function hideDocumentView(): void {
  latestEditorSelection = undefined;
  documentView?.setVisible(false);
  documentView?.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  syncApplicationChrome(undefined);
}

async function suspendAndFlushEditor(
  expectedSessionId?: string,
): Promise<DocumentSessionSnapshot> {
  const active = documents.getActiveSession();
  if (!active) {
    throw new Error("No document is open.");
  }
  if (expectedSessionId && active.sessionId !== expectedSessionId) {
    throw new Error("The active document changed before it could be frozen.");
  }
  if (!documentView || documentView.webContents.isDestroyed()) {
    throw new Error("The document editor is unavailable.");
  }
  const token = randomUUID();
  const request: EditorFlushRequest = {
    sessionId: active.sessionId,
    token,
  };
  const flushed = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      editorFlushWaiters.delete(token);
      reject(new Error("The editor did not confirm its final changes."));
    }, 2_000);
    editorFlushWaiters.set(token, {
      sessionId: active.sessionId,
      resolve,
      reject,
      timeout,
    });
  });
  documentView.webContents.send("editor:set-suspended", true);
  documentView.webContents.send("editor:request-flush", request);
  await flushed;
  const after = documents.getActiveSession();
  if (!after || after.sessionId !== active.sessionId) {
    throw new Error("The active document changed while it was being frozen.");
  }
  return after;
}

function resumeEditor(snapshot?: DocumentSessionSnapshot): void {
  if (!documentView || documentView.webContents.isDestroyed()) {
    return;
  }
  documentView.webContents.send("editor:set-suspended", false);
  if (snapshot) {
    documentView.webContents.send("editor:set-mode", snapshot.mode);
  }
}

async function performSaveActiveDocument(): Promise<SaveOutcome> {
  const initial = documents.getActiveSession();
  if (!initial) {
    return { status: "failed", message: "No document is open." };
  }
  try {
    await suspendAndFlushEditor(initial.sessionId);
  } catch (error) {
    resumeEditor(initial);
    return {
      status: "failed",
      message:
        error instanceof Error ? error.message : "The editor could not be frozen.",
    };
  }

  const before = documents.getActiveSession();
  if (!before) {
    resumeEditor();
    return { status: "failed", message: "The document is no longer open." };
  }
  let outcome: SaveOutcome;
  try {
    outcome = await documents.save();
  } catch (error) {
    resumeEditor(before);
    return {
      status: "failed",
      message: error instanceof Error ? error.message : "The document could not be saved.",
    };
  }
  const after = documents.getActiveSession();
  if (after) {
    notifyDocumentState(after, outcome.message);
    if (outcome.status === "saved" && before.pendingPatchCount > 0) {
      await loadDocumentView(after);
    } else {
      resumeEditor(after);
    }
  }
  return outcome;
}

function saveActiveDocument(): Promise<SaveOutcome> {
  return runSaveExclusive(performSaveActiveDocument);
}

async function confirmUnsavedChanges(reason: string): Promise<boolean> {
  if (saveInProgress) {
    const ongoing = await saveInProgress;
    if (ongoing.status !== "saved") {
      return false;
    }
  }
  const beforeFlush = documents.getActiveSession();
  if (beforeFlush) {
    try {
      await suspendAndFlushEditor(beforeFlush.sessionId);
    } catch {
      resumeEditor(beforeFlush);
      return false;
    }
  }
  const active = documents.getActiveSession();
  if (!active?.dirty && active?.state !== "conflict") {
    return true;
  }
  if (!mainWindow) {
    resumeEditor(active);
    return false;
  }
  const requiresSaveAs = active.state === "conflict";
  let choice: Electron.MessageBoxReturnValue;
  try {
    choice = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      buttons: [requiresSaveAs ? "Save As…" : "Save", "Discard", "Cancel"],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      title: requiresSaveAs ? "Resolve document conflict" : "Unsaved changes",
      message: `${requiresSaveAs ? "Save a copy of" : "Save changes to"} “${path.basename(active.relativePath)}”?`,
      detail: requiresSaveAs
        ? `The original file changed or was removed. Save your edits to a new HTML file before ${reason}.`
        : `HTML Writer needs to resolve the current edits before ${reason}.`,
    });
  } catch {
    resumeEditor(active);
    return false;
  }
  if (choice.response === 2) {
    resumeEditor(active);
    return false;
  }
  if (choice.response === 0) {
    const outcome = requiresSaveAs
      ? await saveDocumentAs()
      : await saveActiveDocument();
    return outcome.status === "saved";
  }

  try {
    const discarded = await documents.discardAndReload();
    return discarded.status === "reloaded" || discarded.status === "missing";
  } catch {
    resumeEditor(active);
    return false;
  }
}

function cancelActiveAnalysis(analysisId: AnalysisId): Promise<void> {
  const controller = activeConversionAnalyses.get(analysisId);
  if (controller) {
    controller.abort();
    activeConversionAnalyses.delete(analysisId);
  }
  if (latestAnalysisId === analysisId) {
    latestAnalysisId = undefined;
  }
  const run = activeConversionRuns.get(analysisId);
  if (!run) {
    return Promise.resolve();
  }
  activeConversionRuns.delete(analysisId);
  return run.cancel();
}

function beginConversionAnalysis(
  message: string,
  requestedAnalysisId?: AnalysisId,
): ConversionAnalysisContext {
  for (const analysisId of [...activeConversionAnalyses.keys()]) {
    void cancelActiveAnalysis(analysisId).catch(() => undefined);
  }
  const analysisId = requestedAnalysisId ?? (randomUUID() as AnalysisId);
  const controller = new AbortController();
  activeConversionAnalyses.set(analysisId, controller);
  latestAnalysisId = analysisId;
  sendToShell("conversion:progress", {
    analysisId,
    progress: 0,
    message,
  });
  return { analysisId, signal: controller.signal };
}

function finishConversionAnalysis(
  context: ConversionAnalysisContext,
): void {
  if (
    activeConversionAnalyses.get(context.analysisId)?.signal ===
    context.signal
  ) {
    activeConversionAnalyses.delete(context.analysisId);
  }
  if (latestAnalysisId === context.analysisId) {
    latestAnalysisId = undefined;
  }
}

function isCurrentConversionAnalysis(
  context: ConversionAnalysisContext,
): boolean {
  return (
    !context.signal.aborted &&
    latestAnalysisId === context.analysisId &&
    activeConversionAnalyses.get(context.analysisId)?.signal ===
      context.signal
  );
}

async function cancelAllConversions(): Promise<void> {
  const analysisIds = [...activeConversionAnalyses.keys()];
  const previewIds = [...conversionPreviews.keys()];
  for (const analysisId of analysisIds) {
    activeConversionAnalyses.get(analysisId)?.abort();
  }
  activeConversionAnalyses.clear();
  latestAnalysisId = undefined;
  const runs = [...activeConversionRuns.values()];
  activeConversionRuns.clear();
  conversionPreviews.clear();
  confirmedConversionDestinations.clear();
  await Promise.allSettled([
    ...runs.map((run) => run.cancel()),
    ...previewIds.map((conversionId) =>
      conversions.cancelConversion(conversionId),
    ),
  ]);
}

async function activateWorkspaceLocation(
  reason: string,
  openLocation: () => Promise<WorkspaceSnapshot>,
): Promise<WorkspaceSnapshot | null> {
  if (conversionCommitInProgress) {
    return null;
  }
  if (!(await confirmUnsavedChanges(reason))) {
    return null;
  }
  await cancelAllConversions();
  let snapshot: WorkspaceSnapshot;
  try {
    snapshot = await openLocation();
  } catch (error) {
    resumeEditor(documents.getActiveSession());
    throw error;
  }
  stopWorkspaceWatcher();
  documents = new DocumentSessionService(workspace);
  hideDocumentView();
  startWorkspaceWatcher(await workspace.rootPath(), snapshot);
  sendToShell("workspace:changed", snapshot);
  return snapshot;
}

async function openWorkspacePath(rootPath: string): Promise<WorkspaceSnapshot | null> {
  return activateWorkspaceLocation(
    "changing folders",
    () => workspace.openWorkspace(rootPath),
  );
}

async function openHtmlFilePath(filePath: string): Promise<WorkspaceSnapshot | null> {
  return activateWorkspaceLocation(
    "opening another file",
    () => workspace.openFile(filePath),
  );
}

async function openRecentWorkspace(
  handle: WorkspaceHandle,
): Promise<WorkspaceSnapshot | null> {
  return activateWorkspaceLocation(
    "opening a recent item",
    () => workspace.openRecentWorkspace(handle),
  );
}

async function chooseHtmlFile(): Promise<WorkspaceSnapshot | null> {
  const window = await ensureMainWindow();
  const chosen = await dialog.showOpenDialog(window, {
    title: "Open an HTML file",
    properties: ["openFile"],
    filters: [{ name: "HTML documents", extensions: ["html", "htm"] }],
  });
  if (chosen.canceled || !chosen.filePaths[0]) {
    return null;
  }
  return openHtmlFilePath(chosen.filePaths[0]);
}

async function chooseWorkspace(): Promise<WorkspaceSnapshot | null> {
  const window = await ensureMainWindow();
  const chosen = await dialog.showOpenDialog(window, {
    title: "Choose an HTML workspace",
    properties: ["openDirectory", "createDirectory"],
  });
  if (chosen.canceled || !chosen.filePaths[0]) {
    return null;
  }
  return openWorkspacePath(chosen.filePaths[0]);
}

async function openDocument(documentId: string): Promise<DocumentOpenResult | null> {
  if (conversionCommitInProgress) {
    return null;
  }
  const existing = documents.getActiveSession();
  if (existing?.documentId === documentId) {
    return currentDocumentResult(existing);
  }
  if (existing && existing.documentId !== documentId) {
    if (!(await confirmUnsavedChanges("opening another document"))) {
      return null;
    }
  }

  let snapshot: DocumentSessionSnapshot;
  try {
    snapshot = await documents.open(documentId);
  } catch (error) {
    resumeEditor(documents.getActiveSession());
    if (error instanceof UnsavedDocumentError) {
      return null;
    }
    throw error;
  }
  await loadDocumentView(snapshot);
  sendToShell("workspace:changed", workspace.snapshot());
  return currentDocumentResult(snapshot);
}

async function performSaveDocumentAs(): Promise<SaveOutcome> {
  const initial = documents.getActiveSession();
  if (!initial || !mainWindow) {
    return { status: "failed", message: "No document is open." };
  }
  try {
    const active = await suspendAndFlushEditor(initial.sessionId);
    const chosen = await dialog.showSaveDialog(mainWindow, {
      title: "Save HTML document as",
      defaultPath: active.filePath,
      filters: [{ name: "HTML document", extensions: ["html", "htm"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    if (chosen.canceled || !chosen.filePath) {
      resumeEditor(active);
      return { status: "cancelled" };
    }

    if (!/\.html?$/i.test(path.basename(chosen.filePath))) {
      resumeEditor(active);
      return {
        status: "failed",
        message: "Save As requires an .html or .htm filename.",
      };
    }

    const workspaceKind = workspace.snapshot().kind;
    const rootPath = await workspace.rootPath();
    const [rootRealPath, parentRealPath] = await Promise.all([
      realpath(rootPath),
      realpath(path.dirname(chosen.filePath)),
    ]);
    if (
      workspaceKind === "folder" &&
      !isRealPathContained(rootRealPath, parentRealPath)
    ) {
      resumeEditor(active);
      return {
        status: "failed",
        message: "Save As must stay inside the active workspace.",
      };
    }
    const destinationRoot =
      workspaceKind === "file" ? parentRealPath : rootRealPath;
    const destinationRelativePath = path.relative(
      destinationRoot,
      chosen.filePath,
    );
    if (
      destinationRelativePath
        .split(path.sep)
        .some((segment) => segment.toLowerCase() === ".html-writer-backups") ||
      (workspaceKind === "file" &&
        path.resolve(chosen.filePath)
          .split(path.sep)
          .some((segment) => segment.toLowerCase() === ".html-writer-backups"))
    ) {
      resumeEditor(active);
      return {
        status: "failed",
        message: "Save As cannot write inside HTML Writer’s backup directory.",
      };
    }

    if (
      await pathsReferToSameLocation(
        path.resolve(chosen.filePath),
        path.resolve(active.filePath),
        runtimePlatform,
      )
    ) {
      const outcome = await documents.save();
      const after = documents.getActiveSession();
      if (after) {
        notifyDocumentState(after, outcome.message);
        if (outcome.status === "saved" && active.pendingPatchCount > 0) {
          await loadDocumentView(after);
        } else {
          resumeEditor(after);
        }
      }
      return outcome;
    }

    const materialized = applyIslandPatches(
      buildDocumentModel(active.source),
      active.pendingPatches,
    );
    if (existsSync(chosen.filePath)) {
      const expectedRevision = await fileRevision(chosen.filePath);
      await saveWithBackup({
        workspaceRoot: destinationRoot,
        filePath: chosen.filePath,
        data: materialized,
        expectedRevision,
      });
    } else {
      await atomicWriteFile(chosen.filePath, materialized);
    }

    if (active.dirty || active.state === "conflict") {
      await documents.discardAndReload();
    }
    if (workspaceKind === "file") {
      const reopenedWorkspace = await workspace.openFile(chosen.filePath);
      documents = new DocumentSessionService(workspace);
      stopWorkspaceWatcher();
      const destination = reopenedWorkspace.documents.find(
        (document) => document.id === reopenedWorkspace.selectedDocumentId,
      );
      if (!destination) {
        hideDocumentView();
        return {
          status: "failed",
          message: "The saved file could not be reopened.",
        };
      }
      const opened = await documents.open(destination.id);
      await loadDocumentView(opened);
      const currentWorkspace = workspace.snapshot();
      startWorkspaceWatcher(await workspace.rootPath(), currentWorkspace);
      sendToShell("workspace:changed", currentWorkspace);
      const openedDocument = currentDocumentResult(opened);
      notifyDocumentOpened(openedDocument);
      return {
        status: "saved",
        revision: opened.originalRevision,
        document: openedDocument.document,
      };
    }
    const refreshed = await workspace.refresh();
    let destination = refreshed.documents.find(
      (document) => document.relativePath === destinationRelativePath,
    );
    if (!destination) {
      const absoluteDestination = path.resolve(
        destinationRoot,
        destinationRelativePath,
      );
      for (const document of refreshed.documents) {
        if (
          await pathsReferToSameLocation(
            path.resolve(destinationRoot, document.relativePath),
            absoluteDestination,
            runtimePlatform,
          )
        ) {
          destination = document;
          break;
        }
      }
    }
    if (!destination) {
      resumeEditor(documents.getActiveSession());
      sendToShell("workspace:changed", refreshed);
      return { status: "failed", message: "The saved file could not be reopened." };
    }
    const opened = await documents.open(destination.id);
    await loadDocumentView(opened);
    sendToShell("workspace:changed", workspace.snapshot());
    const openedDocument = currentDocumentResult(opened);
    notifyDocumentOpened(openedDocument);
    return {
      status: "saved",
      revision: opened.originalRevision,
      document: openedDocument.document,
    };
  } catch (error) {
    resumeEditor(documents.getActiveSession());
    return {
      status: "failed",
      message: error instanceof Error ? error.message : "The document copy could not be saved.",
    };
  }
}

function saveDocumentAs(): Promise<SaveOutcome> {
  return runSaveExclusive(performSaveDocumentAs);
}

function savePrimaryDocument(): Promise<SaveOutcome> {
  const active = documents.getActiveSession();
  return (
    dispatchPrimarySaveAction(Boolean(active), active?.state ?? "saved", {
      save: saveActiveDocument,
      saveCopy: saveDocumentAs,
    }) ??
    Promise.resolve({
      status: "failed",
      message: "There are no document changes to save.",
    })
  );
}

async function performDiscardAndReloadDocument(): Promise<DiscardAndReloadOutcome> {
  if (saveInProgress) {
    await saveInProgress;
  }
  const initial = documents.getActiveSession();
  if (!initial || initial.state !== "conflict") {
    return {
      status: "not-in-conflict",
      message: "There is no conflicted document to reload.",
    };
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    return {
      status: "failed",
      message: "The conflict confirmation window is unavailable.",
    };
  }

  let active: DocumentSessionSnapshot;
  try {
    active = await suspendAndFlushEditor(initial.sessionId);
  } catch (error) {
    resumeEditor(initial);
    return {
      status: "failed",
      message:
        error instanceof Error
          ? error.message
          : "The editor could not be frozen before reloading.",
    };
  }
  if (active.state !== "conflict") {
    resumeEditor(active);
    return {
      status: "not-in-conflict",
      message: "The document is no longer in conflict.",
    };
  }

  let choice: Electron.MessageBoxReturnValue;
  try {
    choice = await dialog.showMessageBox(
      mainWindow,
      conflictDiscardDialog(path.basename(active.relativePath)),
    );
  } catch (error) {
    resumeEditor(active);
    return {
      status: "failed",
      message:
        error instanceof Error
          ? error.message
          : "The conflict confirmation could not be shown.",
    };
  }
  if (choice.response !== 1) {
    resumeEditor(active);
    return {
      status: "cancelled",
      message: "Reload cancelled. Your unsaved edits are unchanged.",
    };
  }

  try {
    const outcome = await documents.discardAndReload();
    if (outcome.status === "missing") {
      hideDocumentView();
      notifyDocumentState(
        outcome.session,
        "Your edits were discarded, but the source file is no longer available.",
      );
      const refreshed = await refreshWorkspacePreservingRecovery();
      sendToShell("workspace:changed", refreshed);
      return {
        status: "missing",
        message: "The source file is no longer available.",
      };
    }

    await loadDocumentView(outcome.session);
    const refreshed = await refreshWorkspacePreservingRecovery();
    sendToShell("workspace:changed", refreshed);
    const message = "Discarded your edits and reloaded the version on disk.";
    notifyDocumentState(outcome.session, message);
    return {
      status: "reloaded",
      document: currentDocumentResult(outcome.session),
      message,
    };
  } catch (error) {
    const current = documents.getActiveSession();
    resumeEditor(current ?? active);
    if (current) {
      notifyDocumentState(
        current,
        error instanceof Error
          ? `The document could not be reloaded: ${error.message}`
          : "The document could not be reloaded.",
      );
    }
    return {
      status: "failed",
      message:
        error instanceof Error
          ? error.message
          : "The document could not be reloaded.",
    };
  }
}

function discardAndReloadDocument(): Promise<DiscardAndReloadOutcome> {
  if (discardReloadInProgress) {
    return discardReloadInProgress;
  }
  const current = performDiscardAndReloadDocument().finally(() => {
    if (discardReloadInProgress === current) {
      discardReloadInProgress = undefined;
    }
  });
  discardReloadInProgress = current;
  return current;
}

async function exportPdf(): Promise<PdfOutcome> {
  if (saveInProgress) {
    const ongoing = await saveInProgress;
    if (ongoing.status !== "saved") {
      return {
        status: "failed",
        message: ongoing.message ?? "The active save did not complete.",
      };
    }
  }
  const active = documents.getActiveSession();
  if (!active || !mainWindow) {
    return { status: "failed", message: "No document is open." };
  }
  let frozen: DocumentSessionSnapshot;
  try {
    frozen = await suspendAndFlushEditor(active.sessionId);
  } catch (error) {
    resumeEditor(active);
    return {
      status: "failed",
      message: error instanceof Error ? error.message : "The editor could not be frozen.",
    };
  }
  let destination: Electron.SaveDialogReturnValue;
  try {
    destination = await dialog.showSaveDialog(mainWindow, {
      title: "Export PDF",
      defaultPath: active.filePath.replace(/\.html?$/i, ".pdf"),
      filters: [{ name: "PDF document", extensions: ["pdf"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
  } catch (error) {
    resumeEditor(frozen);
    return {
      status: "failed",
      message: error instanceof Error ? error.message : "The PDF destination could not be chosen.",
    };
  }
  if (destination.canceled || !destination.filePath) {
    resumeEditor(frozen);
    return { status: "cancelled" };
  }

  if (frozen.dirty || frozen.state === "conflict") {
    const save = await saveActiveDocument();
    if (save.status !== "saved") {
      resumeEditor(documents.getActiveSession());
      return {
        status: "failed",
        message: save.message ?? "The HTML document could not be saved before export.",
      };
    }
  }
  const printable = documents.getActiveSession();
  if (!printable) {
    return { status: "failed", message: "The document is no longer open." };
  }

  const pdfWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      session: session.fromPartition(DOCUMENT_PARTITION, { cache: false }),
    },
  });
  pdfWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  pdfWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  try {
    await pdfWindow.loadURL(printable.documentUrl);
    await pdfWindow.webContents
      .executeJavaScript(
        "Promise.race([document.fonts?.ready ?? Promise.resolve(), new Promise(r => setTimeout(r, 2500))])",
        true,
      )
      .catch(() => undefined);
    const bytes = await pdfWindow.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
    });
    await atomicWriteFile(destination.filePath, bytes);
    return { status: "exported", displayPath: destination.filePath };
  } catch (error) {
    return {
      status: "failed",
      message: error instanceof Error ? error.message : "PDF export failed.",
    };
  } finally {
    pdfWindow.destroy();
    resumeEditor(documents.getActiveSession());
  }
}

function setEditorBounds(bounds: EditorViewBounds): void {
  if (!mainWindow || !documentView || !documents.getActiveSession()) {
    return;
  }
  const contentBounds = mainWindow.getContentBounds();
  documentView.setBounds({
    x: Math.min(bounds.x, contentBounds.width),
    y: Math.min(bounds.y, contentBounds.height),
    width: Math.min(bounds.width, Math.max(0, contentBounds.width - bounds.x)),
    height: Math.min(bounds.height, Math.max(0, contentBounds.height - bounds.y)),
  });
}

function runEditorCommand(command: EditorCommand): boolean {
  const active = documents.getActiveSession();
  if (!active || active.mode !== "edit" || active.readOnly || !documentView) {
    return false;
  }
  documentView.webContents.focus();
  documentView.webContents.send("editor:run-command", command);
  return true;
}

function runEditorFindCommand(command: EditorFindCommand): boolean {
  const active = documents.getActiveSession();
  if (
    !active ||
    active.state === "missing" ||
    !documentView ||
    documentView.webContents.isDestroyed()
  ) {
    return false;
  }
  if (
    (command.name === "replace-current" || command.name === "replace-all") &&
    (active.mode !== "edit" ||
      active.readOnly ||
      active.state === "saving")
  ) {
    return false;
  }
  documentView.webContents.send("editor:run-find-command", command);
  return true;
}

function changeDocumentZoom(action: DocumentZoomAction): void {
  const active = documents.getActiveSession();
  if (
    !active ||
    active.state === "missing" ||
    !documentView ||
    documentView.webContents.isDestroyed()
  ) {
    return;
  }
  applyDocumentZoom(documentView.webContents, action);
}

function stopWorkspaceWatcher(): void {
  workspaceWatcher?.close();
  workspaceWatcher = undefined;
  if (workspaceRefreshTimer) {
    clearTimeout(workspaceRefreshTimer);
    workspaceRefreshTimer = undefined;
  }
}

async function refreshWorkspacePreservingRecovery(): Promise<WorkspaceSnapshot> {
  const active = documents.getActiveSession();
  if (
    active?.state === "conflict" &&
    !existsSync(active.filePath)
  ) {
    return workspace.snapshot();
  }
  return workspace.refresh();
}

function isInternalWorkspaceWrite(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]/);
  if (segments.includes(".html-writer-backups")) {
    return true;
  }
  return segments.some(
    (segment) =>
      /^\.html-writer-conversion-[A-Za-z0-9_-]+$/.test(segment) ||
      /^\..+\.html-writer-[A-Za-z0-9_-]+\.tmp$/.test(segment),
  );
}

function startWorkspaceWatcher(
  rootPath: string,
  snapshot: WorkspaceSnapshot,
): void {
  stopWorkspaceWatcher();
  const directFileRelativePath =
    snapshot.kind === "file"
      ? snapshot.documents.find(
          (document) => document.id === snapshot.selectedDocumentId,
        )?.relativePath
      : undefined;
  try {
    const watcher = watch(rootPath, { recursive: true }, (_event, filename) => {
      if (!filename) {
        return;
      }
      const relativePath = path.normalize(filename);
      if (
        isInternalWorkspaceWrite(relativePath) ||
        (directFileRelativePath &&
          relativePath !== path.normalize(directFileRelativePath))
      ) {
        return;
      }
      if (workspaceRefreshTimer) {
        clearTimeout(workspaceRefreshTimer);
      }
      workspaceRefreshTimer = setTimeout(() => {
        void (async () => {
          if (saveInProgress) {
            await saveInProgress;
          }
          const active = documents.getActiveSession();
          if (
            active &&
            relativePath === path.normalize(active.relativePath)
          ) {
            try {
              await suspendAndFlushEditor(active.sessionId);
            } catch {
              resumeEditor(documents.getActiveSession());
              return;
            }
            let outcome;
            try {
              outcome = await documents.checkExternalRevision();
            } catch {
              resumeEditor(documents.getActiveSession());
              return;
            }
            if (outcome.status === "reloaded") {
              await loadDocumentView(outcome.session);
              notifyDocumentState(outcome.session, "Reloaded an external file change.");
            } else if (outcome.status === "conflict") {
              resumeEditor(outcome.session);
              notifyDocumentState(
                outcome.session,
                "The file changed outside HTML Writer. Your edits were not overwritten.",
              );
            } else if (outcome.status === "missing") {
              hideDocumentView();
              notifyDocumentState(outcome.session, "The open file was removed.");
            } else {
              resumeEditor(outcome.session);
            }
          }
          const snapshot = await refreshWorkspacePreservingRecovery();
          sendToShell("workspace:changed", snapshot);
        })().catch(() => undefined);
      }, 220);
    });
    workspaceWatcher = watcher;
    watcher.on("error", () => {
      if (workspaceWatcher !== watcher) {
        return;
      }
      stopWorkspaceWatcher();
      try {
        const snapshot = workspace.snapshot();
        sendToShell("workspace:changed", {
          ...snapshot,
          warnings: [
            ...snapshot.warnings,
            {
              path: ".",
              message:
                "Automatic folder watching stopped after a filesystem error. Use Refresh to rescan.",
            },
          ],
        } satisfies WorkspaceSnapshot);
      } catch {
        // The workspace may have been replaced while the watcher failed.
      }
    });
  } catch {
    workspaceWatcher = undefined;
  }
}

function configureDocumentSession(): void {
  const documentSession = session.fromPartition(DOCUMENT_PARTITION, { cache: false });
  documentSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  documentSession.setPermissionCheckHandler(() => false);
  documentSession.webRequest.onBeforeRequest((details, callback) => {
    if (details.url.startsWith("html-writer://")) {
      callback({});
      return;
    }
    const passiveTypes = new Set(["image", "stylesheet", "font", "media"]);
    if (
      details.method === "GET" &&
      passiveTypes.has(details.resourceType) &&
      isSafePassiveRemoteAssetUrl(details.url)
    ) {
      callback({});
      return;
    }
    blockedAssetCount += 1;
    callback({ cancel: true });
  });
  documentSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    for (const header of Object.keys(requestHeaders)) {
      if (/^(cookie|authorization|proxy-authorization|origin|referer)$/i.test(header)) {
        delete requestHeaders[header];
      }
    }
    callback({ requestHeaders });
  });
  documentSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...details.responseHeaders };
    for (const header of Object.keys(responseHeaders)) {
      if (/^set-cookie2?$/i.test(header)) {
        delete responseHeaders[header];
      }
    }
    callback({ responseHeaders });
  });
}

function createWorkerEngineRunner(): ConversionEngineRunner {
  const workerRunner = new ConversionWorkerRunner();

  const progress = (
    analysisId: AnalysisId,
    value: number,
    message: string,
  ): void => {
    sendToShell("conversion:progress", {
      analysisId,
      progress: value,
      message,
    });
  };

  return {
    analyzeHtmlToMarkdown(source, options, context) {
      const progressId =
        context?.analysisId ?? (randomUUID() as AnalysisId);
      const run = workerRunner.analyzeHtmlToMarkdown(
        source,
        options,
        (value, message) => progress(progressId, value, message),
      );
      activeConversionRuns.set(progressId, run);
      progress(progressId, 0, "Starting HTML analysis…");
      if (context?.signal.aborted) {
        void cancelActiveAnalysis(progressId).catch(() => undefined);
      }
      return run.promise.finally(() => {
        if (activeConversionRuns.get(progressId) === run) {
          activeConversionRuns.delete(progressId);
        }
      });
    },
    analyzeMarkdownToHtml(source, options, context) {
      const progressId =
        context?.analysisId ?? (randomUUID() as AnalysisId);
      const run = workerRunner.analyzeMarkdownToHtml(
        source,
        options,
        (value, message) => progress(progressId, value, message),
      );
      activeConversionRuns.set(progressId, run);
      progress(progressId, 0, "Starting Markdown analysis…");
      if (context?.signal.aborted) {
        void cancelActiveAnalysis(progressId).catch(() => undefined);
      }
      return run.promise.finally(() => {
        if (activeConversionRuns.get(progressId) === run) {
          activeConversionRuns.delete(progressId);
        }
      });
    },
  };
}

function initializeConversionServices(): void {
  const builtinsRoot = app.isPackaged
    ? path.join(process.resourcesPath, "templates", "builtin")
    : path.join(app.getAppPath(), "src", "templates", "builtin");
  templates = new TemplateService({
    builtinsRoot,
    userTemplatesRoot: path.join(app.getPath("userData"), "templates"),
  });
  conversions = new ConversionService({
    workspace,
    templates,
    getDocumentSnapshot: (documentId) => {
      const active = documents.getActiveSession();
      return active?.documentId === documentId ? active : undefined;
    },
    engineRunner: createWorkerEngineRunner(),
  });
}

async function rememberConversionPreview(
  preview: ConversionPreview,
  context?: ConversionAnalysisContext,
): Promise<ConversionPreview> {
  if (context && !isCurrentConversionAnalysis(context)) {
    await conversions.cancelConversion(preview.id);
    throw new Error("The conversion analysis was superseded or cancelled.");
  }
  const superseded = [...conversionPreviews.keys()].filter(
    (conversionId) => conversionId !== preview.id,
  );
  for (const conversionId of superseded) {
    conversionPreviews.delete(conversionId);
    confirmedConversionDestinations.delete(conversionId);
  }
  await Promise.allSettled(
    superseded.map((conversionId) =>
      conversions.cancelConversion(conversionId),
    ),
  );
  if (context && !isCurrentConversionAnalysis(context)) {
    await conversions.cancelConversion(preview.id);
    throw new Error("The conversion analysis was superseded or cancelled.");
  }
  conversionPreviews.set(preview.id, preview);
  return preview;
}

function replayDeferredLifecycleRequest(): void {
  const shouldQuit = pendingAppQuit;
  const shouldClose = pendingWindowClose;
  pendingAppQuit = false;
  pendingWindowClose = false;
  if (!shouldQuit && !shouldClose) {
    return;
  }
  setImmediate(() => {
    if (shouldQuit) {
      app.quit();
    } else if (shouldClose) {
      mainWindow?.close();
    }
  });
}

async function chooseMarkdownImport() {
  if (!mainWindow) {
    return null;
  }
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: "Import Markdown",
    message: "Choose a Markdown file to analyze.",
    properties: ["openFile"],
    filters: [
      { name: "Markdown documents", extensions: ["md", "markdown"] },
    ],
  });
  if (selected.canceled || !selected.filePaths[0]) {
    return null;
  }
  return conversions.registerMarkdownSource(selected.filePaths[0]);
}

async function chooseMarkdownExportDestination(
  documentId: string,
) {
  if (!mainWindow) {
    return null;
  }
  const defaultPath = await conversions.getSuggestedDestination({
    direction: "html-to-markdown",
    documentId,
  });
  const selected = await dialog.showSaveDialog(mainWindow, {
    title: "Choose Markdown destination",
    defaultPath,
    filters: [{ name: "Markdown document", extensions: ["md", "markdown"] }],
    properties: ["createDirectory", "showOverwriteConfirmation"],
  });
  if (selected.canceled || !selected.filePath) {
    return null;
  }
  return conversions.registerDestination(selected.filePath, {
    overwrite: existsSync(selected.filePath),
  });
}

function destinationBlockerCanBeRetargeted(
  finding: ConversionPreview["findings"][number],
): boolean {
  return (
    finding.severity !== "blocker" ||
    finding.code === "destination-exists" ||
    finding.code === "destination-extension-invalid" ||
    finding.code === "asset-directory-collision"
  );
}

function conversionReportText(preview: ConversionPreview): string {
  const lines = [
    "HTML Writer Conversion Report",
    "",
    `Direction: ${preview.direction}`,
    `Source: ${preview.sourceLabel}`,
    `Destination: ${preview.destinationLabel}`,
    ...(preview.contentRootId
      ? [`Content root: ${preview.contentRootId}`]
      : []),
    ...(preview.template
      ? [`Template: ${preview.template.name} (${preview.template.version})`]
      : []),
    "",
    "Files",
    ...preview.files.map((file) => `- ${file}`),
    "",
    "Findings",
    ...(preview.findings.length === 0
      ? ["- None"]
      : preview.findings.map(
          (finding) =>
            `- [${finding.severity.toUpperCase()}] ${finding.message}${
              finding.source ? ` (${finding.source})` : ""
            }`,
        )),
    "",
  ];
  return lines.join("\n");
}

async function saveConversionReport(
  conversionId: ConversionId,
): Promise<ReportOutcome> {
  const preview = conversionPreviews.get(conversionId);
  if (!preview || !mainWindow) {
    return {
      status: "failed",
      message: "The conversion preview is no longer available.",
    };
  }
  const parsed = path.parse(preview.destinationLabel);
  const selected = await dialog.showSaveDialog(mainWindow, {
    title: "Save conversion report",
    defaultPath: path.join(
      parsed.dir,
      `${parsed.name}.conversion-report.txt`,
    ),
    filters: [{ name: "Text report", extensions: ["txt"] }],
    properties: ["createDirectory", "showOverwriteConfirmation"],
  });
  if (selected.canceled || !selected.filePath) {
    return { status: "cancelled" };
  }
  try {
    await atomicWriteFile(selected.filePath, conversionReportText(preview));
    return { status: "saved", displayPath: selected.filePath };
  } catch (error) {
    return {
      status: "failed",
      message:
        error instanceof Error ? error.message : "The report could not be saved.",
    };
  }
}

async function publishConversion(
  conversionId: ConversionId,
): Promise<ConversionOutcome> {
  if (conversionCommitInProgress) {
    return {
      status: "failed",
      conversionId,
      message: "Another conversion is already being published.",
    };
  }
  conversionCommitInProgress = true;
  try {
    const outcome = await conversions.commitConversion(conversionId);
    if (outcome.status === "committed" && outcome.openedDocumentId) {
      const active = documents.getActiveSession();
      if (active?.documentId === outcome.openedDocumentId) {
        const reloaded = await documents.discardAndReload();
        if (reloaded.status === "reloaded") {
          await loadDocumentView(reloaded.session);
          notifyDocumentState(
            reloaded.session,
            "Opened the generated HTML document.",
          );
        }
      }
    }
    return outcome;
  } finally {
    conversionCommitInProgress = false;
    replayDeferredLifecycleRequest();
  }
}

async function performCommitConversion(
  conversionId: ConversionId,
): Promise<ConversionOutcome> {
  const preview = conversionPreviews.get(conversionId);
  if (!preview) {
    return publishConversion(conversionId);
  }
  const activeDocument = documents.getActiveSession();
  if (activeDocument?.dirty) {
    try {
      if (
        await pathsReferToSameLocation(
          path.resolve(activeDocument.filePath),
          path.resolve(preview.destinationLabel),
          runtimePlatform,
        )
      ) {
        return {
          status: "failed",
          conversionId,
          message:
            "Save or discard the open document’s edits before replacing it with a conversion.",
        };
      }
    } catch (error) {
      return {
        status: "failed",
        conversionId,
        message:
          error instanceof Error
            ? `The conversion destination could not be verified: ${error.message}`
            : "The conversion destination could not be verified.",
      };
    }
  }
  if (
    confirmedConversionDestinations.has(conversionId) &&
    preview.canCommit
  ) {
    const outcome = await publishConversion(conversionId);
    conversionPreviews.delete(conversionId);
    confirmedConversionDestinations.delete(conversionId);
    return outcome;
  }
  const nonDestinationBlocker = preview.findings.find(
    (finding) => !destinationBlockerCanBeRetargeted(finding),
  );
  if (nonDestinationBlocker) {
    return {
      status: "failed",
      conversionId,
      message: nonDestinationBlocker.message,
    };
  }
  if (!mainWindow) {
    return {
      status: "failed",
      conversionId,
      message: "The application window is unavailable.",
    };
  }

  const extension =
    preview.direction === "html-to-markdown" ? ["md", "markdown"] : ["html", "htm"];
  const selected = await dialog.showSaveDialog(mainWindow, {
    title:
      preview.direction === "html-to-markdown"
        ? "Create Markdown snapshot"
        : "Create HTML document",
    message: "Nothing will be written until this destination is confirmed.",
    defaultPath: preview.destinationLabel,
    filters: [
      {
        name:
          preview.direction === "html-to-markdown"
            ? "Markdown document"
            : "HTML document",
        extensions: extension,
      },
    ],
    properties: ["createDirectory", "showOverwriteConfirmation"],
  });
  if (selected.canceled || !selected.filePath) {
    await conversions.cancelConversion(conversionId);
    conversionPreviews.delete(conversionId);
    confirmedConversionDestinations.delete(conversionId);
    return { status: "cancelled", conversionId };
  }

  try {
    const current = documents.getActiveSession();
    if (
      current?.dirty &&
      (await pathsReferToSameLocation(
        path.resolve(current.filePath),
        path.resolve(selected.filePath),
        runtimePlatform,
      ))
    ) {
      return {
        status: "failed",
        conversionId,
        message:
          "Save or discard the open document’s edits before replacing it with a conversion.",
      };
    }
    if (
      preview.canCommit &&
      !existsSync(selected.filePath) &&
      (await pathsReferToSameLocation(
        path.resolve(selected.filePath),
        path.resolve(preview.destinationLabel),
        runtimePlatform,
      ))
    ) {
      const outcome = await publishConversion(conversionId);
      conversionPreviews.delete(conversionId);
      return outcome;
    }
    const destination = await conversions.registerDestination(
      selected.filePath,
      { overwrite: existsSync(selected.filePath) },
    );
    const rebound = await rememberConversionPreview(
      await conversions.reanalyzeConversion(
        conversionId,
        destination.destinationHandle,
      ),
    );
    conversionPreviews.delete(conversionId);
    confirmedConversionDestinations.delete(conversionId);
    if (rebound.canCommit) {
      confirmedConversionDestinations.add(rebound.id);
    }
    const blocker = rebound.findings.find(
      (finding) => finding.severity === "blocker",
    );
    return {
      status: "invalidated",
      conversionId: rebound.id,
      preview: rebound,
      message: rebound.canCommit
        ? "Destination confirmed. Review the refreshed preflight, then create the file."
        : blocker?.message ??
          "The selected destination did not pass conversion preflight.",
    };
  } catch (error) {
    return {
      status: "failed",
      conversionId,
      message:
        error instanceof Error
          ? error.message
          : "The conversion could not be committed.",
    };
  }
}

async function commitConversion(
  conversionId: ConversionId,
): Promise<ConversionOutcome> {
  if (saveInProgress) {
    await saveInProgress;
  }
  const active = documents.getActiveSession();
  if (active) {
    try {
      await suspendAndFlushEditor(active.sessionId);
    } catch (error) {
      resumeEditor(active);
      throw error;
    }
  }
  try {
    return await performCommitConversion(conversionId);
  } finally {
    resumeEditor(documents.getActiveSession());
  }
}

async function installTemplatePack() {
  if (!mainWindow) {
    return null;
  }
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: "Install HTML Writer template",
    message:
      "Choose an unpacked .htmlwriter-template folder. It will be validated before installation.",
    properties: ["openDirectory"],
  });
  if (selected.canceled || !selected.filePaths[0]) {
    return null;
  }
  return templates.installTemplatePack(selected.filePaths[0]);
}

async function createTemplateFromCss(
  request: CreateTemplateFromCssRequest | undefined,
) {
  if (!mainWindow) {
    return null;
  }
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: "Create Template from CSS",
    message:
      "Select one or more CSS files plus any local fonts or images they reference.",
    properties: ["openFile", "multiSelections"],
  });
  if (selected.canceled) {
    return null;
  }
  const cssFiles = selected.filePaths.filter(
    (filePath) => path.extname(filePath).toLowerCase() === ".css",
  );
  if (cssFiles.length === 0) {
    throw new Error("Select at least one CSS file.");
  }
  const assets = selected.filePaths.filter(
    (filePath) => path.extname(filePath).toLowerCase() !== ".css",
  );
  const name =
    request?.name ??
    `${path.basename(cssFiles[0]!, path.extname(cssFiles[0]!))} Document`;
  return templates.createTemplateFromCss({
    name,
    cssFiles,
    assets,
    ...(request?.wrapperClass
      ? { wrapperClass: request.wrapperClass }
      : {}),
  });
}

async function registerDocumentProtocol(): Promise<void> {
  const documentSession = session.fromPartition(DOCUMENT_PARTITION, { cache: false });
  await registerHtmlWriterProtocol(documentSession.protocol, {
    getDocumentSession: (sessionId) => documents.getDocumentSession(sessionId),
    getAssetWorkspaceRoot: () => documents.getAssetWorkspaceRoot(),
  });
}

function isShellNavigation(url: string): boolean {
  try {
    const candidate = new URL(url);
    const expected = new URL(APP_SHELL_URL);
    return (
      candidate.protocol === expected.protocol &&
      candidate.hostname === expected.hostname &&
      candidate.pathname === expected.pathname &&
      candidate.search === ""
    );
  } catch {
    return false;
  }
}

async function createMainWindow(): Promise<void> {
  const documentSession = session.fromPartition(DOCUMENT_PARTITION, { cache: false });
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 760,
    minHeight: 560,
    title: "HTML Writer",
    backgroundColor: "#e7e7ea",
    ...windowChromeOptions(runtimePlatform),
    show: false,
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.setZoomFactor(1);
  await mainWindow.webContents.setVisualZoomLevelLimits(1, 1);
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isShellNavigation(url)) {
      event.preventDefault();
    }
  });

  documentView = new WebContentsView({
    webPreferences: {
      preload: DOCUMENT_VIEW_PRELOAD_WEBPACK_ENTRY,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      session: documentSession,
    },
  });
  documentView.setBackgroundColor("#e7e7ea");
  documentView.setVisible(false);
  documentView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  await documentView.webContents.setVisualZoomLevelLimits(1, 1);
  documentView.webContents.on("will-navigate", (event) => event.preventDefault());
  documentView.webContents.on("will-attach-webview", (event) => event.preventDefault());
  mainWindow.contentView.addChildView(documentView);

  mainWindow.on("close", (event) => {
    if (conversionCommitInProgress) {
      event.preventDefault();
      if (!pendingWindowClose) {
        pendingWindowClose = true;
        void dialog.showMessageBox(mainWindow!, {
          type: "info",
          buttons: ["OK"],
          title: "Conversion in progress",
          message: "HTML Writer is finishing the confirmed file publication.",
          detail: "The app will close as soon as the conversion finishes.",
        });
      }
      return;
    }
    if (allowWindowClose || allowAppQuit) {
      return;
    }
    event.preventDefault();
    void (async () => {
      if (await confirmUnsavedChanges("closing the app")) {
        allowWindowClose = true;
        mainWindow?.close();
      }
    })();
  });
  mainWindow.on("closed", () => {
    stopWorkspaceWatcher();
    documentView?.webContents.close();
    documentView = undefined;
    mainWindow = undefined;
    void cancelAllConversions();
    documents = new DocumentSessionService(workspace);
    latestEditorSelection = undefined;
    allowWindowClose = false;
    pendingWindowClose = false;
    syncApplicationChrome(undefined);
    for (const [token, waiter] of editorFlushWaiters) {
      clearTimeout(waiter.timeout);
      waiter.reject(new Error("The document editor closed before saving."));
      editorFlushWaiters.delete(token);
    }
  });

  await mainWindow.loadURL(APP_SHELL_URL);
  syncApplicationChrome(undefined);
  mainWindow.show();
}

async function ensureMainWindow(): Promise<BrowserWindow> {
  if (mainWindowCreation) {
    await mainWindowCreation;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) {
      mainWindow.show();
    }
    mainWindow.focus();
    return mainWindow;
  }
  if (!mainWindowCreation) {
    mainWindowCreation = createMainWindow().finally(() => {
      mainWindowCreation = undefined;
    });
  }
  await mainWindowCreation;
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error("HTML Writer could not create its main window.");
  }
  mainWindow.focus();
  return mainWindow;
}

function registerIpc(): void {
  ipcMain.handle("smoke:get-window-state", (event, capability: unknown) => {
    assertShellSender(event);
    const expectedCapability =
      process.env.HTML_WRITER_SMOKE_DIALOG_CAPABILITY;
    if (
      !app.isPackaged ||
      typeof capability !== "string" ||
      typeof expectedCapability !== "string"
    ) {
      throw new Error("Packaged smoke window state is unavailable.");
    }
    const actual = Buffer.from(capability, "utf8");
    const expected = Buffer.from(expectedCapability, "utf8");
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      throw new Error("Packaged smoke window-state capability is invalid.");
    }
    return {
      shellVisible: mainWindow?.isVisible() === true,
      shellMinimized: mainWindow?.isMinimized() === true,
      documentViewVisible: documentView?.getVisible() === true,
    };
  });
  ipcMain.handle("workspace:get-recent", (event) => {
    assertShellSender(event);
    return workspace.getRecentWorkspaces();
  });
  ipcMain.handle("workspace:choose-file", (event) => {
    assertShellSender(event);
    return chooseHtmlFile();
  });
  ipcMain.handle("workspace:choose", (event) => {
    assertShellSender(event);
    return chooseWorkspace();
  });
  ipcMain.handle("workspace:open-recent", async (event, handle: unknown) => {
    assertShellSender(event);
    const workspaceHandle = validateOpaqueId(handle, "workspace handle") as WorkspaceHandle;
    return openRecentWorkspace(workspaceHandle);
  });
  ipcMain.handle("workspace:refresh", async (event) => {
    assertShellSender(event);
    try {
      if (saveInProgress) {
        await saveInProgress;
      }
      const active = documents.getActiveSession();
      if (active) {
        await suspendAndFlushEditor(active.sessionId);
        const outcome = await documents.checkExternalRevision();
        if (outcome.status === "reloaded") {
          await loadDocumentView(outcome.session);
          notifyDocumentState(outcome.session, "Reloaded an external file change.");
        } else if (outcome.status === "conflict") {
          resumeEditor(outcome.session);
          notifyDocumentState(
            outcome.session,
            "The file changed outside HTML Writer. Your edits were not overwritten.",
          );
        } else if (outcome.status === "missing") {
          hideDocumentView();
          notifyDocumentState(outcome.session, "The open file was removed.");
        } else {
          resumeEditor(outcome.session);
        }
      }
      return await refreshWorkspacePreservingRecovery();
    } catch {
      resumeEditor(documents.getActiveSession());
      return null;
    }
  });
  ipcMain.handle("document:open", (event, documentId: unknown) => {
    assertShellSender(event);
    return openDocument(validateOpaqueId(documentId, "document ID"));
  });
  ipcMain.handle("document:save", (event) => {
    assertShellSender(event);
    return saveActiveDocument();
  });
  ipcMain.handle("document:save-as", (event) => {
    assertShellSender(event);
    return saveDocumentAs();
  });
  ipcMain.handle("document:discard-and-reload", (event) => {
    assertShellSender(event);
    return discardAndReloadDocument();
  });
  ipcMain.handle("document:export-pdf", (event) => {
    assertShellSender(event);
    return exportPdf();
  });
  ipcMain.handle("document:set-mode", (event, value: unknown) => {
    assertShellSender(event);
    const snapshot = documents.setMode(validateMode(value));
    documentView?.webContents.send("editor:set-mode", snapshot.mode);
    syncApplicationChrome(snapshot);
  });
  ipcMain.handle("editor:focus", (event) => {
    assertShellSender(event);
    if (!documentView || documentView.webContents.isDestroyed()) {
      return false;
    }
    documentView.webContents.focus();
    return true;
  });
  ipcMain.on("editor:set-bounds", (event, value: unknown) => {
    if (!isShellSender(event)) {
      return;
    }
    setEditorBounds(validateBounds(value));
  });
  ipcMain.handle("editor:run-command", (event, value: unknown) => {
    assertShellSender(event);
    return runEditorCommand(validateEditorCommand(value));
  });
  ipcMain.handle("editor:run-find-command", (event, value: unknown) => {
    assertShellSender(event);
    return runEditorFindCommand(validateEditorFindCommand(value));
  });

  ipcMain.on("editor:ready", (event) => {
    if (!isDocumentSender(event)) {
      return;
    }
    const active = documents.getActiveSession();
    if (active) {
      documentView?.webContents.send("editor:set-mode", active.mode);
    }
  });
  ipcMain.on("editor:patches-changed", (event, value: unknown) => {
    if (!isDocumentSender(event)) {
      return;
    }
    try {
      const payload = validateEditorPatchEnvelope(value);
      if (documents.getActiveSession()?.sessionId !== payload.sessionId) {
        return;
      }
      const snapshot = documents.setPendingPatches(
        payload.sessionId,
        payload.patches,
      );
      notifyDocumentState(snapshot);
    } catch (error) {
      const active = documents.getActiveSession();
      if (active) {
        const restore: EditorPatchEnvelope = {
          sessionId: active.sessionId,
          patches: [...active.pendingPatches],
        };
        documentView?.webContents.send("editor:restore-patches", restore);
        notifyDocumentState(
          active,
          `An unsafe structural edit was reverted: ${
            error instanceof Error ? error.message : "invalid edit"
          }`,
        );
      }
    }
  });
  ipcMain.on("editor:selection-state", (event, value: unknown) => {
    if (isDocumentSender(event)) {
      latestEditorSelection = value as EditorSelectionState;
      syncApplicationChrome();
      sendToShell("editor:selection-changed", value);
    }
  });
  ipcMain.on("editor:find-state", (event, value: unknown) => {
    if (!isDocumentSender(event)) {
      return;
    }
    try {
      const envelope = validateEditorFindEnvelope(value);
      if (documents.getActiveSession()?.sessionId !== envelope.sessionId) {
        return;
      }
      const {
        sessionId: _sessionId,
        ...state
      } = envelope;
      sendToShell("editor:find-changed", state satisfies EditorFindState);
    } catch {
      // Invalid or stale document-view state is ignored.
    }
  });
  ipcMain.on("editor:focus-boundary", (event, value: unknown) => {
    if (
      !isDocumentSender(event) ||
      (value !== "backward" && value !== "forward") ||
      !mainWindow ||
      mainWindow.isDestroyed()
    ) {
      return;
    }
    mainWindow.webContents.focus();
    sendToShell("editor:focus-boundary", value satisfies EditorFocusBoundary);
  });
  ipcMain.on("editor:patches-flushed", (event, value: unknown) => {
    if (!isDocumentSender(event)) {
      return;
    }
    let response: EditorFlushRequest;
    try {
      response = validateEditorFlushRequest(value);
    } catch {
      return;
    }
    const waiter = editorFlushWaiters.get(response.token);
    if (!waiter || waiter.sessionId !== response.sessionId) {
      return;
    }
    clearTimeout(waiter.timeout);
    editorFlushWaiters.delete(response.token);
    waiter.resolve();
  });
  ipcMain.on("editor:shortcut", (event, value: unknown) => {
    if (
      isDocumentSender(event) &&
      (value === "save" ||
        value === "toggle-mode" ||
        value === "link" ||
        value === "find" ||
        value === "find-next" ||
        value === "find-previous" ||
        value === "replace")
    ) {
      sendToShell("editor:shortcut", value);
    }
  });

  ipcMain.handle("conversion:list-templates", async (event) => {
    assertShellSender(event);
    return templates.listTemplates();
  });
  ipcMain.handle("conversion:choose-import", (event) => {
    assertShellSender(event);
    return chooseMarkdownImport();
  });
  ipcMain.handle(
    "conversion:choose-export-destination",
    (event, documentId: unknown) => {
      assertShellSender(event);
      return chooseMarkdownExportDestination(
        validateOpaqueId(documentId, "document ID"),
      );
    },
  );
  ipcMain.handle(
    "conversion:analyze-import",
    async (
      event,
      sourceHandle: unknown,
      templateId: unknown,
      destinationHandle: unknown,
      requestedAnalysisId: unknown,
    ) => {
      assertShellSender(event);
      const validatedSourceHandle = validateOpaqueId(
        sourceHandle,
        "source handle",
      ) as SourceHandle;
      const validatedTemplateId = validateTemplateId(templateId);
      const validatedDestinationHandle = validateOptionalOpaqueId(
        destinationHandle,
        "destination handle",
      ) as DestinationHandle | undefined;
      const validatedAnalysisId = validateOptionalOpaqueId(
        requestedAnalysisId,
        "analysis ID",
      ) as AnalysisId | undefined;
      const analysis = beginConversionAnalysis(
        "Preparing Markdown analysis…",
        validatedAnalysisId,
      );
      try {
        return await rememberConversionPreview(
          await conversions.analyzeMarkdownImport(
            validatedSourceHandle,
            validatedTemplateId,
            validatedDestinationHandle,
            analysis,
          ),
          analysis,
        );
      } finally {
        finishConversionAnalysis(analysis);
      }
    },
  );
  ipcMain.handle(
    "conversion:analyze-export",
    async (
      event,
      documentId: unknown,
      contentRootId: unknown,
      destinationHandle: unknown,
      options: unknown,
      requestedAnalysisId: unknown,
    ) => {
      assertShellSender(event);
      const validatedDocumentId = validateOpaqueId(
        documentId,
        "document ID",
      );
      const validatedContentRootId = validateContentRootId(contentRootId);
      const validatedDestinationHandle = validateOptionalOpaqueId(
        destinationHandle,
        "destination handle",
      ) as DestinationHandle | undefined;
      const validatedOptions = validateMarkdownExportOptions(options);
      const validatedAnalysisId = validateOptionalOpaqueId(
        requestedAnalysisId,
        "analysis ID",
      ) as AnalysisId | undefined;
      const analysis = beginConversionAnalysis(
        "Preparing HTML analysis…",
        validatedAnalysisId,
      );
      let frozenSessionId: string | undefined;
      try {
        if (saveInProgress) {
          await saveInProgress;
        }
        const active = documents.getActiveSession();
        if (active?.documentId === validatedDocumentId) {
          const frozen = await suspendAndFlushEditor(active.sessionId);
          frozenSessionId = frozen.sessionId;
        }
        return await rememberConversionPreview(
          await conversions.analyzeMarkdownExport(
            validatedDocumentId,
            validatedContentRootId,
            validatedDestinationHandle,
            validatedOptions,
            analysis,
          ),
          analysis,
        );
      } finally {
        const current = documents.getActiveSession();
        if (!frozenSessionId || current?.sessionId === frozenSessionId) {
          resumeEditor(current);
        }
        finishConversionAnalysis(analysis);
      }
    },
  );
  ipcMain.handle("conversion:commit", (event, id: unknown) => {
    assertShellSender(event);
    return commitConversion(
      validateOpaqueId(id, "conversion ID") as ConversionId,
    );
  });
  ipcMain.handle("conversion:cancel", async (event, id: unknown) => {
    assertShellSender(event);
    const cancellationId = validateOpaqueId(
      id,
      "conversion or analysis ID",
    );
    const analysisId = cancellationId as AnalysisId;
    if (
      activeConversionAnalyses.has(analysisId) ||
      activeConversionRuns.has(analysisId)
    ) {
      await cancelActiveAnalysis(analysisId);
    }
    const conversionId = cancellationId as ConversionId;
    await conversions.cancelConversion(conversionId);
    conversionPreviews.delete(conversionId);
    confirmedConversionDestinations.delete(conversionId);
  });
  ipcMain.handle("conversion:save-report", (event, id: unknown) => {
    assertShellSender(event);
    return saveConversionReport(
      validateOpaqueId(id, "conversion ID") as ConversionId,
    );
  });
  ipcMain.handle("conversion:install-template", (event) => {
    assertShellSender(event);
    return installTemplatePack();
  });
  ipcMain.handle(
    "conversion:create-template-from-css",
    (event, request: unknown) => {
      assertShellSender(event);
      return createTemplateFromCss(validateCreateTemplateRequest(request));
    },
  );
}

function installApplicationMenu(): void {
  const template = buildApplicationMenuTemplate(
    runtimePlatform,
    app.name,
    {
      openFile: () => void chooseHtmlFile(),
      openFolder: () => void chooseWorkspace(),
      save: () => void savePrimaryDocument(),
      saveAs: () => void saveDocumentAs(),
      exportPdf: () => void exportPdf(),
      quit: () => app.quit(),
      showAbout: () => app.showAboutPanel(),
      runEditorCommand: (command) => {
        runEditorCommand(command);
      },
      sendEditorShortcut: (shortcut) => {
        sendToShell("editor:shortcut", shortcut);
      },
      resetDocumentZoom: () => changeDocumentZoom("reset"),
      zoomDocumentIn: () => changeDocumentZoom("in"),
      zoomDocumentOut: () => changeDocumentZoom("out"),
    },
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  syncApplicationChrome();
}

app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
});
app.on("login", (event) => event.preventDefault());
app.on("before-quit", (event) => {
  if (conversionCommitInProgress) {
    event.preventDefault();
    pendingAppQuit = true;
    return;
  }
  if (allowAppQuit) {
    return;
  }
  event.preventDefault();
  if (quitConfirmationInProgress) {
    return;
  }
  quitConfirmationInProgress = true;
  void (async () => {
    try {
      if (await confirmUnsavedChanges("quitting the app")) {
        allowAppQuit = true;
        app.quit();
      }
    } finally {
      quitConfirmationInProgress = false;
    }
  })();
});

async function initializeApplication(): Promise<void> {
  workspace = new WorkspaceService(path.join(app.getPath("userData"), "preferences.json"));
  await workspace.initialize();
  documents = new DocumentSessionService(workspace);
  configureDocumentSession();
  await registerHtmlWriterAppProtocol(
    protocol,
    path.resolve(__dirname, "..", "renderer"),
  );
  await registerDocumentProtocol();
  initializeConversionServices();
  registerIpc();
  installApplicationMenu();
  await ensureMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      allowWindowClose = false;
      allowAppQuit = false;
      void ensureMainWindow();
    }
  });
}

void app.whenReady().then(initializeApplication);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
