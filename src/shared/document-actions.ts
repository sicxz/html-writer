import type {
  DocumentMode,
  DocumentOpenResult,
  DocumentState,
  EditorFindState,
  WorkspaceSnapshot,
} from "./contracts";

export interface PrimarySaveAction {
  command: "save" | "save-copy";
  label: "Save" | "Save a Copy…";
  title: string;
  disabled: boolean;
  emphasized: boolean;
}

export function derivePrimarySaveAction(
  documentOpen: boolean,
  state: DocumentState,
): PrimarySaveAction {
  if (documentOpen && state === "conflict") {
    return {
      command: "save-copy",
      label: "Save a Copy…",
      title: "Save your edits to a new HTML file",
      disabled: false,
      emphasized: true,
    };
  }

  const title =
    state === "saving"
      ? "Saving changes…"
      : state === "read-only"
        ? "This document is read only"
        : state === "missing"
          ? "The source file is missing"
          : "Save changes";
  const enabled = documentOpen && state === "dirty";
  return {
    command: "save",
    label: "Save",
    title,
    disabled: !enabled,
    emphasized: enabled,
  };
}

export interface PrimarySaveHandlers<TResult> {
  save(): TResult;
  saveCopy(): TResult;
}

export function dispatchPrimarySaveAction<TResult>(
  documentOpen: boolean,
  state: DocumentState,
  handlers: PrimarySaveHandlers<TResult>,
): TResult | undefined {
  const action = derivePrimarySaveAction(documentOpen, state);
  if (action.disabled) {
    return undefined;
  }
  return action.command === "save-copy"
    ? handlers.saveCopy()
    : handlers.save();
}

export function shouldPresentDocumentOpenEvent(
  current: DocumentOpenResult | null,
  incoming: DocumentOpenResult,
): boolean {
  return (
    current === null ||
    current.document.id !== incoming.document.id ||
    current.document.state !== incoming.document.state ||
    current.revision.hash !== incoming.revision.hash ||
    current.revision.mtimeMs !== incoming.revision.mtimeMs ||
    current.revision.size !== incoming.revision.size ||
    current.mode !== incoming.mode ||
    current.readOnlyReason !== incoming.readOnlyReason ||
    current.scriptCount !== incoming.scriptCount ||
    current.blockedAssetCount !== incoming.blockedAssetCount ||
    current.viewAttached !== incoming.viewAttached
  );
}

export function shouldAcceptDocumentOpenEvent(
  workspace: WorkspaceSnapshot | null,
  current: DocumentOpenResult | null,
  incoming: DocumentOpenResult,
): boolean {
  if (
    workspace?.selectedDocumentId !== incoming.document.id ||
    !workspace.documents.some(
      (document) => document.id === incoming.document.id,
    )
  ) {
    return false;
  }
  return shouldPresentDocumentOpenEvent(current, incoming);
}

export interface SavedCopyStatus {
  message: string;
  tone: "success" | "warning";
}

export async function savedCopyStatusAfterRecentRefresh(
  documentName: string,
  refreshRecentWorkspaces: () => Promise<void>,
): Promise<SavedCopyStatus> {
  try {
    await refreshRecentWorkspaces();
    return {
      message: `Saved and opened ${documentName}.`,
      tone: "success",
    };
  } catch (error) {
    const reason =
      error instanceof Error && error.message.trim() !== ""
        ? `: ${error.message}`
        : ".";
    return {
      message: `Saved and opened ${documentName}, but recent items could not be refreshed${reason}`,
      tone: "warning",
    };
  }
}

export function shouldFallbackToPreview(
  mode: DocumentMode,
  state: DocumentState,
  findState: EditorFindState | null,
  afterSequence: number | null,
): boolean {
  return Boolean(
    mode === "edit" &&
      state !== "saving" &&
      state !== "read-only" &&
      state !== "missing" &&
      findState &&
      afterSequence !== null &&
      findState.sequence > afterSequence &&
      findState.editingUnavailable,
  );
}
