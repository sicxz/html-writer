export type WorkspaceHandle = string;
export type DocumentId = string;
export type SourceHandle = string;
export type DestinationHandle = string;
export type AnalysisId = string;
export type ConversionId = string;
export type TemplateId = string;

export type DesktopPlatform = "macos" | "windows" | "other";
export type WorkspaceKind = "folder" | "file";
export type DocumentMode = "preview" | "edit";
export type DocumentState =
  | "saved"
  | "dirty"
  | "saving"
  | "conflict"
  | "read-only"
  | "missing";

export interface FileRevision {
  hash: string;
  mtimeMs: number;
  size: number;
}

export interface WorkspaceWarning {
  path?: string;
  message: string;
}

export interface RecentWorkspace {
  handle: WorkspaceHandle;
  kind: WorkspaceKind;
  name: string;
  displayPath: string;
  lastOpenedAt: string;
}

export interface DocumentSummary {
  id: DocumentId;
  name: string;
  relativePath: string;
  directory: string;
  depth: number;
  selected: boolean;
  state: DocumentState;
}

export interface WorkspaceSnapshot {
  handle: WorkspaceHandle;
  kind: WorkspaceKind;
  name: string;
  displayPath: string;
  documents: DocumentSummary[];
  warnings: WorkspaceWarning[];
  selectedDocumentId?: DocumentId;
}

export interface DocumentOpenResult {
  document: DocumentSummary;
  revision: FileRevision;
  mode: DocumentMode;
  readOnlyReason?: string;
  scriptCount: number;
  blockedAssetCount: number;
  viewAttached: boolean;
}

export interface SaveOutcome {
  status: "saved" | "cancelled" | "conflict" | "read-only" | "failed";
  revision?: FileRevision;
  message?: string;
  document?: DocumentSummary;
}

export interface DiscardAndReloadOutcome {
  status: "reloaded" | "missing" | "cancelled" | "not-in-conflict" | "failed";
  document?: DocumentOpenResult;
  message?: string;
}

export interface PdfOutcome {
  status: "exported" | "cancelled" | "failed";
  displayPath?: string;
  message?: string;
}

export interface ReportOutcome {
  status: "saved" | "cancelled" | "failed";
  displayPath?: string;
  message?: string;
}

export type EditorCommand =
  | { name: "bold" }
  | { name: "italic" }
  | { name: "underline" }
  | { name: "unordered-list" }
  | { name: "ordered-list" }
  | { name: "undo" }
  | { name: "redo" }
  | { name: "format-block"; value: "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" }
  | { name: "link"; href: string }
  | { name: "unlink" };

export type EditorFindCommand =
  | { name: "find"; query: string; matchCase: boolean }
  | { name: "find-next"; query: string; matchCase: boolean }
  | { name: "find-previous"; query: string; matchCase: boolean }
  | {
      name: "replace-current";
      query: string;
      replacement: string;
      matchCase: boolean;
    }
  | {
      name: "replace-all";
      query: string;
      replacement: string;
      matchCase: boolean;
    }
  | { name: "clear-find" };

export type EditorShortcut =
  | "save"
  | "toggle-mode"
  | "link"
  | "find"
  | "find-next"
  | "find-previous"
  | "replace";
export type EditorFocusBoundary = "backward" | "forward";

export interface EditorFindState {
  query: string;
  matchCase: boolean;
  matchCount: number;
  activeMatch: number;
  truncated: boolean;
  scopeAvailable: boolean;
  replaceAllowed: boolean;
  editingUnavailable: boolean;
  replacements?: number;
  sequence: number;
}

export interface EditorFindEnvelope extends EditorFindState {
  sessionId: string;
}

export interface EditorSelectionState {
  active: boolean;
  islandId?: string;
  block: "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "other";
  bold: boolean;
  italic: boolean;
  underline: boolean;
  linked: boolean;
  linkHref?: string;
  canToggleOrderedList: boolean;
  canToggleUnorderedList: boolean;
  orderedList: boolean;
  unorderedList: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface EditorViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EditorPatch {
  islandId: string;
  html: string;
}

export interface EditorPatchEnvelope {
  sessionId: string;
  patches: EditorPatch[];
}

export interface EditorFlushRequest {
  sessionId: string;
  token: string;
}

export interface TemplateManifest {
  schemaVersion: 1;
  id: TemplateId;
  name: string;
  version: string;
  description?: string;
  entry: string;
  preview: string;
  styles: string[];
}

export type ConversionSeverity = "info" | "warning" | "blocker";

export interface ConversionFinding {
  id: string;
  severity: ConversionSeverity;
  code: string;
  message: string;
  source?: string;
  line?: number;
  column?: number;
}

export interface ConversionAsset {
  kind: "content" | "template" | "remote";
  source: string;
  destination?: string;
  bytes?: number;
  hash?: string;
  status: "copy" | "reference" | "missing" | "blocked";
}

export interface MarkdownExportOptions {
  includeFrontMatter: boolean;
}

export interface ConversionContentRoot {
  id: string;
  tagName: string;
  label: string;
  textPreview: string;
}

export interface ConversionPreview {
  id: ConversionId;
  direction: "html-to-markdown" | "markdown-to-html";
  sourceLabel: string;
  destinationLabel: string;
  sourceRevision: string;
  destinationRevision?: string;
  template?: TemplateManifest;
  contentRootId?: string;
  contentRoots?: ConversionContentRoot[];
  previewKind: "markdown" | "html";
  preview: string;
  displayPreview?: string;
  files: string[];
  assets: ConversionAsset[];
  findings: ConversionFinding[];
  canCommit: boolean;
}

export interface ConversionOutcome {
  status: "committed" | "cancelled" | "invalidated" | "failed";
  conversionId: ConversionId;
  files?: string[];
  openedDocumentId?: DocumentId;
  message?: string;
  preview?: ConversionPreview;
}

export interface MarkdownImportChoice {
  sourceHandle: SourceHandle;
  displayPath: string;
  suggestedDestinationName: string;
}

export interface DestinationChoice {
  destinationHandle: DestinationHandle;
  displayPath: string;
}

export interface CreateTemplateFromCssRequest {
  name: string;
  wrapperClass?: string;
}

export interface HtmlWriterApi {
  readonly platform: DesktopPlatform;
  getRecentWorkspaces(): Promise<RecentWorkspace[]>;
  chooseHtmlFile(): Promise<WorkspaceSnapshot | null>;
  chooseWorkspace(): Promise<WorkspaceSnapshot | null>;
  openRecentWorkspace(handle: WorkspaceHandle): Promise<WorkspaceSnapshot | null>;
  refreshWorkspace(): Promise<WorkspaceSnapshot | null>;
  openDocument(documentId: DocumentId): Promise<DocumentOpenResult | null>;
  saveDocument(): Promise<SaveOutcome>;
  saveDocumentAs(): Promise<SaveOutcome>;
  discardAndReloadDocument(): Promise<DiscardAndReloadOutcome>;
  exportPdf(): Promise<PdfOutcome>;
  setDocumentMode(mode: DocumentMode): Promise<void>;
  setEditorBounds(bounds: EditorViewBounds): void;
  focusEditor(): Promise<boolean>;
  runEditorCommand(command: EditorCommand): Promise<boolean>;
  runEditorFindCommand(command: EditorFindCommand): Promise<boolean>;
  chooseMarkdownImport(): Promise<MarkdownImportChoice | null>;
  chooseMarkdownExportDestination(documentId: DocumentId): Promise<DestinationChoice | null>;
  analyzeMarkdownImport(
    sourceHandle: SourceHandle,
    templateId: TemplateId,
    destinationHandle?: DestinationHandle,
    analysisId?: AnalysisId,
  ): Promise<ConversionPreview>;
  analyzeMarkdownExport(
    documentId: DocumentId,
    contentRootId: string | undefined,
    destinationHandle: DestinationHandle | undefined,
    options: MarkdownExportOptions,
    analysisId?: AnalysisId,
  ): Promise<ConversionPreview>;
  commitConversion(conversionId: ConversionId): Promise<ConversionOutcome>;
  cancelConversion(conversionId: ConversionId | AnalysisId): Promise<void>;
  saveConversionReport(conversionId: ConversionId): Promise<ReportOutcome>;
  listTemplates(): Promise<TemplateManifest[]>;
  installTemplatePack(): Promise<TemplateManifest | null>;
  createTemplateFromCss(
    request?: CreateTemplateFromCssRequest,
  ): Promise<TemplateManifest | null>;
  onWorkspaceChanged(listener: (workspace: WorkspaceSnapshot) => void): () => void;
  onDocumentOpened(listener: (document: DocumentOpenResult) => void): () => void;
  onDocumentStateChanged(
    listener: (payload: {
      documentId: DocumentId;
      state: DocumentState;
      message?: string;
    }) => void,
  ): () => void;
  onEditorSelectionChanged(listener: (state: EditorSelectionState) => void): () => void;
  onEditorFindChanged(listener: (state: EditorFindState) => void): () => void;
  onEditorFocusBoundary(
    listener: (direction: EditorFocusBoundary) => void,
  ): () => void;
  onEditorShortcut(
    listener: (shortcut: EditorShortcut) => void,
  ): () => void;
  onConversionProgress(
    listener: (payload: { analysisId: AnalysisId; progress: number; message: string }) => void,
  ): () => void;
}

declare global {
  interface Window {
    htmlWriter: HtmlWriterApi;
  }
}
