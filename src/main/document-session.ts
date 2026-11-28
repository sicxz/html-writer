import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { parse } from "parse5";

import type {
  DocumentId,
  DocumentMode,
  DocumentState,
  FileRevision,
  SaveOutcome,
} from "../shared/contracts";
import {
  applyIslandPatches,
  buildDocumentModel,
  type DocumentModel,
  type IslandSubmission,
} from "./document-model";
import {
  FileConflictError,
  fileRevision,
  isMissingFileError,
  revisionsMatch,
  saveWithBackup,
} from "./file-system";
import type { HtmlWriterDocumentSession } from "./protocol";
import { WorkspaceService } from "./workspace";

const STABLE_READ_ATTEMPTS = 3;

interface TreeNode {
  readonly tagName?: string;
  readonly childNodes?: readonly TreeNode[];
}

interface LoadedDocument {
  readonly bytes: Uint8Array;
  readonly revision: FileRevision;
}

interface ActiveDocument {
  readonly sessionId: string;
  readonly documentId: DocumentId;
  readonly filePath: string;
  readonly relativePath: string;
  readonly workspaceRoot: string;
  originalRevision: FileRevision;
  mode: DocumentMode;
  state: DocumentState;
  model: DocumentModel;
  scriptCount: number;
  pendingPatches: IslandSubmission[];
}

export interface DocumentSessionSnapshot {
  readonly sessionId: string;
  readonly documentId: DocumentId;
  readonly filePath: string;
  readonly relativePath: string;
  readonly documentUrl: string;
  readonly originalRevision: FileRevision;
  readonly mode: DocumentMode;
  readonly state: DocumentState;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly readOnlyReason?: string;
  readonly scriptCount: number;
  readonly islandCount: number;
  readonly pendingPatchCount: number;
  readonly pendingPatches: readonly IslandSubmission[];
  readonly source: string;
  readonly instrumentedHtml: string;
}

export type ExternalRevisionStatus =
  | "unchanged"
  | "reloaded"
  | "conflict"
  | "missing";

export interface ExternalRevisionOutcome {
  readonly status: ExternalRevisionStatus;
  readonly session: DocumentSessionSnapshot;
}

export class UnsavedDocumentError extends Error {
  constructor(message = "The active document has unsaved changes.") {
    super(message);
    this.name = "UnsavedDocumentError";
  }
}

function cloneRevision(revision: FileRevision): FileRevision {
  return { ...revision };
}

function cloneSubmission(submission: IslandSubmission): IslandSubmission {
  return {
    islandId: submission.islandId,
    html: submission.html,
  };
}

function countScriptElements(source: string): number {
  let root: TreeNode;
  try {
    root = parse(source) as unknown as TreeNode;
  } catch {
    return 0;
  }

  let count = 0;
  const pending: TreeNode[] = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.tagName?.toLowerCase() === "script") {
      count += 1;
    }
    pending.push(...(node.childNodes ?? []));
  }
  return count;
}

function encodeRelativeProtocolPath(relativePath: string): string {
  return relativePath
    .split(/[\\/]/)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function readStableDocument(filePath: string): Promise<LoadedDocument> {
  for (let attempt = 0; attempt < STABLE_READ_ATTEMPTS; attempt += 1) {
    const before = await fileRevision(filePath);
    const bytes = await readFile(filePath);
    const after = await fileRevision(filePath);
    if (revisionsMatch(before, after)) {
      return { bytes, revision: after };
    }
  }

  throw new FileConflictError(
    "The file kept changing while HTML Writer tried to read it.",
  );
}

/**
 * Owns the one active, revision-bound HTML document.
 *
 * This service contains no Electron dependencies. Renderer-provided edits are
 * validated against source-mapped islands before they can become pending, and
 * saves are delegated to the backup/atomic-write service with the revision
 * captured by the stable read.
 */
export class DocumentSessionService {
  private active?: ActiveDocument;
  private operationInProgress = false;

  constructor(private readonly workspace: WorkspaceService) {}

  getActiveSession(): DocumentSessionSnapshot | undefined {
    return this.active ? this.snapshot(this.active) : undefined;
  }

  async open(
    documentId: DocumentId,
    mode: DocumentMode = "edit",
  ): Promise<DocumentSessionSnapshot> {
    this.assertIdle();
    if (this.active && this.active.documentId === documentId) {
      return this.snapshot(this.active);
    }
    if (this.active && this.hasUnsavedChanges(this.active)) {
      throw new UnsavedDocumentError();
    }

    this.operationInProgress = true;
    try {
      const filePath = this.workspace.resolveDocumentPath(documentId);
      const [workspaceRoot, relativePath, loaded] = await Promise.all([
        this.workspace.rootPath(),
        Promise.resolve(this.workspace.relativePathFor(documentId)),
        readStableDocument(filePath),
      ]);
      const model = buildDocumentModel(loaded.bytes);
      const state: DocumentState = model.readOnly ? "read-only" : "saved";

      this.active = {
        sessionId: randomUUID(),
        documentId,
        filePath,
        relativePath,
        workspaceRoot,
        originalRevision: cloneRevision(loaded.revision),
        mode: model.readOnly ? "preview" : mode,
        state,
        model,
        scriptCount: countScriptElements(model.source),
        pendingPatches: [],
      };
      this.workspace.selectDocument(documentId);
      this.updateWorkspaceState(state);
      return this.snapshot(this.active);
    } finally {
      this.operationInProgress = false;
    }
  }

  setMode(mode: DocumentMode): DocumentSessionSnapshot {
    this.assertIdle();
    const active = this.requireActive();
    if (mode === "edit" && active.model.readOnly) {
      throw new Error("A read-only document cannot enter edit mode.");
    }
    active.mode = mode;
    return this.snapshot(active);
  }

  setPendingPatches(
    sessionId: string,
    submissions: readonly IslandSubmission[],
  ): DocumentSessionSnapshot {
    this.assertIdle();
    const active = this.requireActive();
    if (active.sessionId !== sessionId) {
      throw new Error("Editor patches belong to a stale document session.");
    }
    if (active.model.readOnly) {
      throw new Error("Cannot edit a read-only document.");
    }
    if (active.state === "missing") {
      throw new Error("Cannot edit a missing document.");
    }

    const nextPatches = submissions.map(cloneSubmission);
    const pendingSource = applyIslandPatches(active.model, nextPatches);
    const hasChanges = pendingSource !== active.model.source;
    active.pendingPatches = hasChanges ? nextPatches : [];

    if (active.state !== "conflict") {
      active.state = hasChanges ? "dirty" : "saved";
    }
    this.updateWorkspaceState(active.state);
    return this.snapshot(active);
  }

  async save(): Promise<SaveOutcome> {
    this.assertIdle();
    const active = this.requireActive();
    if (active.model.readOnly) {
      return {
        status: "read-only",
        message: active.model.readOnlyReason ?? "The document is read-only.",
        document: this.documentSummary(active.documentId),
      };
    }
    if (active.state === "conflict") {
      return {
        status: "conflict",
        message:
          "The file changed outside HTML Writer. Discard and reload before saving.",
        document: this.documentSummary(active.documentId),
      };
    }
    if (active.state === "missing") {
      return {
        status: "failed",
        message: "The document no longer exists.",
        document: this.documentSummary(active.documentId),
      };
    }
    if (active.pendingPatches.length === 0) {
      active.state = "saved";
      this.updateWorkspaceState("saved");
      return {
        status: "saved",
        revision: cloneRevision(active.originalRevision),
        document: this.documentSummary(active.documentId),
      };
    }

    // Validate and materialize the complete change before entering the async
    // save. setPendingPatches is blocked while saving, so the pending revision
    // cannot be replaced underneath this operation.
    const nextSource = applyIslandPatches(active.model, active.pendingPatches);
    active.state = "saving";
    this.updateWorkspaceState("saving");
    this.operationInProgress = true;

    try {
      const nextRevision = await saveWithBackup({
        workspaceRoot: active.workspaceRoot,
        filePath: active.filePath,
        data: nextSource,
        expectedRevision: active.originalRevision,
      });
      const nextModel = buildDocumentModel(nextSource);
      active.originalRevision = cloneRevision(nextRevision);
      active.model = nextModel;
      active.scriptCount = countScriptElements(nextModel.source);
      active.pendingPatches = [];
      active.state = nextModel.readOnly ? "read-only" : "saved";
      if (nextModel.readOnly) {
        active.mode = "preview";
      }
      this.updateWorkspaceState(active.state);
      return {
        status: "saved",
        revision: cloneRevision(nextRevision),
        document: this.documentSummary(active.documentId),
      };
    } catch (error) {
      if (error instanceof FileConflictError) {
        active.state = "conflict";
        this.updateWorkspaceState("conflict");
        return {
          status: "conflict",
          message: error.message,
          document: this.documentSummary(active.documentId),
        };
      }

      if (isMissingFileError(error)) {
        active.state = "missing";
        this.updateWorkspaceState("missing");
      } else {
        active.state = "dirty";
        this.updateWorkspaceState("dirty");
      }
      return {
        status: "failed",
        message: error instanceof Error ? error.message : "The document could not be saved.",
        document: this.documentSummary(active.documentId),
      };
    } finally {
      this.operationInProgress = false;
    }
  }

  async checkExternalRevision(): Promise<ExternalRevisionOutcome> {
    this.assertIdle();
    const active = this.requireActive();
    this.operationInProgress = true;

    try {
      let currentRevision: FileRevision;
      try {
        currentRevision = await fileRevision(active.filePath);
      } catch (error) {
        if (!isMissingFileError(error)) {
          throw error;
        }
        if (this.hasUnsavedChanges(active)) {
          active.state = "conflict";
          this.updateWorkspaceState("conflict");
          return { status: "conflict", session: this.snapshot(active) };
        }
        active.state = "missing";
        this.updateWorkspaceState("missing");
        return { status: "missing", session: this.snapshot(active) };
      }

      if (revisionsMatch(currentRevision, active.originalRevision)) {
        return { status: "unchanged", session: this.snapshot(active) };
      }

      if (this.hasUnsavedChanges(active)) {
        active.state = "conflict";
        this.updateWorkspaceState("conflict");
        return { status: "conflict", session: this.snapshot(active) };
      }

      return await this.reloadActive("reloaded");
    } finally {
      this.operationInProgress = false;
    }
  }

  async discardAndReload(): Promise<ExternalRevisionOutcome> {
    this.assertIdle();
    this.requireActive();
    this.operationInProgress = true;
    try {
      return await this.reloadActive("reloaded");
    } finally {
      this.operationInProgress = false;
    }
  }

  async getDocumentSession(
    sessionId: string,
  ): Promise<HtmlWriterDocumentSession | undefined> {
    const active = this.active;
    if (!active || active.sessionId !== sessionId) {
      return undefined;
    }
    return {
      workspaceRoot: active.workspaceRoot,
      documentRelativePath: active.relativePath,
      documentHtml: active.model.instrumentedHtml,
    };
  }

  async getAssetWorkspaceRoot(): Promise<string | undefined> {
    return this.active?.workspaceRoot;
  }

  private async reloadActive(
    status: "reloaded",
  ): Promise<ExternalRevisionOutcome> {
    const active = this.requireActive();
    let loaded: LoadedDocument;
    try {
      loaded = await readStableDocument(active.filePath);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      active.pendingPatches = [];
      active.state = "missing";
      this.updateWorkspaceState("missing");
      return { status: "missing", session: this.snapshot(active) };
    }

    const model = buildDocumentModel(loaded.bytes);
    active.originalRevision = cloneRevision(loaded.revision);
    active.model = model;
    active.scriptCount = countScriptElements(model.source);
    active.pendingPatches = [];
    active.state = model.readOnly ? "read-only" : "saved";
    if (model.readOnly) {
      active.mode = "preview";
    }
    this.updateWorkspaceState(active.state);
    return { status, session: this.snapshot(active) };
  }

  private snapshot(active: ActiveDocument): DocumentSessionSnapshot {
    return {
      sessionId: active.sessionId,
      documentId: active.documentId,
      filePath: active.filePath,
      relativePath: active.relativePath,
      documentUrl: `html-writer://document/${active.sessionId}/${encodeRelativeProtocolPath(
        active.relativePath,
      )}`,
      originalRevision: cloneRevision(active.originalRevision),
      mode: active.mode,
      state: active.state,
      dirty: this.hasUnsavedChanges(active),
      readOnly: active.model.readOnly,
      readOnlyReason: active.model.readOnlyReason,
      scriptCount: active.scriptCount,
      islandCount: active.model.islands.length,
      pendingPatchCount: active.pendingPatches.length,
      pendingPatches: active.pendingPatches.map(cloneSubmission),
      source: active.model.source,
      instrumentedHtml: active.model.instrumentedHtml,
    };
  }

  private requireActive(): ActiveDocument {
    if (!this.active) {
      throw new Error("No document is open.");
    }
    return this.active;
  }

  private assertIdle(): void {
    if (this.operationInProgress) {
      throw new Error("A document operation is already in progress.");
    }
  }

  private hasUnsavedChanges(active: ActiveDocument): boolean {
    return (
      active.pendingPatches.length > 0 ||
      active.state === "dirty" ||
      active.state === "conflict"
    );
  }

  private updateWorkspaceState(state: DocumentState): void {
    if (!this.active) {
      return;
    }
    try {
      this.workspace.setDocumentState(this.active.documentId, state);
    } catch {
      // A workspace refresh may already have removed a missing document from
      // its rail. The active session still retains its trusted path and state.
    }
  }

  private documentSummary(documentId: DocumentId) {
    return this.workspace
      .snapshot()
      .documents.find((document) => document.id === documentId);
  }
}
