import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

import type {
  ConversionOutcome,
  ConversionPreview,
  DestinationChoice,
  DiscardAndReloadOutcome,
  DocumentOpenResult,
  EditorFocusBoundary,
  HtmlWriterApi,
  MarkdownImportChoice,
  PdfOutcome,
  RecentWorkspace,
  ReportOutcome,
  SaveOutcome,
  TemplateManifest,
  WorkspaceSnapshot,
} from "./shared/contracts";
import { desktopPlatformFromNode } from "./shared/desktop-platform";

const INVOKE_CHANNELS = {
  getRecentWorkspaces: "workspace:get-recent",
  chooseHtmlFile: "workspace:choose-file",
  chooseWorkspace: "workspace:choose",
  openRecentWorkspace: "workspace:open-recent",
  refreshWorkspace: "workspace:refresh",
  openDocument: "document:open",
  saveDocument: "document:save",
  saveDocumentAs: "document:save-as",
  discardAndReloadDocument: "document:discard-and-reload",
  exportPdf: "document:export-pdf",
  setDocumentMode: "document:set-mode",
  focusEditor: "editor:focus",
  runEditorCommand: "editor:run-command",
  runEditorFindCommand: "editor:run-find-command",
  chooseMarkdownImport: "conversion:choose-import",
  chooseMarkdownExportDestination: "conversion:choose-export-destination",
  analyzeMarkdownImport: "conversion:analyze-import",
  analyzeMarkdownExport: "conversion:analyze-export",
  commitConversion: "conversion:commit",
  cancelConversion: "conversion:cancel",
  saveConversionReport: "conversion:save-report",
  listTemplates: "conversion:list-templates",
  installTemplatePack: "conversion:install-template",
  createTemplateFromCss: "conversion:create-template-from-css",
} as const;

const SEND_CHANNELS = {
  setEditorBounds: "editor:set-bounds",
} as const;

const EVENT_CHANNELS = {
  workspaceChanged: "workspace:changed",
  documentOpened: "document:opened",
  documentStateChanged: "document:state-changed",
  editorSelectionChanged: "editor:selection-changed",
  editorFindChanged: "editor:find-changed",
  editorFocusBoundary: "editor:focus-boundary",
  editorShortcut: "editor:shortcut",
  conversionProgress: "conversion:progress",
} as const;

type InvokeChannel = (typeof INVOKE_CHANNELS)[keyof typeof INVOKE_CHANNELS];
type SendChannel = (typeof SEND_CHANNELS)[keyof typeof SEND_CHANNELS];
type EventChannel = (typeof EVENT_CHANNELS)[keyof typeof EVENT_CHANNELS];

type WorkspaceChangedPayload = Parameters<
  Parameters<HtmlWriterApi["onWorkspaceChanged"]>[0]
>[0];
type DocumentOpenedPayload = Parameters<
  Parameters<HtmlWriterApi["onDocumentOpened"]>[0]
>[0];
type DocumentStateChangedPayload = Parameters<
  Parameters<HtmlWriterApi["onDocumentStateChanged"]>[0]
>[0];
type EditorSelectionChangedPayload = Parameters<
  Parameters<HtmlWriterApi["onEditorSelectionChanged"]>[0]
>[0];
type EditorFindChangedPayload = Parameters<
  Parameters<HtmlWriterApi["onEditorFindChanged"]>[0]
>[0];
type EditorFocusBoundaryPayload = EditorFocusBoundary;
type EditorShortcutPayload = Parameters<
  Parameters<HtmlWriterApi["onEditorShortcut"]>[0]
>[0];
type ConversionProgressPayload = Parameters<
  Parameters<HtmlWriterApi["onConversionProgress"]>[0]
>[0];

function invoke<TResult>(channel: InvokeChannel, ...args: unknown[]): Promise<TResult> {
  return ipcRenderer.invoke(channel, ...args) as Promise<TResult>;
}

function send(channel: SendChannel, ...args: unknown[]): void {
  ipcRenderer.send(channel, ...args);
}

function subscribe<TPayload>(
  channel: EventChannel,
  listener: (payload: TPayload) => void,
): () => void {
  const wrappedListener = (_event: IpcRendererEvent, payload: TPayload): void => {
    listener(payload);
  };

  ipcRenderer.on(channel, wrappedListener);
  return () => {
    ipcRenderer.removeListener(channel, wrappedListener);
  };
}

const htmlWriterApi: HtmlWriterApi = {
  platform: desktopPlatformFromNode(process.platform),
  getRecentWorkspaces: () =>
    invoke<RecentWorkspace[]>(INVOKE_CHANNELS.getRecentWorkspaces),
  chooseHtmlFile: () =>
    invoke<WorkspaceSnapshot | null>(INVOKE_CHANNELS.chooseHtmlFile),
  chooseWorkspace: () =>
    invoke<WorkspaceSnapshot | null>(INVOKE_CHANNELS.chooseWorkspace),
  openRecentWorkspace: (handle) =>
    invoke<WorkspaceSnapshot | null>(INVOKE_CHANNELS.openRecentWorkspace, handle),
  refreshWorkspace: () =>
    invoke<WorkspaceSnapshot | null>(INVOKE_CHANNELS.refreshWorkspace),
  openDocument: (documentId) =>
    invoke<DocumentOpenResult | null>(INVOKE_CHANNELS.openDocument, documentId),
  saveDocument: () => invoke<SaveOutcome>(INVOKE_CHANNELS.saveDocument),
  saveDocumentAs: () => invoke<SaveOutcome>(INVOKE_CHANNELS.saveDocumentAs),
  discardAndReloadDocument: () =>
    invoke<DiscardAndReloadOutcome>(INVOKE_CHANNELS.discardAndReloadDocument),
  exportPdf: () => invoke<PdfOutcome>(INVOKE_CHANNELS.exportPdf),
  setDocumentMode: (mode) =>
    invoke<void>(INVOKE_CHANNELS.setDocumentMode, mode),
  setEditorBounds: (bounds) => {
    send(SEND_CHANNELS.setEditorBounds, bounds);
  },
  focusEditor: () => invoke<boolean>(INVOKE_CHANNELS.focusEditor),
  runEditorCommand: (command) =>
    invoke<boolean>(INVOKE_CHANNELS.runEditorCommand, command),
  runEditorFindCommand: (command) =>
    invoke<boolean>(INVOKE_CHANNELS.runEditorFindCommand, command),
  chooseMarkdownImport: () =>
    invoke<MarkdownImportChoice | null>(INVOKE_CHANNELS.chooseMarkdownImport),
  chooseMarkdownExportDestination: (documentId) =>
    invoke<DestinationChoice | null>(
      INVOKE_CHANNELS.chooseMarkdownExportDestination,
      documentId,
    ),
  analyzeMarkdownImport: (
    sourceHandle,
    templateId,
    destinationHandle,
    analysisId,
  ) =>
    invoke<ConversionPreview>(
      INVOKE_CHANNELS.analyzeMarkdownImport,
      sourceHandle,
      templateId,
      destinationHandle,
      analysisId,
    ),
  analyzeMarkdownExport: (
    documentId,
    contentRootId,
    destinationHandle,
    options,
    analysisId,
  ) =>
    invoke<ConversionPreview>(
      INVOKE_CHANNELS.analyzeMarkdownExport,
      documentId,
      contentRootId,
      destinationHandle,
      options,
      analysisId,
    ),
  commitConversion: (conversionId) =>
    invoke<ConversionOutcome>(INVOKE_CHANNELS.commitConversion, conversionId),
  cancelConversion: (conversionId) =>
    invoke<void>(INVOKE_CHANNELS.cancelConversion, conversionId),
  saveConversionReport: (conversionId) =>
    invoke<ReportOutcome>(
      INVOKE_CHANNELS.saveConversionReport,
      conversionId,
    ),
  listTemplates: () =>
    invoke<TemplateManifest[]>(INVOKE_CHANNELS.listTemplates),
  installTemplatePack: () =>
    invoke<TemplateManifest | null>(INVOKE_CHANNELS.installTemplatePack),
  createTemplateFromCss: (request) =>
    invoke<TemplateManifest | null>(
      INVOKE_CHANNELS.createTemplateFromCss,
      request,
    ),
  onWorkspaceChanged: (listener) =>
    subscribe<WorkspaceChangedPayload>(EVENT_CHANNELS.workspaceChanged, listener),
  onDocumentOpened: (listener) =>
    subscribe<DocumentOpenedPayload>(EVENT_CHANNELS.documentOpened, listener),
  onDocumentStateChanged: (listener) =>
    subscribe<DocumentStateChangedPayload>(
      EVENT_CHANNELS.documentStateChanged,
      listener,
    ),
  onEditorSelectionChanged: (listener) =>
    subscribe<EditorSelectionChangedPayload>(
      EVENT_CHANNELS.editorSelectionChanged,
      listener,
    ),
  onEditorFindChanged: (listener) =>
    subscribe<EditorFindChangedPayload>(
      EVENT_CHANNELS.editorFindChanged,
      listener,
    ),
  onEditorFocusBoundary: (listener) =>
    subscribe<EditorFocusBoundaryPayload>(
      EVENT_CHANNELS.editorFocusBoundary,
      listener,
    ),
  onEditorShortcut: (listener) =>
    subscribe<EditorShortcutPayload>(EVENT_CHANNELS.editorShortcut, listener),
  onConversionProgress: (listener) =>
    subscribe<ConversionProgressPayload>(
      EVENT_CHANNELS.conversionProgress,
      listener,
    ),
};

contextBridge.exposeInMainWorld("htmlWriter", Object.freeze(htmlWriterApi));

const smokeWindowCapability =
  process.env.HTML_WRITER_SMOKE_DIALOG_CAPABILITY;
if (smokeWindowCapability) {
  contextBridge.exposeInMainWorld(
    "htmlWriterSmoke",
    Object.freeze({
      getWindowState: () =>
        ipcRenderer.invoke(
          "smoke:get-window-state",
          smokeWindowCapability,
        ),
    }),
  );
}
