import "@fontsource/inter-tight/400.css";
import "@fontsource/inter-tight/500.css";
import "@fontsource/inter-tight/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./styles.css";

import type {
  ConversionFinding,
  ConversionPreview,
  DocumentMode,
  DocumentOpenResult,
  DocumentState,
  EditorCommand,
  EditorSelectionState,
  RecentWorkspace,
  TemplateManifest,
  WorkspaceSnapshot,
} from "./shared/contracts";
import { isSafeLinkHref } from "./shared/security";

function element<T extends Element>(selector: string): T {
  const match = document.querySelector<T>(selector);
  if (!match) {
    throw new Error(`Missing required interface element: ${selector}`);
  }
  return match;
}

const ui = {
  openFolder: element<HTMLButtonElement>("#open-folder-button"),
  emptyOpen: element<HTMLButtonElement>("#empty-open-button"),
  refresh: element<HTMLButtonElement>("#refresh-button"),
  save: element<HTMLButtonElement>("#save-button"),
  pdf: element<HTMLButtonElement>("#pdf-button"),
  workspaceKicker: element<HTMLElement>("#workspace-kicker"),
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
  editMode: element<HTMLButtonElement>("#edit-mode-button"),
  previewMode: element<HTMLButtonElement>("#preview-mode-button"),
  toolbar: element<HTMLElement>("#formatting-toolbar"),
  formatBlock: element<HTMLSelectElement>("#format-block-select"),
  editorSurface: element<HTMLElement>("#editor-surface"),
  emptyState: element<HTMLElement>("#empty-state"),
  status: element<HTMLElement>("#status-message"),
  safety: element<HTMLElement>("#safety-message"),
  conversionToggle: element<HTMLButtonElement>("#conversion-toggle-button"),
  conversionDesk: element<HTMLElement>("#conversion-desk"),
  closeConversion: element<HTMLButtonElement>("#close-conversion-button"),
  conversionStart: element<HTMLElement>("#conversion-start"),
  conversionResult: element<HTMLElement>("#conversion-result"),
  conversionProgress: element<HTMLElement>("#conversion-progress"),
  conversionProgressLabel: element<HTMLElement>("#conversion-progress-label"),
  conversionProgressBar: element<HTMLElement>("#conversion-progress-bar"),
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
  linkInput: element<HTMLInputElement>("#link-input"),
  linkError: element<HTMLElement>("#link-error"),
  applyLink: element<HTMLButtonElement>("#apply-link-button"),
  removeLink: element<HTMLButtonElement>("#remove-link-button"),
  templateDialog: element<HTMLDialogElement>("#template-dialog"),
  templateName: element<HTMLInputElement>("#template-name-input"),
  templateWrapper: element<HTMLInputElement>("#template-wrapper-input"),
  templateError: element<HTMLElement>("#template-error"),
  applyTemplate: element<HTMLButtonElement>("#apply-template-button"),
};

let workspace: WorkspaceSnapshot | null = null;
let currentDocument: DocumentOpenResult | null = null;
let currentMode: DocumentMode = "preview";
let selection: EditorSelectionState | null = null;
let templates: TemplateManifest[] = [];
let conversion: ConversionPreview | null = null;
let pendingAnalysisId: string | null = null;
let conversionAnalysisGeneration = 0;
let exportAnalysis:
  | {
      documentId: string;
      includeFrontMatter: boolean;
    }
  | null = null;

function setStatus(message: string): void {
  ui.status.textContent = message;
}

function stateLabel(state: DocumentState): string {
  return {
    saved: "SAVED",
    dirty: "UNSAVED",
    saving: "SAVING",
    conflict: "CONFLICT",
    "read-only": "READ ONLY",
    missing: "MISSING",
  }[state];
}

function updateDocumentState(state: DocumentState, message?: string): void {
  ui.documentState.dataset.state = state;
  ui.documentState.textContent = stateLabel(state);
  const editable = currentDocument !== null && state !== "read-only" && state !== "missing";
  ui.save.disabled = !editable || state === "saved";
  if (currentDocument) {
    currentDocument.document.state = state;
  }
  if (workspace?.selectedDocumentId) {
    const summary = workspace.documents.find(
      (document) => document.id === workspace?.selectedDocumentId,
    );
    if (summary) {
      summary.state = state;
      renderDocuments(workspace);
    }
  }
  if (message) {
    setStatus(message);
  }
}

function documentButton(summary: WorkspaceSnapshot["documents"][number]): HTMLButtonElement {
  const item = document.createElement("button");
  item.className = "document-button";
  item.type = "button";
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

  for (const [directory, documents] of groups) {
    const section = document.createElement("section");
    section.className = "document-group";
    const label = document.createElement("p");
    label.className = "document-group-label";
    label.textContent = directory;
    section.append(label, ...documents.map(documentButton));
    ui.documents.append(section);
  }
}

function clearDocumentPresentation(): void {
  invalidateConversionForContext();
  currentDocument = null;
  currentMode = "preview";
  selection = null;
  ui.editorSurface.dataset.empty = "true";
  ui.emptyState.hidden = false;
  ui.headerDocument.textContent = "Choose a document";
  ui.documentPath.textContent = "No document selected";
  ui.documentRevision.textContent = "REV —";
  ui.documentState.dataset.state = "saved";
  ui.documentState.textContent = "READY";
  ui.save.disabled = true;
  ui.pdf.disabled = true;
  ui.editMode.disabled = true;
  ui.previewMode.disabled = true;
  ui.conversionToggle.disabled = true;
  ui.toolbar.hidden = true;
  ui.safety.textContent = "Scripts and form controls stay locked.";
  ui.conversionResult.hidden = true;
  ui.conversionStart.hidden = false;
  setConversionDesk(false);
}

function applyWorkspace(snapshot: WorkspaceSnapshot): void {
  if (
    workspace?.handle !== snapshot.handle ||
    !snapshot.selectedDocumentId ||
    currentDocument?.document.id !== snapshot.selectedDocumentId
  ) {
    clearDocumentPresentation();
  }
  workspace = snapshot;
  ui.workspaceKicker.textContent = snapshot.name;
  ui.workspaceName.textContent = snapshot.name;
  ui.workspacePath.textContent = snapshot.displayPath;
  ui.workspacePath.title = snapshot.displayPath;
  ui.refresh.disabled = false;
  renderDocuments(snapshot);
  if (snapshot.warnings.length > 0) {
    setStatus(
      `${snapshot.documents.length} documents · ${snapshot.warnings.length} scan warning${
        snapshot.warnings.length === 1 ? "" : "s"
      }.`,
    );
  } else {
    setStatus(`${snapshot.documents.length} HTML documents ready.`);
  }
}

function renderRecent(items: RecentWorkspace[]): void {
  ui.recentList.replaceChildren();
  ui.recentSection.hidden = items.length === 0;
  for (const recent of items) {
    const button = document.createElement("button");
    button.className = "recent-button";
    button.type = "button";
    button.title = recent.displayPath;
    button.textContent = recent.name;
    button.addEventListener("click", async () => {
      try {
        const snapshot = await window.htmlWriter.openRecentWorkspace(recent.handle);
        if (snapshot) {
          applyWorkspace(snapshot);
          await loadRecentWorkspaces();
        }
      } catch (error) {
        setStatus(`Could not open recent workspace: ${(error as Error).message}`);
      }
    });
    ui.recentList.append(button);
  }
}

async function loadRecentWorkspaces(): Promise<void> {
  renderRecent(await window.htmlWriter.getRecentWorkspaces());
}

async function chooseWorkspace(): Promise<void> {
  try {
    const snapshot = await window.htmlWriter.chooseWorkspace();
    if (snapshot) {
      applyWorkspace(snapshot);
      await loadRecentWorkspaces();
    }
  } catch (error) {
    setStatus(`Could not open folder: ${(error as Error).message}`);
  }
}

function setModePresentation(mode: DocumentMode): void {
  currentMode = mode;
  ui.editMode.setAttribute("aria-pressed", String(mode === "edit"));
  ui.previewMode.setAttribute("aria-pressed", String(mode === "preview"));
  ui.toolbar.hidden = mode !== "edit";
  ui.documentKind.textContent = mode === "edit" ? "HTML / EDIT" : "HTML";
}

async function openDocument(documentId: string): Promise<void> {
  try {
    setStatus("Opening document…");
    const opened = await window.htmlWriter.openDocument(documentId);
    if (!opened) {
      setStatus("Document switch cancelled.");
      return;
    }
    currentDocument = opened;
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
    ui.documentRevision.textContent = `REV ${opened.revision.hash.slice(0, 7).toUpperCase()}`;
    ui.editMode.disabled = opened.document.state === "read-only";
    ui.previewMode.disabled = false;
    ui.pdf.disabled = false;
    ui.conversionToggle.disabled = false;
    setModePresentation(opened.mode);
    updateDocumentState(opened.document.state);
    ui.safety.textContent =
      opened.scriptCount > 0
        ? `${opened.scriptCount} page script${opened.scriptCount === 1 ? "" : "s"} preserved but disabled.`
        : "Scripts, forms, frames, and navigation stay locked.";
    setStatus(
      opened.readOnlyReason
        ? `Opened read-only: ${opened.readOnlyReason}`
        : `Opened ${opened.document.name}.`,
    );
    queueBoundsUpdate();
  } catch (error) {
    setStatus(`Could not open document: ${(error as Error).message}`);
  }
}

async function saveDocument(): Promise<void> {
  if (!currentDocument) {
    return;
  }
  updateDocumentState("saving");
  try {
    const outcome = await window.htmlWriter.saveDocument();
    if (outcome.status === "saved" && outcome.revision) {
      currentDocument.revision = outcome.revision;
      ui.documentRevision.textContent = `REV ${outcome.revision.hash.slice(0, 7).toUpperCase()}`;
      updateDocumentState("saved", "Saved with a pre-save backup.");
      return;
    }
    if (outcome.status === "conflict") {
      updateDocumentState("conflict", outcome.message);
      return;
    }
    updateDocumentState(currentDocument.document.state, outcome.message ?? "Save cancelled.");
  } catch (error) {
    updateDocumentState("dirty", `Save failed: ${(error as Error).message}`);
  }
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
    );
  } catch (error) {
    setStatus(`PDF export failed: ${(error as Error).message}`);
  }
}

async function changeMode(mode: DocumentMode): Promise<void> {
  if (!currentDocument || currentMode === mode) {
    return;
  }
  await window.htmlWriter.setDocumentMode(mode);
  setModePresentation(mode);
  queueBoundsUpdate();
}

function queueBoundsUpdate(): void {
  requestAnimationFrame(() => {
    const bounds = ui.editorSurface.getBoundingClientRect();
    window.htmlWriter.setEditorBounds({
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
  });
}

function updateSelectionState(state: EditorSelectionState): void {
  selection = state;
  const states: Partial<Record<EditorCommand["name"], boolean>> = {
    bold: state.bold,
    italic: state.italic,
    underline: state.underline,
    link: state.linked,
    "unordered-list": state.unorderedList,
    "ordered-list": state.orderedList,
  };
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-command]")) {
    const name = button.dataset.command as EditorCommand["name"];
    button.dataset.active = String(states[name] ?? false);
    button.disabled = !state.active && !["undo", "redo"].includes(name);
  }
  ui.formatBlock.disabled = !state.active || state.block === "other";
  if (state.block !== "other") {
    ui.formatBlock.value = state.block;
  }
}

async function runSimpleCommand(name: EditorCommand["name"]): Promise<void> {
  if (!currentDocument || currentMode !== "edit") {
    return;
  }
  if (name === "link") {
    ui.linkError.textContent = "";
    ui.linkInput.value = "";
    ui.removeLink.hidden = !selection?.linked;
    ui.linkDialog.showModal();
    queueMicrotask(() => ui.linkInput.focus());
    return;
  }
  await window.htmlWriter.runEditorCommand({ name } as EditorCommand);
}

function setConversionDesk(open: boolean): void {
  ui.conversionDesk.hidden = !open;
  ui.conversionToggle.setAttribute("aria-expanded", String(open));
  queueBoundsUpdate();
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

function setConversionBusy(
  busy: boolean,
  message = "Analyzing…",
  cancellable = true,
): void {
  ui.conversionProgress.hidden = !busy;
  ui.conversionProgressLabel.textContent = message;
  ui.conversionProgressBar.style.width = busy ? "18%" : "0";
  ui.exportMarkdown.disabled = busy;
  ui.deskImportMarkdown.disabled = busy;
  ui.importMarkdown.disabled = busy;
  ui.installTemplate.disabled = busy;
  ui.createTemplate.disabled = busy;
  ui.templateSelect.disabled = busy;
  ui.contentRootSelect.disabled = busy;
  ui.frontMatter.disabled = busy;
  ui.cancelConversion.disabled = busy && !cancellable;
  ui.closeConversion.disabled = busy && !cancellable;
  if (busy) {
    ui.commitConversion.disabled = true;
  }
}

function beginConversionAnalysis(message: string): number {
  const generation = ++conversionAnalysisGeneration;
  const previousConversionId = conversion?.id;
  conversion = null;
  pendingAnalysisId = null;
  if (previousConversionId) {
    void window.htmlWriter
      .cancelConversion(previousConversionId)
      .catch(() => undefined);
  }
  ui.conversionResult.hidden = true;
  ui.conversionStart.hidden = false;
  setConversionBusy(true, message);
  return generation;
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
  setConversionBusy(false);
}

function showConversionTab(tab: "preview" | "findings"): void {
  const previewSelected = tab === "preview";
  ui.previewTab.setAttribute("aria-selected", String(previewSelected));
  ui.findingsTab.setAttribute("aria-selected", String(!previewSelected));
  ui.conversionPreview.hidden = !previewSelected;
  ui.conversionFindings.hidden = previewSelected;
}

async function startMarkdownExport(): Promise<void> {
  if (!currentDocument) {
    return;
  }
  setConversionDesk(true);
  const generation = beginConversionAnalysis("Analyzing HTML content…");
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
    );
    await acceptConversionAnalysis(generation, preview, request.documentId);
  } catch (error) {
    if (generation === conversionAnalysisGeneration) {
      setConversionBusy(false);
      setStatus(`Markdown analysis failed: ${(error as Error).message}`);
    }
  }
}

async function startMarkdownImport(): Promise<void> {
  setConversionDesk(true);
  exportAnalysis = null;
  const generation = beginConversionAnalysis("Choose a Markdown file…");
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
    );
    await acceptConversionAnalysis(generation, preview);
  } catch (error) {
    if (generation === conversionAnalysisGeneration) {
      setConversionBusy(false);
      setStatus(`Markdown analysis failed: ${(error as Error).message}`);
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
    setStatus(`Could not cancel conversion cleanly: ${(error as Error).message}`);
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
  setConversionBusy(false);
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
  setConversionBusy(true, "Writing staged files…", false);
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
      setStatus(`Created ${outcome.files?.join(", ") ?? "conversion output"}.`);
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
    setStatus(outcome.message ?? `Conversion ${outcome.status}.`);
    if (outcome.conversionId !== requestedConversionId) {
      conversion = null;
      ui.conversionResult.hidden = true;
      ui.conversionStart.hidden = false;
    }
  } catch (error) {
    setStatus(`Could not write conversion: ${(error as Error).message}`);
  } finally {
    setConversionBusy(false);
  }
}

ui.openFolder.addEventListener("click", () => void chooseWorkspace());
ui.emptyOpen.addEventListener("click", () => void chooseWorkspace());
ui.refresh.addEventListener("click", async () => {
  const refreshed = await window.htmlWriter.refreshWorkspace();
  if (refreshed) {
    applyWorkspace(refreshed);
  }
});
ui.save.addEventListener("click", () => void saveDocument());
ui.pdf.addEventListener("click", () => void exportPdf());
ui.editMode.addEventListener("click", () => void changeMode("edit"));
ui.previewMode.addEventListener("click", () => void changeMode("preview"));
ui.conversionToggle.addEventListener("click", () => {
  setConversionDesk(ui.conversionDesk.hidden);
});
ui.closeConversion.addEventListener("click", () => void cancelConversion());
ui.exportMarkdown.addEventListener("click", () => void startMarkdownExport());
ui.importMarkdown.addEventListener("click", () => void startMarkdownImport());
ui.deskImportMarkdown.addEventListener("click", () => void startMarkdownImport());
ui.previewTab.addEventListener("click", () => showConversionTab("preview"));
ui.findingsTab.addEventListener("click", () => showConversionTab("findings"));
ui.contentRootSelect.addEventListener("change", async () => {
  if (!conversion || !exportAnalysis) {
    return;
  }
  const request = exportAnalysis;
  const previousId = conversion.id;
  const generation = beginConversionAnalysis(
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
    );
    await acceptConversionAnalysis(generation, preview, request.documentId);
  } catch (error) {
    if (generation === conversionAnalysisGeneration) {
      setConversionBusy(false);
      setStatus(`Content-root analysis failed: ${(error as Error).message}`);
    }
  }
});
ui.cancelConversion.addEventListener("click", () => void cancelConversion());
ui.commitConversion.addEventListener("click", () => void commitConversion());
ui.copyReport.addEventListener("click", async () => {
  if (!conversion) {
    return;
  }
  await navigator.clipboard.writeText(conversion.findings.map(findingText).join("\n"));
  setStatus("Conversion report copied.");
});
ui.saveReport.addEventListener("click", async () => {
  if (!conversion) {
    return;
  }
  const outcome = await window.htmlWriter.saveConversionReport(conversion.id);
  if (outcome.status === "saved") {
    setStatus(`Saved conversion report to ${outcome.displayPath}.`);
  } else if (outcome.status === "failed") {
    setStatus(outcome.message ?? "Could not save the conversion report.");
  }
});
ui.installTemplate.addEventListener("click", async () => {
  const installed = await window.htmlWriter.installTemplatePack();
  if (installed) {
    await loadTemplates();
    ui.templateSelect.value = installed.id;
    setStatus(`Installed template ${installed.name}.`);
  }
});
ui.createTemplate.addEventListener("click", async () => {
  ui.templateError.textContent = "";
  ui.templateName.value = "Custom Document";
  ui.templateWrapper.value = "";
  ui.templateDialog.showModal();
  queueMicrotask(() => ui.templateName.select());
});
ui.applyTemplate.addEventListener("click", async (event) => {
  event.preventDefault();
  const name = ui.templateName.value.trim();
  const wrapperClass = ui.templateWrapper.value.trim();
  if (!name) {
    ui.templateError.textContent = "Enter a template name.";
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
    return;
  }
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
    setStatus(`Created template ${created.name}.`);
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
ui.applyLink.addEventListener("click", (event) => {
  event.preventDefault();
  const href = ui.linkInput.value.trim();
  if (!isSafeLinkHref(href)) {
    ui.linkError.textContent =
      "Use http(s), a relative path, a fragment, mailto:, or tel:.";
    return;
  }
  void window.htmlWriter.runEditorCommand({ name: "link", href });
  ui.linkDialog.close("apply");
});
ui.removeLink.addEventListener("click", (event) => {
  event.preventDefault();
  void window.htmlWriter.runEditorCommand({ name: "unlink" });
  ui.linkDialog.close("remove");
});

window.addEventListener("keydown", (event) => {
  if (!event.metaKey || event.altKey) {
    return;
  }
  const key = event.key.toLowerCase();
  if (key === "s") {
    event.preventDefault();
    void saveDocument();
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

window.htmlWriter.onWorkspaceChanged(applyWorkspace);
window.htmlWriter.onDocumentStateChanged(({ documentId, state, message }) => {
  if (currentDocument?.document.id === documentId) {
    updateDocumentState(state, message);
  }
});
window.htmlWriter.onEditorSelectionChanged(updateSelectionState);
window.htmlWriter.onEditorShortcut((shortcut) => {
  if (shortcut === "save") {
    void saveDocument();
  } else if (shortcut === "toggle-mode") {
    void changeMode(currentMode === "edit" ? "preview" : "edit");
  } else if (shortcut === "link") {
    void runSimpleCommand("link");
  }
});
window.htmlWriter.onConversionProgress(({ analysisId, progress, message }) => {
  if (!ui.conversionProgress.hidden) {
    pendingAnalysisId = analysisId;
    ui.conversionProgress.hidden = false;
    ui.conversionProgressLabel.textContent = message;
    ui.conversionProgressBar.style.width = `${Math.max(0, Math.min(100, progress))}%`;
  }
});

void Promise.all([loadRecentWorkspaces(), loadTemplates()]).catch((error: unknown) => {
  setStatus(`Startup warning: ${(error as Error).message}`);
});
