import "./styles.css";

import type {
  AnalysisId,
  ConversionFinding,
  ConversionPreview,
  DocumentMode,
  DocumentOpenResult,
  DocumentState,
  EditorCommand,
  EditorFindCommand,
  EditorFindState,
  EditorSelectionState,
  EditorViewBounds,
  RecentWorkspace,
  TemplateManifest,
  WorkspaceSnapshot,
} from "./shared/contracts";
import {
  FIND_QUERY_MAX_LENGTH,
  FIND_REPLACEMENT_MAX_LENGTH,
} from "./shared/find-replace";
import { isSafeLinkHref } from "./shared/security";
import { formatShortcutLabel } from "./shared/desktop-platform";
import {
  derivePrimarySaveAction,
  dispatchPrimarySaveAction,
  savedCopyStatusAfterRecentRefresh,
  shouldAcceptDocumentOpenEvent,
  shouldFallbackToPreview,
  shouldPresentDocumentOpenEvent,
} from "./shared/document-actions";

function element<T extends Element>(selector: string): T {
  const match = document.querySelector<T>(selector);
  if (!match) {
    throw new Error(`Missing required interface element: ${selector}`);
  }
  return match;
}

const ui = {
  openFile: element<HTMLButtonElement>("#open-file-button"),
  emptyOpen: element<HTMLButtonElement>("#empty-open-button"),
  emptyOpenFolder: element<HTMLButtonElement>("#empty-open-folder-button"),
  refresh: element<HTMLButtonElement>("#refresh-button"),
  save: element<HTMLButtonElement>("#save-button"),
  pdf: element<HTMLButtonElement>("#pdf-button"),
  workspaceKicker: element<HTMLElement>("#workspace-kicker"),
  workspaceKindLabel: element<HTMLElement>("#workspace-kind-label"),
  headerDocument: element<HTMLElement>("#header-document"),
  workspaceName: element<HTMLElement>("#workspace-name"),
  workspacePath: element<HTMLElement>("#workspace-path"),
  documents: element<HTMLElement>("#document-list"),
  recentSection: element<HTMLElement>("#recent-section"),
  recentList: element<HTMLElement>("#recent-list"),
  documentKind: element<HTMLElement>("#document-kind"),
  documentPath: element<HTMLElement>("#document-path"),
  documentRevision: element<HTMLElement>("#document-revision"),
  documentState: element<HTMLElement>("#document-state"),
  modeControl: element<HTMLElement>("#mode-control"),
  editMode: element<HTMLButtonElement>("#edit-mode-button"),
  previewMode: element<HTMLButtonElement>("#preview-mode-button"),
  modeHelper: element<HTMLElement>("#mode-helper"),
  toolbar: element<HTMLElement>("#formatting-toolbar"),
  workspaceWarningBanner: element<HTMLElement>("#workspace-warning-banner"),
  workspaceWarningCount: element<HTMLElement>("#workspace-warning-count"),
  workspaceWarningList: element<HTMLUListElement>("#workspace-warning-list"),
  documentConflictBanner: element<HTMLElement>("#document-conflict-banner"),
  saveConflictCopy: element<HTMLButtonElement>("#save-conflict-copy-button"),
  discardConflict: element<HTMLButtonElement>("#discard-conflict-button"),
  findButton: element<HTMLButtonElement>("#find-button"),
  findPanel: element<HTMLElement>("#find-panel"),
  findInput: element<HTMLInputElement>("#find-input"),
  findResult: element<HTMLOutputElement>("#find-result"),
  matchCase: element<HTMLButtonElement>("#match-case-button"),
  findPrevious: element<HTMLButtonElement>("#find-previous-button"),
  findNext: element<HTMLButtonElement>("#find-next-button"),
  closeFind: element<HTMLButtonElement>("#close-find-button"),
  replaceField: element<HTMLElement>(".replace-field"),
  replaceInput: element<HTMLInputElement>("#replace-input"),
  findModeNote: element<HTMLElement>("#find-mode-note"),
  replace: element<HTMLButtonElement>("#replace-button"),
  replaceAll: element<HTMLButtonElement>("#replace-all-button"),
  formatBlock: element<HTMLSelectElement>("#format-block-select"),
  editorSurface: element<HTMLElement>("#editor-surface"),
  emptyState: element<HTMLElement>("#empty-state"),
  emptyTitle: element<HTMLElement>("#empty-title"),
  emptyDescription: element<HTMLElement>("#empty-description"),
  status: element<HTMLElement>("#status-message"),
  safety: element<HTMLElement>("#safety-message"),
  conversionToggle: element<HTMLButtonElement>("#conversion-toggle-button"),
  conversionDesk: element<HTMLElement>("#conversion-desk"),
  closeConversion: element<HTMLButtonElement>("#close-conversion-button"),
  conversionStart: element<HTMLElement>("#conversion-start"),
  conversionResult: element<HTMLElement>("#conversion-result"),
  conversionProgress: element<HTMLElement>("#conversion-progress"),
  conversionProgressLabel: element<HTMLElement>("#conversion-progress-label"),
  conversionProgressTrack: element<HTMLElement>("#conversion-progress-track"),
  conversionProgressBar: element<HTMLElement>("#conversion-progress-bar"),
  cancelAnalysis: element<HTMLButtonElement>("#cancel-analysis-button"),
  exportMarkdown: element<HTMLButtonElement>("#export-markdown-button"),
  frontMatter: element<HTMLInputElement>("#front-matter-option"),
  importMarkdown: element<HTMLButtonElement>("#import-markdown-button"),
  deskImportMarkdown: element<HTMLButtonElement>("#desk-import-markdown-button"),
  templateSelect: element<HTMLSelectElement>("#template-select"),
  installTemplate: element<HTMLButtonElement>("#install-template-button"),
  createTemplate: element<HTMLButtonElement>("#create-template-button"),
  previewTab: element<HTMLButtonElement>("#preview-tab"),
  findingsTab: element<HTMLButtonElement>("#findings-tab"),
  conversionPreview: element<HTMLElement>("#conversion-preview"),
  conversionFindings: element<HTMLElement>("#conversion-findings"),
  conversionSource: element<HTMLElement>("#conversion-source"),
  conversionDestination: element<HTMLElement>("#conversion-destination"),
  contentRootControl: element<HTMLElement>("#content-root-control"),
  contentRootSelect: element<HTMLSelectElement>("#content-root-select"),
  markdownPreview: element<HTMLElement>("#markdown-preview"),
  htmlPreview: element<HTMLIFrameElement>("#html-preview"),
  conversionFiles: element<HTMLElement>("#conversion-files"),
  findingCount: element<HTMLElement>("#finding-count"),
  findingList: element<HTMLElement>("#finding-list"),
  copyReport: element<HTMLButtonElement>("#copy-report-button"),
  saveReport: element<HTMLButtonElement>("#save-report-button"),
  cancelConversion: element<HTMLButtonElement>("#cancel-conversion-button"),
  commitConversion: element<HTMLButtonElement>("#commit-conversion-button"),
  linkDialog: element<HTMLDialogElement>("#link-dialog"),
  linkForm: element<HTMLFormElement>("#link-form"),
  linkInput: element<HTMLInputElement>("#link-input"),
  linkError: element<HTMLElement>("#link-error"),
  applyLink: element<HTMLButtonElement>("#apply-link-button"),
  removeLink: element<HTMLButtonElement>("#remove-link-button"),
  templateDialog: element<HTMLDialogElement>("#template-dialog"),
  templateForm: element<HTMLFormElement>("#template-form"),
  templateName: element<HTMLInputElement>("#template-name-input"),
  templateWrapper: element<HTMLInputElement>("#template-wrapper-input"),
  templateError: element<HTMLElement>("#template-error"),
  applyTemplate: element<HTMLButtonElement>("#apply-template-button"),
};

const desktopPlatform = window.htmlWriter.platform;
document.body.dataset.platform = desktopPlatform;
for (const control of document.querySelectorAll<HTMLElement>(
  "[data-shortcut-key]",
)) {
  const key = control.dataset.shortcutKey;
  if (!key) {
    continue;
  }
  const shortcut = formatShortcutLabel(desktopPlatform, {
    key,
    shift: control.dataset.shortcutShift === "true",
    alt: control.dataset.shortcutAlt === "true",
  });
  control.title = control.title + " (" + shortcut + ")";
}

ui.findInput.maxLength = FIND_QUERY_MAX_LENGTH;
ui.replaceInput.maxLength = FIND_REPLACEMENT_MAX_LENGTH;

let workspace: WorkspaceSnapshot | null = null;
let currentDocument: DocumentOpenResult | null = null;
let currentMode: DocumentMode = "preview";
let selection: EditorSelectionState | null = null;
let findState: EditorFindState | null = null;
let openingDocumentId: string | null = null;
let templates: TemplateManifest[] = [];
let conversion: ConversionPreview | null = null;
let pendingAnalysisId: string | null = null;
let conversionAnalysisGeneration = 0;
let boundsFrame: number | null = null;
const FIND_INPUT_DEBOUNCE_MS = 150;
let findInputTimer: number | null = null;
let dialogReturnFocus: HTMLElement | null = null;
let findReturnFocus: HTMLElement | null = null;
let conversionReturnFocus: HTMLElement | null = null;
let conversionBusyReturnFocus: HTMLElement | null = null;
let modeChangePending = false;
let conflictActionPending = false;
let editSurfaceFallbackPending = false;
let editSurfaceProbeAfterSequence: number | null = null;
let editingSurfaceUnavailable = false;
let exportAnalysis:
  | {
      documentId: string;
      includeFrontMatter: boolean;
    }
  | null = null;

type StatusTone = "info" | "success" | "warning" | "error";

function setStatus(message: string, tone: StatusTone = "info"): void {
  ui.status.textContent = message;
  ui.status.title = message;
  ui.status.dataset.tone = tone;
  ui.status.setAttribute("aria-live", tone === "error" ? "assertive" : "polite");
}

function activeShellElement(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
}

function canReceiveShellFocus(
  target: HTMLElement | null | undefined,
): target is HTMLElement {
  return Boolean(
    target?.isConnected &&
      !target.closest("[hidden]") &&
      !target.matches(":disabled") &&
      target.getAttribute("aria-disabled") !== "true" &&
      target.getClientRects().length > 0,
  );
}

function restoreShellFocus(
  preferred: HTMLElement | null,
  fallback?: HTMLElement | null,
): void {
  queueMicrotask(() => {
    for (const target of [preferred, fallback]) {
      if (canReceiveShellFocus(target)) {
        target.focus();
        return;
      }
    }
    if (currentDocument) {
      void window.htmlWriter.focusEditor();
    }
  });
}

function stateLabel(state: DocumentState): string {
  return {
    saved: "Saved",
    dirty: "Unsaved",
    saving: "Saving…",
    conflict: "Conflict",
    "read-only": "Read only",
    missing: "Missing",
  }[state];
}

function updateFindControls(): void {
  const hasQuery = ui.findInput.value.length > 0;
  const hasMatches = Boolean(findState && findState.matchCount > 0);
  const replaceAllowed = Boolean(
    findState?.replaceAllowed &&
      currentDocument &&
      currentMode === "edit" &&
      currentDocument.document.state !== "read-only" &&
      currentDocument.document.state !== "missing" &&
      currentDocument.document.state !== "saving",
  );

  ui.findButton.disabled =
    !currentDocument || currentDocument.document.state === "missing";
  ui.findPrevious.disabled = !hasMatches;
  ui.findNext.disabled = !hasMatches;
  ui.replaceField.hidden = !replaceAllowed;
  ui.replace.hidden = !replaceAllowed;
  ui.replaceAll.hidden = !replaceAllowed;
  ui.findModeNote.hidden = replaceAllowed;
  ui.findModeNote.textContent =
    currentDocument?.document.state === "read-only"
      ? "Read only · find only"
      : currentMode === "preview"
        ? "Preview · find only"
        : "Editing unavailable · find only";
  ui.replace.disabled = !replaceAllowed || !hasQuery || !hasMatches;
  ui.replaceAll.disabled =
    !replaceAllowed ||
    !hasQuery ||
    !hasMatches ||
    Boolean(findState?.truncated);
  ui.replaceAll.title = findState?.truncated
    ? "Refine the search before replacing every match"
    : "Replace every match";
}

function showFindState(state: EditorFindState): void {
  findState = state;
  ui.matchCase.setAttribute("aria-pressed", String(state.matchCase));
  if (!state.scopeAvailable) {
    ui.findResult.textContent = "No searchable text";
  } else if (!state.query) {
    ui.findResult.textContent = "Type to find";
  } else if (state.matchCount === 0) {
    ui.findResult.textContent = "No matches";
  } else {
    ui.findResult.textContent = `${state.activeMatch} of ${state.matchCount}${
      state.truncated ? "+ · refine to Replace All" : ""
    }`;
  }
  if (state.replacements !== undefined) {
    setStatus(
      state.replacements === 1
        ? "Replaced 1 occurrence."
        : `Replaced ${state.replacements} occurrences.`,
      state.replacements > 0 ? "success" : "info",
    );
  }
  updateFindControls();
}

function findCommand(
  name: Exclude<EditorFindCommand["name"], "clear-find">,
): EditorFindCommand {
  const query = ui.findInput.value;
  const matchCase = ui.matchCase.getAttribute("aria-pressed") === "true";
  if (name === "replace-current" || name === "replace-all") {
    return {
      name,
      query,
      matchCase,
      replacement: ui.replaceInput.value,
    };
  }
  return { name, query, matchCase };
}

async function runFind(
  name: Exclude<EditorFindCommand["name"], "clear-find">,
): Promise<void> {
  cancelScheduledFind();
  if (!currentDocument) {
    return;
  }
  try {
    await window.htmlWriter.runEditorFindCommand(findCommand(name));
  } catch (error) {
    setStatus(`Find failed: ${(error as Error).message}`, "error");
  }
}

function cancelScheduledFind(): void {
  if (findInputTimer !== null) {
    window.clearTimeout(findInputTimer);
    findInputTimer = null;
  }
}

function scheduleFind(): void {
  cancelScheduledFind();
  findInputTimer = window.setTimeout(() => {
    findInputTimer = null;
    void runFind("find");
  }, FIND_INPUT_DEBOUNCE_MS);
}

function setFindPanel(
  open: boolean,
  focus: "find" | "replace" = "find",
): void {
  const focusedBeforeChange = activeShellElement();
  const wasOpen = !ui.findPanel.hidden;
  const focusWasInside = Boolean(
    focusedBeforeChange && ui.findPanel.contains(focusedBeforeChange),
  );
  if (open && !wasOpen) {
    findReturnFocus = focusedBeforeChange;
  }
  ui.findPanel.hidden = !open;
  ui.findButton.setAttribute("aria-expanded", String(open));
  if (open && !ui.conversionDesk.hidden) {
    setConversionDesk(false);
  }
  updateFindControls();
  queueBoundsUpdate();

  if (open) {
    if (ui.findInput.value) {
      void runFind("find");
    }
    queueMicrotask(() => {
      const input = focus === "replace" && !ui.replaceField.hidden
        ? ui.replaceInput
        : ui.findInput;
      input.focus();
      input.select();
    });
  } else if (wasOpen) {
    cancelScheduledFind();
    void window.htmlWriter.runEditorFindCommand({ name: "clear-find" });
    findState = null;
    if (focusWasInside) {
      restoreShellFocus(findReturnFocus, ui.findButton);
    }
    findReturnFocus = null;
  }
}

function resetFindPresentation(): void {
  if (!ui.findPanel.hidden) {
    setFindPanel(false);
  } else {
    void window.htmlWriter.runEditorFindCommand({ name: "clear-find" });
  }
  ui.findInput.value = "";
  ui.replaceInput.value = "";
  ui.matchCase.setAttribute("aria-pressed", "false");
  ui.findResult.textContent = "Type to find";
  findState = null;
  updateFindControls();
}

function applyPrimarySaveAction(state: DocumentState): void {
  const action = derivePrimarySaveAction(currentDocument !== null, state);
  ui.save.dataset.command = action.command;
  ui.save.textContent = action.label;
  ui.save.title = `${action.title} (${formatShortcutLabel(desktopPlatform, {
    key: "S",
  })})`;
  ui.save.disabled = action.disabled || conflictActionPending;
  ui.save.classList.toggle(
    "is-emphasized",
    action.emphasized && !conflictActionPending,
  );
}

function updateConflictPresentation(state: DocumentState): void {
  const conflicted = currentDocument !== null && state === "conflict";
  ui.documentConflictBanner.hidden = !conflicted;
  ui.saveConflictCopy.disabled = !conflicted || conflictActionPending;
  ui.discardConflict.disabled = !conflicted || conflictActionPending;
  queueBoundsUpdate();
}

function setConflictActionsBusy(busy: boolean): void {
  conflictActionPending = busy;
  const state = currentDocument?.document.state ?? "saved";
  applyPrimarySaveAction(state);
  updateConflictPresentation(state);
}

function updateDocumentState(state: DocumentState, message?: string): void {
  ui.documentState.dataset.state = state;
  ui.documentState.textContent = stateLabel(state);
  ui.documentState.title =
    state === "saved"
      ? "All changes are saved."
      : state === "dirty"
        ? "This document has unsaved changes."
        : state === "saving"
          ? "Saving changes…"
          : message ?? stateLabel(state);
  if (currentDocument) {
    currentDocument.document.state = state;
  }
  applyPrimarySaveAction(state);
  updateConflictPresentation(state);
  updateFindControls();
  if (workspace?.selectedDocumentId) {
    const summary = workspace.documents.find(
      (document) => document.id === workspace?.selectedDocumentId,
    );
    if (summary) {
      summary.state = state;
      updateDocumentRow(summary);
    }
  }
  if (message) {
    setStatus(
      message,
      state === "conflict" || state === "missing"
        ? "error"
        : state === "read-only"
          ? "warning"
          : state === "saved"
            ? "success"
            : "info",
    );
  }
}

function documentButton(summary: WorkspaceSnapshot["documents"][number]): HTMLButtonElement {
  const item = document.createElement("button");
  item.className = "document-button";
  item.dataset.documentId = summary.id;
  item.type = "button";
  item.tabIndex = summary.selected ? 0 : -1;
  item.title = summary.relativePath;
  item.setAttribute("aria-current", summary.selected ? "page" : "false");
  item.innerHTML = `
    <span class="document-name"></span>
    <span class="document-status-dot" aria-label="${stateLabel(summary.state)}"></span>
  `;
  const name = item.querySelector<HTMLElement>(".document-name");
  const dot = item.querySelector<HTMLElement>(".document-status-dot");
  if (name) {
    name.textContent = summary.name;
  }
  if (dot) {
    dot.dataset.state = summary.state;
  }
  item.addEventListener("click", () => {
    if (!summary.selected) {
      void openDocument(summary.id);
    }
  });
  return item;
}

function updateDocumentRow(
  summary: WorkspaceSnapshot["documents"][number],
): void {
  const item = [
    ...ui.documents.querySelectorAll<HTMLButtonElement>(".document-button"),
  ].find((candidate) => candidate.dataset.documentId === summary.id);
  if (!item) {
    return;
  }
  item.setAttribute("aria-current", summary.selected ? "page" : "false");
  item.tabIndex = summary.selected ? 0 : item.tabIndex;
  const dot = item.querySelector<HTMLElement>(".document-status-dot");
  if (dot) {
    dot.dataset.state = summary.state;
    dot.setAttribute("aria-label", stateLabel(summary.state));
  }
}

function renderDocuments(snapshot: WorkspaceSnapshot): void {
  ui.documents.replaceChildren();
  const groups = new Map<string, WorkspaceSnapshot["documents"]>();
  for (const document of snapshot.documents) {
    const group = groups.get(document.directory) ?? [];
    group.push(document);
    groups.set(document.directory, group);
  }

  if (snapshot.documents.length === 0) {
    const empty = document.createElement("p");
    empty.className = "document-group-label";
    empty.textContent = "No .html or .htm files";
    ui.documents.append(empty);
    return;
  }

  let groupIndex = 0;
  for (const [directory, documents] of groups) {
    const section = document.createElement("section");
    section.className = "document-group";
    const label = document.createElement("p");
    label.className = "document-group-label";
    label.id = `document-group-${groupIndex}`;
    label.textContent = directory;
    section.setAttribute("aria-labelledby", label.id);
    section.append(label, ...documents.map(documentButton));
    ui.documents.append(section);
    groupIndex += 1;
  }
  const documentButtons = [
    ...ui.documents.querySelectorAll<HTMLButtonElement>(".document-button"),
  ];
  if (
    documentButtons.length > 0 &&
    !documentButtons.some((button) => button.tabIndex === 0)
  ) {
    documentButtons[0]!.tabIndex = 0;
  }
}

function renderWorkspaceWarnings(
  warnings: WorkspaceSnapshot["warnings"],
): number {
  const uniqueWarnings = [
    ...new Map(
      warnings.map((warning) => [
        JSON.stringify([warning.path ?? "", warning.message]),
        warning,
      ] as const),
    ).values(),
  ];
  ui.workspaceWarningList.replaceChildren();
  for (const warning of uniqueWarnings) {
    const item = document.createElement("li");
    const message = document.createElement("span");
    message.textContent = warning.message;
    item.append(message);
    if (warning.path) {
      const warningPath = document.createElement("code");
      warningPath.textContent = warning.path;
      warningPath.title = warning.path;
      item.append(warningPath);
    }
    ui.workspaceWarningList.append(item);
  }
  const warningCount = uniqueWarnings.length;
  ui.workspaceWarningCount.textContent = `${warningCount} warning${
    warningCount === 1 ? "" : "s"
  }`;
  ui.workspaceWarningBanner.hidden = warningCount === 0;
  queueBoundsUpdate();
  return warningCount;
}

function clearDocumentPresentation(): void {
  invalidateConversionForContext();
  resetFindPresentation();
  currentDocument = null;
  currentMode = "preview";
  editSurfaceProbeAfterSequence = null;
  editingSurfaceUnavailable = false;
  selection = null;
  document.body.dataset.document = "none";
  ui.editorSurface.dataset.empty = "true";
  ui.emptyState.hidden = false;
  ui.emptyTitle.textContent = "Edit the words. Keep the document.";
  ui.emptyDescription.textContent =
    "Open an HTML file and edit its copy without disturbing the design around it.";
  ui.emptyOpen.textContent = "Open HTML File";
  ui.headerDocument.textContent = "Choose a document";
  ui.documentPath.textContent = "No document selected";
  ui.documentRevision.textContent = "Revision unavailable";
  ui.documentState.dataset.state = "idle";
  ui.documentState.textContent = "No document";
  ui.documentState.title = "Open a document to begin.";
  conflictActionPending = false;
  applyPrimarySaveAction("saved");
  updateConflictPresentation("saved");
  ui.pdf.disabled = true;
  ui.editMode.disabled = true;
  ui.previewMode.disabled = true;
  ui.editMode.setAttribute("aria-pressed", "false");
  ui.previewMode.setAttribute("aria-pressed", "false");
  ui.conversionToggle.disabled = true;
  ui.findButton.disabled = true;
  ui.toolbar.hidden = true;
  ui.modeHelper.textContent = "Open a document to begin";
  ui.safety.textContent = "Scripts and form controls stay locked.";
  ui.conversionResult.hidden = true;
  ui.conversionStart.hidden = false;
  setConversionDesk(false);
}

function applyWorkspace(snapshot: WorkspaceSnapshot, announce = true): void {
  if (
    workspace?.handle !== snapshot.handle ||
    !snapshot.selectedDocumentId ||
    currentDocument?.document.id !== snapshot.selectedDocumentId
  ) {
    clearDocumentPresentation();
  }
  workspace = snapshot;
  ui.workspaceKicker.textContent = snapshot.name;
  ui.workspaceKindLabel.textContent =
    snapshot.kind === "file" ? "File" : "Workspace";
  ui.workspaceName.textContent = snapshot.name;
  ui.workspacePath.textContent = snapshot.displayPath;
  ui.workspacePath.title = snapshot.displayPath;
  ui.refresh.disabled = false;
  ui.refresh.title =
    snapshot.kind === "file" ? "Reload file" : "Refresh workspace";
  ui.refresh.setAttribute(
    "aria-label",
    snapshot.kind === "file" ? "Reload file" : "Refresh workspace",
  );
  renderDocuments(snapshot);
  const warningCount = renderWorkspaceWarnings(snapshot.warnings);
  if (snapshot.documents.length === 0) {
    ui.emptyTitle.textContent =
      snapshot.kind === "file" ? "HTML file unavailable" : "No HTML files found";
    ui.emptyDescription.textContent =
      snapshot.kind === "file"
        ? "The selected file could not be read. Restore it, then choose Reload File."
        : "This folder does not contain any .html or .htm documents. Choose another folder or add an HTML file, then refresh.";
    ui.emptyOpen.textContent =
      snapshot.kind === "file" ? "Open Another HTML File" : "Open HTML File";
  }
  if (!announce) {
    return;
  }
  if (warningCount > 0) {
    setStatus(
      `${snapshot.documents.length} document${snapshot.documents.length === 1 ? "" : "s"} · ${warningCount} warning${
        warningCount === 1 ? "" : "s"
      }.`,
      "warning",
    );
  } else {
    setStatus(
      snapshot.kind === "file"
        ? "HTML file ready."
        : `${snapshot.documents.length} HTML documents ready.`,
    );
  }
}

async function presentWorkspace(
  snapshot: WorkspaceSnapshot,
  announce = true,
): Promise<void> {
  applyWorkspace(snapshot, announce);
  const documentId = snapshot.kind === "file"
    ? snapshot.selectedDocumentId
    : undefined;
  if (
    !documentId ||
    currentDocument?.document.id === documentId ||
    openingDocumentId === documentId
  ) {
    return;
  }
  openingDocumentId = documentId;
  try {
    await openDocument(documentId);
  } finally {
    if (openingDocumentId === documentId) {
      openingDocumentId = null;
    }
  }
}

function renderRecent(items: RecentWorkspace[]): void {
  ui.recentList.replaceChildren();
  ui.recentSection.hidden = items.length === 0;
  for (const recent of items) {
    const button = document.createElement("button");
    button.className = "recent-button";
    button.dataset.kind = recent.kind;
    button.type = "button";
    button.title = recent.displayPath;
    button.textContent = recent.name;
    button.setAttribute(
      "aria-label",
      `Open recent ${recent.kind}: ${recent.name}`,
    );
    button.addEventListener("click", async () => {
      try {
        const snapshot = await window.htmlWriter.openRecentWorkspace(recent.handle);
        if (snapshot) {
          await presentWorkspace(snapshot);
          await loadRecentWorkspaces();
        }
      } catch (error) {
        setStatus(
          `Could not open recent item: ${(error as Error).message}`,
          "error",
        );
      }
    });
    ui.recentList.append(button);
  }
}

async function loadRecentWorkspaces(): Promise<void> {
  renderRecent(await window.htmlWriter.getRecentWorkspaces());
}

async function chooseLocation(
  openLocation: () => Promise<WorkspaceSnapshot | null>,
  label: "file" | "folder",
): Promise<void> {
  try {
    const snapshot = await openLocation();
    if (snapshot) {
      await presentWorkspace(snapshot);
      await loadRecentWorkspaces();
    }
  } catch (error) {
    setStatus(`Could not open ${label}: ${(error as Error).message}`, "error");
  }
}

async function chooseWorkspace(): Promise<void> {
  await chooseLocation(() => window.htmlWriter.chooseWorkspace(), "folder");
}

async function chooseHtmlFile(): Promise<void> {
  await chooseLocation(() => window.htmlWriter.chooseHtmlFile(), "file");
}

function setModePresentation(mode: DocumentMode): void {
  currentMode = mode;
  if (currentDocument) {
    currentDocument.mode = mode;
  }
  ui.editMode.setAttribute("aria-pressed", String(mode === "edit"));
  ui.previewMode.setAttribute("aria-pressed", String(mode === "preview"));
  ui.toolbar.hidden = mode !== "edit";
  ui.documentKind.textContent = mode === "edit" ? "HTML document, editing" : "HTML document, preview";
  ui.modeHelper.textContent = editingSurfaceUnavailable
    ? "Preview · editing unavailable"
    : mode === "edit"
      ? "Edit · text only"
      : "Preview · read only";
  ui.modeHelper.title = editingSurfaceUnavailable
    ? "This page does not expose any safely editable text, so HTML Writer kept it in Preview."
    : mode === "edit"
      ? "Only safely mapped text and links can be changed."
      : "The document is read-only. Scripts, forms, and navigation remain disabled.";
  updateFindControls();
}

function beginEditSurfaceProbe(): void {
  if (!currentDocument || currentMode !== "edit") {
    editSurfaceProbeAfterSequence = null;
    return;
  }
  editSurfaceProbeAfterSequence = findState?.sequence ?? 0;
  void window.htmlWriter.runEditorFindCommand(findCommand("find")).catch(() => {
    editSurfaceProbeAfterSequence = null;
  });
}

async function enforceEditingSurfaceAvailability(): Promise<void> {
  if (!currentDocument || modeChangePending || editSurfaceFallbackPending) {
    return;
  }
  const freshProbe = Boolean(
    findState &&
      editSurfaceProbeAfterSequence !== null &&
      findState.sequence > editSurfaceProbeAfterSequence,
  );
  if (!freshProbe) {
    return;
  }
  const unavailable = shouldFallbackToPreview(
    currentMode,
    currentDocument.document.state,
    findState,
    editSurfaceProbeAfterSequence,
  );
  editSurfaceProbeAfterSequence = null;
  if (!unavailable) {
    return;
  }

  editSurfaceFallbackPending = true;
  editingSurfaceUnavailable = true;
  setModeControlsBusy(true);
  try {
    await window.htmlWriter.setDocumentMode("preview");
    setModePresentation("preview");
    setStatus(
      "This page has no safely editable text. Preview remains active.",
      "warning",
    );
    queueBoundsUpdate();
  } catch (error) {
    ui.modeHelper.textContent = "Edit · editing unavailable";
    ui.modeHelper.title =
      "This page does not expose any safely editable text, and HTML Writer could not return it to Preview.";
    setStatus(
      `Editing is unavailable, and Preview could not be restored: ${(error as Error).message}`,
      "error",
    );
  } finally {
    editSurfaceFallbackPending = false;
    setModeControlsBusy(false);
  }
}

function presentOpenedDocument(
  opened: DocumentOpenResult,
  statusOverride?: { message: string; tone: StatusTone },
): void {
  editingSurfaceUnavailable = false;
  editSurfaceProbeAfterSequence = null;
  currentDocument = opened;
  document.body.dataset.document = "open";
  currentMode = opened.mode;
  workspace = workspace
    ? {
        ...workspace,
        selectedDocumentId: opened.document.id,
        documents: workspace.documents.map((document) => ({
          ...document,
          selected: document.id === opened.document.id,
        })),
      }
    : workspace;
  if (workspace) {
    renderDocuments(workspace);
  }
  ui.editorSurface.dataset.empty = "false";
  ui.emptyState.hidden = true;
  ui.headerDocument.textContent = opened.document.name;
  ui.documentPath.textContent = opened.document.relativePath;
  const revision = opened.revision.hash.slice(0, 7).toUpperCase();
  ui.documentRevision.textContent = `Revision ${revision}`;
  ui.documentRevision.title = `Source revision ${revision}`;
  ui.editMode.disabled = opened.document.state === "read-only";
  ui.previewMode.disabled = false;
  ui.pdf.disabled = false;
  ui.findButton.disabled = opened.document.state === "missing";
  ui.conversionToggle.disabled = false;
  setModePresentation(opened.mode);
  updateDocumentState(opened.document.state);
  const safetyDetails: string[] = [];
  if (opened.scriptCount > 0) {
    safetyDetails.push(
      `${opened.scriptCount} page script${opened.scriptCount === 1 ? "" : "s"} preserved but disabled`,
    );
  } else {
    safetyDetails.push("Scripts, forms, frames, and navigation stay locked");
  }
  if (opened.blockedAssetCount > 0) {
    safetyDetails.push(
      `${opened.blockedAssetCount} unsafe asset request${
        opened.blockedAssetCount === 1 ? "" : "s"
      } blocked`,
    );
  }
  ui.safety.textContent = `${safetyDetails.join(" · ")}.`;
  setStatus(
    statusOverride?.message ??
      (opened.readOnlyReason
        ? `Opened read-only: ${opened.readOnlyReason}`
        : `Opened ${opened.document.name}.`),
    statusOverride?.tone ?? (opened.readOnlyReason ? "warning" : "success"),
  );
  queueBoundsUpdate();
  if (opened.mode === "edit" && opened.document.state !== "read-only") {
    beginEditSurfaceProbe();
  }
}

async function openDocument(documentId: string): Promise<void> {
  try {
    if (currentDocument?.document.id !== documentId) {
      resetFindPresentation();
    }
    setStatus("Opening document…");
    const opened = await window.htmlWriter.openDocument(documentId);
    if (!opened) {
      setStatus("Document switch cancelled.");
      return;
    }
    if (!shouldPresentDocumentOpenEvent(currentDocument, opened)) {
      return;
    }
    presentOpenedDocument(opened);
  } catch (error) {
    setStatus(`Could not open document: ${(error as Error).message}`, "error");
  }
}

async function saveDocumentInPlace(): Promise<void> {
  if (!currentDocument) {
    return;
  }
  const previousState = currentDocument.document.state;
  updateDocumentState("saving");
  try {
    const outcome = await window.htmlWriter.saveDocument();
    if (outcome.status === "saved" && outcome.revision) {
      currentDocument.revision = outcome.revision;
      ui.documentRevision.textContent = `Revision ${outcome.revision.hash.slice(0, 7).toUpperCase()}`;
      updateDocumentState("saved", "Saved with a pre-save backup.");
      return;
    }
    if (outcome.status === "conflict") {
      updateDocumentState("conflict", outcome.message);
      return;
    }
    if (outcome.status === "read-only") {
      updateDocumentState(
        "read-only",
        outcome.message ?? "This document cannot be changed safely.",
      );
      return;
    }
    const reportedState = outcome.document?.state;
    const currentState = currentDocument.document.state;
    const restoredState =
      reportedState && reportedState !== "saving"
        ? reportedState
        : currentState !== "saving"
          ? currentState
          : previousState === "saving"
            ? "dirty"
            : previousState;
    updateDocumentState(
      restoredState,
      outcome.message ??
        (outcome.status === "cancelled"
          ? "Save cancelled."
          : "The document could not be saved."),
    );
  } catch (error) {
    updateDocumentState("dirty", `Save failed: ${(error as Error).message}`);
  }
}

async function saveDocumentCopy(
  returnFocus: HTMLElement | null = activeShellElement(),
): Promise<void> {
  if (!currentDocument || conflictActionPending) {
    return;
  }
  setConflictActionsBusy(true);
  setStatus("Choose where to save the copy…");
  let shouldRestoreFocus = false;
  try {
    const outcome = await window.htmlWriter.saveDocumentAs();
    if (outcome.status === "saved") {
      if (
        outcome.document &&
        currentDocument?.document.id !== outcome.document.id
      ) {
        await openDocument(outcome.document.id);
      }
      const savedStatus = await savedCopyStatusAfterRecentRefresh(
        outcome.document?.name ?? "the HTML copy",
        loadRecentWorkspaces,
      );
      setStatus(savedStatus.message, savedStatus.tone);
      return;
    }
    shouldRestoreFocus = true;
    if (currentDocument) {
      updateDocumentState(currentDocument.document.state);
    }
    setStatus(
      outcome.message ??
        (outcome.status === "cancelled"
          ? "Save a Copy cancelled. Your edits are unchanged."
          : "The document copy could not be saved."),
      outcome.status === "cancelled" ? "info" : "error",
    );
  } catch (error) {
    shouldRestoreFocus = true;
    if (currentDocument) {
      updateDocumentState(currentDocument.document.state);
    }
    setStatus(`Save a Copy failed: ${(error as Error).message}`, "error");
  } finally {
    setConflictActionsBusy(false);
    if (shouldRestoreFocus) {
      restoreShellFocus(returnFocus, ui.saveConflictCopy);
    }
  }
}

async function discardAndReloadDocument(
  returnFocus: HTMLElement | null = activeShellElement(),
): Promise<void> {
  if (!currentDocument || conflictActionPending) {
    return;
  }
  setConflictActionsBusy(true);
  setStatus("Waiting for reload confirmation…");
  let shouldRestoreFocus = false;
  try {
    const outcome = await window.htmlWriter.discardAndReloadDocument();
    if (outcome.status === "reloaded" && outcome.document) {
      presentOpenedDocument(outcome.document, {
        message:
          outcome.message ??
          "Discarded your edits and reloaded the version on disk.",
        tone: "success",
      });
      await window.htmlWriter.focusEditor();
      return;
    }
    if (outcome.status === "missing") {
      if (currentDocument) {
        updateDocumentState("missing");
      }
      setStatus(
        outcome.message ?? "The source file is no longer available.",
        "error",
      );
      return;
    }

    shouldRestoreFocus = true;
    if (currentDocument) {
      updateDocumentState(currentDocument.document.state);
    }
    setStatus(
      outcome.message ??
        (outcome.status === "cancelled"
          ? "Reload cancelled. Your unsaved edits are unchanged."
          : "The document could not be reloaded."),
      outcome.status === "failed" ? "error" : "info",
    );
  } catch (error) {
    shouldRestoreFocus = true;
    if (currentDocument) {
      updateDocumentState(currentDocument.document.state);
    }
    setStatus(`Reload failed: ${(error as Error).message}`, "error");
  } finally {
    setConflictActionsBusy(false);
    if (shouldRestoreFocus) {
      restoreShellFocus(returnFocus, ui.discardConflict);
    }
  }
}

async function runPrimarySaveAction(): Promise<void> {
  const state = currentDocument?.document.state ?? "saved";
  await dispatchPrimarySaveAction(currentDocument !== null, state, {
    save: saveDocumentInPlace,
    saveCopy: saveDocumentCopy,
  });
}

async function exportPdf(): Promise<void> {
  if (!currentDocument) {
    return;
  }
  setStatus("Preparing PDF…");
  try {
    const outcome = await window.htmlWriter.exportPdf();
    setStatus(
      outcome.status === "exported"
        ? `PDF exported to ${outcome.displayPath}.`
        : outcome.message ?? "PDF export cancelled.",
      outcome.status === "exported"
        ? "success"
        : outcome.status === "failed"
          ? "error"
          : "info",
    );
  } catch (error) {
    setStatus(`PDF export failed: ${(error as Error).message}`, "error");
  }
}

function setModeControlsBusy(busy: boolean): void {
  modeChangePending = busy;
  ui.modeControl.setAttribute("aria-busy", String(busy));
  for (const button of [ui.editMode, ui.previewMode]) {
    if (busy) {
      button.setAttribute("aria-disabled", "true");
    } else {
      button.removeAttribute("aria-disabled");
    }
  }
}

async function changeMode(mode: DocumentMode): Promise<void> {
  if (!currentDocument || currentMode === mode || modeChangePending) {
    return;
  }
  const previousMode = currentMode;
  editingSurfaceUnavailable = false;
  editSurfaceProbeAfterSequence = null;
  setModeControlsBusy(true);
  setStatus(mode === "edit" ? "Entering Edit…" : "Preparing clean Preview…");
  try {
    await window.htmlWriter.setDocumentMode(mode);
    setModePresentation(mode);
    setStatus(
      mode === "edit"
        ? "Edit mode · only safely mapped text can change."
        : "Preview mode · read-only with scripts and controls disabled.",
    );
    queueBoundsUpdate();
    if (mode === "edit") {
      beginEditSurfaceProbe();
    }
  } catch (error) {
    setModePresentation(previousMode);
    setStatus(
      `Could not switch to ${mode === "edit" ? "Edit" : "Preview"}: ${
        (error as Error).message
      }`,
      "error",
    );
  } finally {
    setModeControlsBusy(false);
    void enforceEditingSurfaceAvailability();
  }
}

function applyEditorBounds(bounds: EditorViewBounds): void {
  document.body.dataset.editorView =
    bounds.width === 0 && bounds.height === 0 ? "suspended" : "visible";
  window.htmlWriter.setEditorBounds(bounds);
}

function queueBoundsUpdate(): void {
  if (boundsFrame !== null) {
    return;
  }
  boundsFrame = requestAnimationFrame(() => {
    boundsFrame = null;
    const dialogOpen = ui.linkDialog.open || ui.templateDialog.open;
    if (
      dialogOpen ||
      (!ui.conversionDesk.hidden &&
        getComputedStyle(ui.conversionDesk).position === "absolute")
    ) {
      applyEditorBounds({ x: 0, y: 0, width: 0, height: 0 });
      return;
    }
    const bounds = ui.editorSurface.getBoundingClientRect();
    applyEditorBounds({
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
  });
}

function refreshToolbarTabStops(preferred?: HTMLElement): void {
  const controls = [
    ...ui.toolbar.querySelectorAll<
      HTMLButtonElement | HTMLSelectElement
    >("button, select"),
  ];
  const enabled = controls.filter((control) => !control.disabled);
  const target =
    (preferred && enabled.includes(preferred as HTMLButtonElement)
      ? preferred
      : enabled.find((control) => control.tabIndex === 0)) ??
    enabled[0];
  for (const control of controls) {
    control.tabIndex = control === target ? 0 : -1;
  }
}

function updateSelectionState(state: EditorSelectionState): void {
  selection = state;
  const states: Partial<Record<EditorCommand["name"], boolean>> = {
    bold: state.bold,
    italic: state.italic,
    underline: state.underline,
    "unordered-list": state.unorderedList,
    "ordered-list": state.orderedList,
  };
  for (const button of ui.toolbar.querySelectorAll<HTMLButtonElement>(
    "[data-command]",
  )) {
    const name = button.dataset.command as EditorCommand["name"];
    const active = name === "link" ? state.linked : states[name] ?? false;
    button.dataset.active = String(active);
    if (name === "link") {
      const label = state.linked ? "Edit link" : "Add link";
      button.removeAttribute("aria-pressed");
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-label", label);
      button.title = `${label} (${formatShortcutLabel(desktopPlatform, { key: "K" })})`;
    } else if (Object.hasOwn(states, name)) {
      button.setAttribute("aria-pressed", String(active));
    }
    button.disabled =
      name === "undo"
        ? !state.canUndo
        : name === "redo"
          ? !state.canRedo
          : name === "unordered-list"
            ? !state.active || !state.canToggleUnorderedList
            : name === "ordered-list"
              ? !state.active || !state.canToggleOrderedList
          : !state.active;
  }
  ui.formatBlock.disabled = !state.active || state.block === "other";
  if (state.block !== "other") {
    ui.formatBlock.value = state.block;
  }
  refreshToolbarTabStops();
}

async function runSimpleCommand(name: EditorCommand["name"]): Promise<void> {
  if (!currentDocument || currentMode !== "edit") {
    return;
  }
  if (name === "link") {
    ui.linkError.textContent = "";
    ui.linkInput.setAttribute("aria-invalid", "false");
    ui.linkInput.value = selection?.linkHref ?? "";
    ui.removeLink.hidden = !selection?.linked;
    dialogReturnFocus =
      ui.toolbar.querySelector<HTMLElement>('[data-command="link"]');
    applyEditorBounds({ x: 0, y: 0, width: 0, height: 0 });
    ui.linkDialog.showModal();
    queueMicrotask(() => ui.linkInput.focus());
    return;
  }
  await window.htmlWriter.runEditorCommand({ name } as EditorCommand);
}

function setConversionDesk(open: boolean): void {
  const focusedBeforeChange = activeShellElement();
  const wasOpen = !ui.conversionDesk.hidden;
  const focusWasInside = Boolean(
    focusedBeforeChange && ui.conversionDesk.contains(focusedBeforeChange),
  );
  if (open && !wasOpen) {
    conversionReturnFocus = focusedBeforeChange;
  }
  ui.conversionDesk.hidden = !open;
  ui.conversionToggle.setAttribute("aria-expanded", String(open));
  queueBoundsUpdate();
  if (open && !wasOpen) {
    queueMicrotask(() => {
      if (!ui.conversionProgress.hidden && !ui.cancelAnalysis.disabled) {
        ui.cancelAnalysis.focus();
      } else {
        ui.conversionDesk
          .querySelector<HTMLElement>(".desk-header h2")
          ?.focus();
      }
    });
  } else if (!open && wasOpen) {
    if (focusWasInside) {
      restoreShellFocus(conversionReturnFocus, ui.conversionToggle);
    }
    conversionReturnFocus = null;
  }
}

async function loadTemplates(): Promise<void> {
  templates = await window.htmlWriter.listTemplates();
  ui.templateSelect.replaceChildren();
  for (const template of templates) {
    const option = document.createElement("option");
    option.value = template.id;
    option.textContent = `${template.name} · ${template.version}`;
    ui.templateSelect.append(option);
  }
}

interface ConversionBusyOptions {
  cancellable?: boolean;
  focusProgress?: boolean;
  restoreProgressFocus?: boolean;
}

function setConversionBusy(
  busy: boolean,
  message = "Analyzing…",
  options: ConversionBusyOptions = {},
): void {
  const {
    cancellable = true,
    focusProgress = false,
    restoreProgressFocus = true,
  } = options;
  const focusedBeforeChange = activeShellElement();
  const focusWasInProgress = Boolean(
    focusedBeforeChange && ui.conversionProgress.contains(focusedBeforeChange),
  );
  ui.conversionProgress.hidden = !busy;
  ui.conversionProgressLabel.textContent = message;
  ui.conversionDesk.setAttribute("aria-busy", String(busy));
  ui.conversionProgressTrack.toggleAttribute("data-indeterminate", busy);
  ui.conversionProgressBar.style.removeProperty("width");
  ui.conversionProgressTrack.removeAttribute("aria-valuenow");
  ui.cancelConversion.disabled = busy && !cancellable;
  ui.cancelAnalysis.disabled = busy && !cancellable;
  ui.cancelAnalysis.hidden = !busy || !cancellable;
  ui.closeConversion.disabled = busy && !cancellable;
  if (busy && cancellable && focusProgress) {
    conversionBusyReturnFocus = focusedBeforeChange;
    ui.cancelAnalysis.focus();
  }
  ui.exportMarkdown.disabled = busy;
  ui.deskImportMarkdown.disabled = busy;
  ui.importMarkdown.disabled = busy;
  ui.installTemplate.disabled = busy;
  ui.createTemplate.disabled = busy;
  ui.templateSelect.disabled = busy;
  ui.contentRootSelect.disabled = busy;
  ui.frontMatter.disabled = busy;
  if (busy) {
    ui.commitConversion.disabled = true;
  } else if (focusWasInProgress && restoreProgressFocus) {
    restoreShellFocus(conversionBusyReturnFocus, ui.exportMarkdown);
    conversionBusyReturnFocus = null;
  }
}

function beginConversionAnalysis(
  message: string,
): { generation: number; analysisId: AnalysisId } {
  const generation = ++conversionAnalysisGeneration;
  const analysisId = crypto.randomUUID() as AnalysisId;
  const previousConversionId = conversion?.id;
  conversion = null;
  pendingAnalysisId = analysisId;
  if (previousConversionId) {
    void window.htmlWriter
      .cancelConversion(previousConversionId)
      .catch(() => undefined);
  }
  setStatus(message);
  setConversionBusy(true, message, { focusProgress: true });
  ui.conversionResult.hidden = true;
  ui.conversionStart.hidden = false;
  return { generation, analysisId };
}

async function acceptConversionAnalysis(
  generation: number,
  preview: ConversionPreview,
  expectedDocumentId?: string,
): Promise<boolean> {
  if (
    generation !== conversionAnalysisGeneration ||
    (expectedDocumentId !== undefined &&
      currentDocument?.document.id !== expectedDocumentId)
  ) {
    await window.htmlWriter.cancelConversion(preview.id);
    return false;
  }
  renderConversionPreview(preview);
  conversionBusyReturnFocus = null;
  setStatus("Analysis complete.", "success");
  restoreShellFocus(ui.previewTab, ui.closeConversion);
  return true;
}

function findingText(finding: ConversionFinding): string {
  const location = finding.source
    ? ` (${finding.source}${finding.line ? `:${finding.line}` : ""})`
    : "";
  return `[${finding.severity.toUpperCase()}] ${finding.message}${location}`;
}

function isolatedHtmlPreview(html: string): string {
  const policy =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; " +
    "font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; " +
    "object-src 'none'; script-src 'none'; form-action 'none'; base-uri 'none'";
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
  return /<head(?:\s[^>]*)?>/i.test(html)
    ? html.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${meta}`)
    : `${meta}${html}`;
}

function renderConversionPreview(preview: ConversionPreview): void {
  conversion = preview;
  pendingAnalysisId = null;
  ui.conversionStart.hidden = true;
  ui.conversionResult.hidden = false;
  ui.conversionSource.textContent = preview.sourceLabel;
  ui.conversionSource.title = preview.sourceLabel;
  ui.conversionDestination.textContent = preview.destinationLabel;
  ui.conversionDestination.title = preview.destinationLabel;
  ui.contentRootSelect.replaceChildren();
  const roots = preview.contentRoots ?? [];
  ui.contentRootControl.hidden =
    preview.direction !== "html-to-markdown" || roots.length < 2;
  for (const root of roots) {
    const option = document.createElement("option");
    option.value = root.id;
    option.textContent = `${root.label} — ${root.textPreview || "No text preview"}`;
    option.selected = root.id === preview.contentRootId;
    ui.contentRootSelect.append(option);
  }
  ui.findingCount.textContent = String(preview.findings.length);
  ui.markdownPreview.hidden = preview.previewKind !== "markdown";
  ui.htmlPreview.hidden = preview.previewKind !== "html";
  if (preview.previewKind === "markdown") {
    ui.markdownPreview.textContent = preview.preview;
    ui.htmlPreview.removeAttribute("srcdoc");
  } else {
    ui.htmlPreview.srcdoc = isolatedHtmlPreview(
      preview.displayPreview ?? preview.preview,
    );
    ui.markdownPreview.textContent = "";
  }

  ui.conversionFiles.replaceChildren();
  for (const file of preview.files) {
    const item = document.createElement("li");
    item.textContent = file;
    ui.conversionFiles.append(item);
  }

  ui.findingList.replaceChildren();
  for (const severityName of ["blocker", "warning", "info"] as const) {
    const group = preview.findings.filter(
      (finding) => finding.severity === severityName,
    );
    if (group.length === 0) {
      continue;
    }
    const heading = document.createElement("h3");
    heading.className = "finding-group-heading";
    heading.textContent = `${severityName} · ${group.length}`;
    ui.findingList.append(heading);
    for (const finding of group) {
      const item = document.createElement("article");
      item.className = "finding";
      const severity = document.createElement("span");
      severity.className = "finding-severity";
      severity.dataset.severity = finding.severity;
      severity.textContent = finding.severity;
      const message = document.createElement("p");
      message.textContent = finding.message;
      item.append(severity, message);
      ui.findingList.append(item);
    }
  }
  if (preview.findings.length === 0) {
    const message = document.createElement("p");
    message.textContent = "No conversion losses found.";
    ui.findingList.append(message);
  }
  const canRetarget = preview.findings.every(
    (finding) =>
      finding.severity !== "blocker" ||
      finding.code === "destination-exists" ||
      finding.code === "destination-extension-invalid" ||
      finding.code === "asset-directory-collision",
  );
  ui.commitConversion.disabled = !preview.canCommit && !canRetarget;
  ui.commitConversion.textContent =
    !preview.canCommit && canRetarget
      ? "Choose Destination"
      : preview.direction === "html-to-markdown"
        ? "Create Markdown"
        : "Create HTML";
  showConversionTab("preview");
  setConversionBusy(false, "Analyzing…", { restoreProgressFocus: false });
}

function showConversionTab(tab: "preview" | "findings"): void {
  const previewSelected = tab === "preview";
  ui.previewTab.setAttribute("aria-selected", String(previewSelected));
  ui.findingsTab.setAttribute("aria-selected", String(!previewSelected));
  ui.previewTab.tabIndex = previewSelected ? 0 : -1;
  ui.findingsTab.tabIndex = previewSelected ? -1 : 0;
  ui.conversionPreview.hidden = !previewSelected;
  ui.conversionFindings.hidden = previewSelected;
}

async function startMarkdownExport(): Promise<void> {
  if (!currentDocument) {
    return;
  }
  setConversionDesk(true);
  const { generation, analysisId } = beginConversionAnalysis(
    "Analyzing HTML content…",
  );
  const request = {
    documentId: currentDocument.document.id,
    includeFrontMatter: ui.frontMatter.checked,
  };
  exportAnalysis = request;
  try {
    const preview = await window.htmlWriter.analyzeMarkdownExport(
      request.documentId,
      undefined,
      undefined,
      { includeFrontMatter: request.includeFrontMatter },
      analysisId,
    );
    await acceptConversionAnalysis(generation, preview, request.documentId);
  } catch (error) {
    if (generation === conversionAnalysisGeneration) {
      setConversionBusy(false);
      setStatus(`Markdown analysis failed: ${(error as Error).message}`, "error");
    }
  }
}

async function startMarkdownImport(): Promise<void> {
  setConversionDesk(true);
  exportAnalysis = null;
  const { generation, analysisId } = beginConversionAnalysis(
    "Choose a Markdown file…",
  );
  try {
    if (templates.length === 0) {
      await loadTemplates();
    }
    const selected = await window.htmlWriter.chooseMarkdownImport();
    if (!selected) {
      if (generation === conversionAnalysisGeneration) {
        setConversionBusy(false);
      }
      return;
    }
    const templateId = ui.templateSelect.value || templates[0]?.id;
    if (!templateId) {
      throw new Error("No valid HTML template is installed.");
    }
    if (generation !== conversionAnalysisGeneration) {
      return;
    }
    setConversionBusy(true, "Analyzing Markdown content…");
    const preview = await window.htmlWriter.analyzeMarkdownImport(
      selected.sourceHandle,
      templateId,
      undefined,
      analysisId,
    );
    await acceptConversionAnalysis(generation, preview);
  } catch (error) {
    if (generation === conversionAnalysisGeneration) {
      setConversionBusy(false);
      setStatus(`Markdown analysis failed: ${(error as Error).message}`, "error");
    }
  }
}

async function cancelConversion(): Promise<void> {
  conversionAnalysisGeneration += 1;
  const conversionId = pendingAnalysisId ?? conversion?.id;
  try {
    if (conversionId) {
      await window.htmlWriter.cancelConversion(conversionId);
    }
  } catch (error) {
    setStatus(
      `Could not cancel conversion cleanly: ${(error as Error).message}`,
      "warning",
    );
  } finally {
    resetConversionPresentation();
  }
}

function resetConversionPresentation(): void {
  conversion = null;
  pendingAnalysisId = null;
  exportAnalysis = null;
  ui.conversionResult.hidden = true;
  ui.conversionStart.hidden = false;
  ui.htmlPreview.removeAttribute("srcdoc");
  ui.markdownPreview.textContent = "";
  setConversionBusy(false, "Analyzing…", { restoreProgressFocus: false });
  setConversionDesk(false);
}

function invalidateConversionForContext(): void {
  conversionAnalysisGeneration += 1;
  const conversionId = pendingAnalysisId ?? conversion?.id;
  resetConversionPresentation();
  if (conversionId) {
    void window.htmlWriter
      .cancelConversion(conversionId)
      .catch(() => undefined);
  }
}

async function commitConversion(): Promise<void> {
  if (!conversion) {
    return;
  }
  const requestedConversionId = conversion.id;
  setConversionBusy(true, "Writing staged files…", { cancellable: false });
  try {
    const outcome = await window.htmlWriter.commitConversion(
      requestedConversionId,
    );
    if (outcome.preview) {
      renderConversionPreview(outcome.preview);
      setStatus(outcome.message ?? "Review the refreshed conversion preview.");
      return;
    }
    if (outcome.status === "committed") {
      setStatus(
        outcome.message ??
          `Created ${outcome.files?.join(", ") ?? "conversion output"}.`,
        outcome.message ? "warning" : "success",
      );
      conversion = null;
      ui.conversionResult.hidden = true;
      ui.conversionStart.hidden = false;
      setConversionDesk(false);
      if (workspace) {
        applyWorkspace((await window.htmlWriter.refreshWorkspace()) ?? workspace);
      }
      if (outcome.openedDocumentId) {
        await openDocument(outcome.openedDocumentId);
      }
      return;
    }
    if (outcome.status === "cancelled") {
      resetConversionPresentation();
      setStatus("Conversion cancelled. Nothing was written.");
      return;
    }
    if (outcome.status === "invalidated") {
      resetConversionPresentation();
      setStatus(
        outcome.message ??
          "The conversion inputs changed. Analyze the document again.",
      );
      return;
    }
    setStatus(
      outcome.message ?? `Conversion ${outcome.status}.`,
      outcome.status === "failed" ? "error" : "warning",
    );
    if (outcome.conversionId !== requestedConversionId) {
      conversion = null;
      ui.conversionResult.hidden = true;
      ui.conversionStart.hidden = false;
    }
  } catch (error) {
    setStatus(`Could not write conversion: ${(error as Error).message}`, "error");
  } finally {
    setConversionBusy(false);
  }
}

ui.openFile.addEventListener("click", () => void chooseHtmlFile());
ui.emptyOpen.addEventListener("click", () => void chooseHtmlFile());
ui.emptyOpenFolder.addEventListener("click", () => void chooseWorkspace());
ui.findButton.addEventListener("click", () => {
  setFindPanel(ui.findPanel.hidden);
});
ui.closeFind.addEventListener("click", () => setFindPanel(false));
ui.findInput.addEventListener("input", scheduleFind);
ui.matchCase.addEventListener("click", () => {
  const next = ui.matchCase.getAttribute("aria-pressed") !== "true";
  ui.matchCase.setAttribute("aria-pressed", String(next));
  void runFind("find");
});
ui.findPrevious.addEventListener("click", () => void runFind("find-previous"));
ui.findNext.addEventListener("click", () => void runFind("find-next"));
ui.replace.addEventListener("click", () => void runFind("replace-current"));
ui.replaceAll.addEventListener("click", () => void runFind("replace-all"));
ui.findPanel.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    setFindPanel(false);
    return;
  }
  if (event.key !== "Enter") {
    return;
  }
  if (
    event.target === ui.replaceInput &&
    !event.metaKey &&
    !event.shiftKey
  ) {
    event.preventDefault();
    void runFind("replace-current");
    return;
  }
  if (event.target === ui.findInput) {
    event.preventDefault();
    void runFind(event.shiftKey ? "find-previous" : "find-next");
  }
});
ui.documents.addEventListener("keydown", (event) => {
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
    return;
  }
  const buttons = [
    ...ui.documents.querySelectorAll<HTMLButtonElement>(".document-button"),
  ];
  if (buttons.length === 0) {
    return;
  }
  event.preventDefault();
  const currentIndex = Math.max(
    0,
    buttons.indexOf(event.target as HTMLButtonElement),
  );
  const nextIndex =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? buttons.length - 1
        : event.key === "ArrowDown"
          ? Math.min(buttons.length - 1, currentIndex + 1)
          : Math.max(0, currentIndex - 1);
  const next = buttons[nextIndex];
  if (next) {
    for (const button of buttons) {
      button.tabIndex = button === next ? 0 : -1;
    }
    next.focus();
  }
});
ui.refresh.addEventListener("click", async () => {
  ui.refresh.disabled = true;
  try {
    const refreshed = await window.htmlWriter.refreshWorkspace();
    if (refreshed) {
      applyWorkspace(refreshed);
    }
  } catch (error) {
    setStatus(
      `Could not refresh the workspace: ${(error as Error).message}`,
      "error",
    );
  } finally {
    ui.refresh.disabled = workspace === null;
  }
});
ui.save.addEventListener("click", () => void runPrimarySaveAction());
ui.saveConflictCopy.addEventListener("click", () =>
  void saveDocumentCopy(ui.saveConflictCopy),
);
ui.discardConflict.addEventListener("click", () =>
  void discardAndReloadDocument(ui.discardConflict),
);
ui.pdf.addEventListener("click", () => void exportPdf());
ui.editMode.addEventListener("click", () => void changeMode("edit"));
ui.previewMode.addEventListener("click", () => void changeMode("preview"));
ui.conversionToggle.addEventListener("click", () => {
  setConversionDesk(ui.conversionDesk.hidden);
});
ui.closeConversion.addEventListener("click", () => void cancelConversion());
ui.cancelAnalysis.addEventListener("click", () => void cancelConversion());
ui.exportMarkdown.addEventListener("click", () => void startMarkdownExport());
ui.importMarkdown.addEventListener("click", () => void startMarkdownImport());
ui.deskImportMarkdown.addEventListener("click", () => void startMarkdownImport());
ui.previewTab.addEventListener("click", () => showConversionTab("preview"));
ui.findingsTab.addEventListener("click", () => showConversionTab("findings"));
for (const tab of [ui.previewTab, ui.findingsTab]) {
  tab.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const tabs = [ui.previewTab, ui.findingsTab];
    const currentIndex = tabs.indexOf(tab);
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? tabs.length - 1
          : event.key === "ArrowRight"
            ? (currentIndex + 1) % tabs.length
            : (currentIndex - 1 + tabs.length) % tabs.length;
    const next = tabs[nextIndex]!;
    showConversionTab(next === ui.previewTab ? "preview" : "findings");
    next.focus();
  });
}
ui.contentRootSelect.addEventListener("change", async () => {
  if (!conversion || !exportAnalysis) {
    return;
  }
  const request = exportAnalysis;
  const previousId = conversion.id;
  const { generation, analysisId } = beginConversionAnalysis(
    "Reanalyzing the selected content root…",
  );
  const selectedRootId = ui.contentRootSelect.value;
  try {
    await window.htmlWriter.cancelConversion(previousId);
    const preview = await window.htmlWriter.analyzeMarkdownExport(
      request.documentId,
      selectedRootId,
      undefined,
      { includeFrontMatter: request.includeFrontMatter },
      analysisId,
    );
    await acceptConversionAnalysis(generation, preview, request.documentId);
  } catch (error) {
    if (generation === conversionAnalysisGeneration) {
      setConversionBusy(false);
      setStatus(
        `Content-root analysis failed: ${(error as Error).message}`,
        "error",
      );
    }
  }
});
ui.cancelConversion.addEventListener("click", () => void cancelConversion());
ui.commitConversion.addEventListener("click", () => void commitConversion());
ui.copyReport.addEventListener("click", async () => {
  if (!conversion) {
    return;
  }
  try {
    await navigator.clipboard.writeText(
      conversion.findings.map(findingText).join("\n"),
    );
    setStatus("Conversion report copied.", "success");
  } catch (error) {
    setStatus(`Could not copy the report: ${(error as Error).message}`, "error");
  }
});
ui.saveReport.addEventListener("click", async () => {
  if (!conversion) {
    return;
  }
  try {
    const outcome = await window.htmlWriter.saveConversionReport(conversion.id);
    if (outcome.status === "saved") {
      setStatus(`Saved conversion report to ${outcome.displayPath}.`, "success");
    } else if (outcome.status === "failed") {
      setStatus(
        outcome.message ?? "Could not save the conversion report.",
        "error",
      );
    }
  } catch (error) {
    setStatus(
      `Could not save the conversion report: ${(error as Error).message}`,
      "error",
    );
  }
});
ui.installTemplate.addEventListener("click", async () => {
  try {
    const installed = await window.htmlWriter.installTemplatePack();
    if (installed) {
      await loadTemplates();
      ui.templateSelect.value = installed.id;
      setStatus(`Installed template ${installed.name}.`, "success");
    }
  } catch (error) {
    setStatus(
      `Could not install the template: ${(error as Error).message}`,
      "error",
    );
  }
});
ui.createTemplate.addEventListener("click", async () => {
  ui.templateError.textContent = "";
  ui.templateName.setAttribute("aria-invalid", "false");
  ui.templateWrapper.setAttribute("aria-invalid", "false");
  ui.templateName.value = "Custom Document";
  ui.templateWrapper.value = "";
  dialogReturnFocus = ui.createTemplate;
  applyEditorBounds({ x: 0, y: 0, width: 0, height: 0 });
  ui.templateDialog.showModal();
  queueMicrotask(() => ui.templateName.select());
});
ui.templateName.addEventListener("input", () => {
  ui.templateName.setAttribute("aria-invalid", "false");
  ui.templateError.textContent = "";
});
ui.templateWrapper.addEventListener("input", () => {
  ui.templateWrapper.setAttribute("aria-invalid", "false");
  ui.templateError.textContent = "";
});
ui.templateForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = ui.templateName.value.trim();
  const wrapperClass = ui.templateWrapper.value.trim();
  if (!name) {
    ui.templateError.textContent = "Enter a template name.";
    ui.templateName.setAttribute("aria-invalid", "true");
    ui.templateName.focus();
    return;
  }
  if (
    wrapperClass &&
    !/^-?(?:[A-Za-z_]|[^\0-\x7F])(?:[A-Za-z0-9_-]|[^\0-\x7F])*$/.test(
      wrapperClass,
    )
  ) {
    ui.templateError.textContent =
      "Use one CSS class name without a leading period.";
    ui.templateWrapper.setAttribute("aria-invalid", "true");
    ui.templateWrapper.focus();
    return;
  }
  ui.templateName.setAttribute("aria-invalid", "false");
  ui.templateWrapper.setAttribute("aria-invalid", "false");
  try {
    const created = await window.htmlWriter.createTemplateFromCss({
      name,
      ...(wrapperClass ? { wrapperClass } : {}),
    });
    if (!created) {
      return;
    }
    ui.templateDialog.close("created");
    await loadTemplates();
    ui.templateSelect.value = created.id;
    setStatus(`Created template ${created.name}.`, "success");
  } catch (error) {
    ui.templateError.textContent = (error as Error).message;
  }
});
ui.formatBlock.addEventListener("change", async () => {
  await window.htmlWriter.runEditorCommand({
    name: "format-block",
    value: ui.formatBlock.value as "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6",
  });
});
ui.toolbar.addEventListener("mousedown", (event) => {
  if ((event.target as Element).closest("button")) {
    event.preventDefault();
  }
});
ui.toolbar.addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>("[data-command]");
  if (button?.dataset.command) {
    void runSimpleCommand(button.dataset.command as EditorCommand["name"]);
  }
});
ui.toolbar.addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
    return;
  }
  const controls = [
    ...ui.toolbar.querySelectorAll<
      HTMLButtonElement | HTMLSelectElement
    >("button, select"),
  ].filter((control) => !control.disabled);
  if (controls.length === 0) {
    return;
  }
  event.preventDefault();
  const currentIndex = Math.max(
    0,
    controls.indexOf(event.target as HTMLButtonElement),
  );
  const nextIndex =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? controls.length - 1
        : event.key === "ArrowRight"
          ? (currentIndex + 1) % controls.length
          : (currentIndex - 1 + controls.length) % controls.length;
  const next = controls[nextIndex];
  if (next) {
    refreshToolbarTabStops(next);
    next.focus();
  }
});
ui.linkForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const href = ui.linkInput.value.trim();
  if (!isSafeLinkHref(href)) {
    ui.linkError.textContent =
      "Use http(s), a relative path, a fragment, mailto:, or tel:.";
    ui.linkInput.setAttribute("aria-invalid", "true");
    ui.linkInput.focus();
    return;
  }
  ui.linkInput.setAttribute("aria-invalid", "false");
  void window.htmlWriter.runEditorCommand({ name: "link", href });
  ui.linkDialog.close("apply");
});
ui.linkInput.addEventListener("input", () => {
  ui.linkInput.setAttribute("aria-invalid", "false");
  ui.linkError.textContent = "";
});
ui.removeLink.addEventListener("click", (event) => {
  event.preventDefault();
  void window.htmlWriter.runEditorCommand({ name: "unlink" });
  ui.linkDialog.close("remove");
});
for (const cancel of document.querySelectorAll<HTMLButtonElement>(
  "[data-dialog-cancel]",
)) {
  cancel.addEventListener("click", () => {
    cancel.closest<HTMLDialogElement>("dialog")?.close("cancel");
  });
}
for (const dialog of [ui.linkDialog, ui.templateDialog]) {
  dialog.addEventListener("close", () => {
    queueBoundsUpdate();
    const returnTarget = dialogReturnFocus;
    dialogReturnFocus = null;
    restoreShellFocus(returnTarget);
  });
}

window.addEventListener("keydown", (event) => {
  const primaryKey =
    desktopPlatform === "macos"
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
  if (!primaryKey) {
    return;
  }
  const key = event.key.toLowerCase();
  if (key === "f") {
    if (!currentDocument) {
      return;
    }
    event.preventDefault();
    setFindPanel(true, event.altKey ? "replace" : "find");
  } else if (key === "g" && !event.altKey) {
    if (!currentDocument) {
      return;
    }
    event.preventDefault();
    if (ui.findPanel.hidden) {
      setFindPanel(true);
    }
    void runFind(event.shiftKey ? "find-previous" : "find-next");
  } else if (event.altKey) {
    return;
  } else if (key === "s") {
    event.preventDefault();
    void runPrimarySaveAction();
  } else if (key === "e" && !event.shiftKey) {
    event.preventDefault();
    void changeMode(currentMode === "edit" ? "preview" : "edit");
  } else if (["b", "i", "u", "k"].includes(key) && currentMode === "edit") {
    event.preventDefault();
    const commands = { b: "bold", i: "italic", u: "underline", k: "link" } as const;
    void runSimpleCommand(commands[key as keyof typeof commands]);
  }
});

new ResizeObserver(queueBoundsUpdate).observe(ui.editorSurface);
window.addEventListener("resize", queueBoundsUpdate);

window.htmlWriter.onWorkspaceChanged((snapshot) => {
  void presentWorkspace(snapshot, false);
});
window.htmlWriter.onDocumentOpened((opened) => {
  if (!shouldAcceptDocumentOpenEvent(workspace, currentDocument, opened)) {
    return;
  }
  if (currentDocument?.document.id !== opened.document.id) {
    resetFindPresentation();
  }
  presentOpenedDocument(opened, {
    message: `Saved and opened ${opened.document.name}.`,
    tone: "success",
  });
  void window.htmlWriter.focusEditor();
});
window.htmlWriter.onDocumentStateChanged(({ documentId, state, message }) => {
  if (currentDocument?.document.id === documentId) {
    updateDocumentState(state, message);
  }
});
window.htmlWriter.onEditorSelectionChanged(updateSelectionState);
window.htmlWriter.onEditorFindChanged((state) => {
  showFindState(state);
  void enforceEditingSurfaceAvailability();
  if (
    !ui.findPanel.hidden &&
    state.query === "" &&
    ui.findInput.value !== ""
  ) {
    void runFind("find");
  }
});
window.htmlWriter.onEditorFocusBoundary((direction) => {
  const entryControl = direction === "backward" ? ui.previewMode : ui.editMode;
  const fallbackControl =
    direction === "backward" ? ui.editMode : ui.previewMode;
  restoreShellFocus(entryControl, fallbackControl);
});
window.htmlWriter.onEditorShortcut((shortcut) => {
  if (shortcut === "save") {
    void runPrimarySaveAction();
  } else if (shortcut === "toggle-mode") {
    void changeMode(currentMode === "edit" ? "preview" : "edit");
  } else if (shortcut === "link") {
    void runSimpleCommand("link");
  } else if (shortcut === "find" || shortcut === "replace") {
    setFindPanel(true, shortcut === "replace" ? "replace" : "find");
  } else if (shortcut === "find-next" || shortcut === "find-previous") {
    if (ui.findPanel.hidden) {
      setFindPanel(true);
    }
    void runFind(shortcut);
  }
});
window.htmlWriter.onConversionProgress(({ analysisId, progress, message }) => {
  if (
    !ui.conversionProgress.hidden &&
    analysisId === pendingAnalysisId
  ) {
    const boundedProgress = Math.max(0, Math.min(100, progress));
    ui.conversionProgress.hidden = false;
    ui.conversionProgressLabel.textContent = message;
    ui.conversionProgressTrack.removeAttribute("data-indeterminate");
    ui.conversionProgressBar.style.width = `${boundedProgress}%`;
    ui.conversionProgressTrack.setAttribute(
      "aria-valuenow",
      String(Math.round(boundedProgress)),
    );
  }
});

void Promise.all([loadRecentWorkspaces(), loadTemplates()]).catch((error: unknown) => {
  setStatus(`Startup warning: ${(error as Error).message}`, "warning");
});
