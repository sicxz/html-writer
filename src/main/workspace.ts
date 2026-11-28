import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import type {
  DocumentId,
  DocumentState,
  DocumentSummary,
  RecentWorkspace,
  WorkspaceHandle,
  WorkspaceSnapshot,
  WorkspaceWarning,
} from "../shared/contracts";
import { isRealPathContained } from "../shared/security";
import { atomicWriteFile } from "./file-system";

const HTML_EXTENSION = /\.html?$/i;
const BACKUP_DIRECTORY = ".html-writer-backups";
const RECENT_WORKSPACE_LIMIT = 5;

export interface DiscoveredHtmlDocument {
  absolutePath: string;
  relativePath: string;
}

export interface DiscoveryResult {
  documents: DiscoveredHtmlDocument[];
  warnings: WorkspaceWarning[];
}

type WorkspaceDiscovery = (rootPath: string) => Promise<DiscoveryResult>;

function toPortableRelativePath(rootPath: string, targetPath: string): string {
  return path.relative(rootPath, targetPath).split(path.sep).join("/");
}

export async function discoverHtmlDocuments(rootPath: string): Promise<DiscoveryResult> {
  const canonicalRoot = await realpath(rootPath);
  const documents: DiscoveredHtmlDocument[] = [];
  const warnings: WorkspaceWarning[] = [];

  async function visit(directoryPath: string): Promise<void> {
    let directory;
    try {
      directory = await opendir(directoryPath);
    } catch (error) {
      warnings.push({
        path: toPortableRelativePath(canonicalRoot, directoryPath) || ".",
        message: `Could not read directory: ${(error as Error).message}`,
      });
      return;
    }

    for await (const entry of directory) {
      if (entry.name === BACKUP_DIRECTORY) {
        continue;
      }

      const entryPath = path.join(directoryPath, entry.name);
      const relativePath = toPortableRelativePath(canonicalRoot, entryPath);
      if (entry.isSymbolicLink()) {
        warnings.push({
          path: relativePath,
          message: "Skipped symbolic link.",
        });
        continue;
      }

      if (entry.isDirectory()) {
        await visit(entryPath);
        continue;
      }

      if (!entry.isFile() || !HTML_EXTENSION.test(entry.name)) {
        continue;
      }

      try {
        const canonicalFile = await realpath(entryPath);
        if (!isRealPathContained(canonicalRoot, canonicalFile)) {
          warnings.push({
            path: relativePath,
            message: "Skipped a file that resolves outside the workspace.",
          });
          continue;
        }
        documents.push({
          absolutePath: canonicalFile,
          relativePath,
        });
      } catch (error) {
        warnings.push({
          path: relativePath,
          message: `Could not inspect file: ${(error as Error).message}`,
        });
      }
    }
  }

  await visit(canonicalRoot);
  documents.sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath, undefined, {
      numeric: true,
      sensitivity: "base",
    }),
  );
  return { documents, warnings };
}

interface StoredRecentWorkspace extends RecentWorkspace {
  path: string;
  lastDocumentRelativePath?: string;
}

interface PreferencesFile {
  schemaVersion: 1;
  recentWorkspaces: StoredRecentWorkspace[];
}

interface ActiveWorkspaceBase {
  handle: WorkspaceHandle;
  rootPath: string;
  warnings: WorkspaceWarning[];
  documentIdsByRelativePath: Map<string, DocumentId>;
  documentsById: Map<DocumentId, DiscoveredHtmlDocument>;
  selectedDocumentId?: DocumentId;
  states: Map<DocumentId, DocumentState>;
}

type ActiveWorkspace =
  | (ActiveWorkspaceBase & {
      kind: "folder";
      filePath?: never;
    })
  | (ActiveWorkspaceBase & {
      kind: "file";
      filePath: string;
    });

function parseStoredRecentWorkspace(value: unknown): StoredRecentWorkspace | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const item = value as Record<string, unknown>;
  if (
    typeof item.handle !== "string" ||
    typeof item.name !== "string" ||
    typeof item.displayPath !== "string" ||
    typeof item.lastOpenedAt !== "string" ||
    typeof item.path !== "string" ||
    (item.lastDocumentRelativePath !== undefined &&
      typeof item.lastDocumentRelativePath !== "string")
  ) {
    return undefined;
  }

  const kind =
    item.kind === undefined || item.kind === "folder"
      ? "folder"
      : item.kind === "file"
        ? "file"
        : undefined;
  if (!kind) {
    return undefined;
  }

  return {
    handle: item.handle,
    kind,
    name: item.name,
    displayPath: item.displayPath,
    path: item.path,
    lastOpenedAt: item.lastOpenedAt,
    lastDocumentRelativePath: item.lastDocumentRelativePath as string | undefined,
  };
}

function isInsideBackupDirectory(filePath: string): boolean {
  return filePath.split(path.sep).includes(BACKUP_DIRECTORY);
}

async function inspectSingleHtmlFile(
  requestedFilePath: string,
): Promise<{ rootPath: string; document: DiscoveredHtmlDocument }> {
  const requestedMetadata = await lstat(requestedFilePath);
  if (requestedMetadata.isSymbolicLink()) {
    throw new Error("The selected file is a symbolic link and cannot be opened safely.");
  }
  if (!requestedMetadata.isFile()) {
    throw new Error("The selected path is not a regular file.");
  }

  const canonicalFile = await realpath(requestedFilePath);
  const canonicalMetadata = await lstat(canonicalFile);
  if (!canonicalMetadata.isFile()) {
    throw new Error("The selected path is not a regular file.");
  }
  if (!HTML_EXTENSION.test(path.basename(canonicalFile))) {
    throw new Error("Select an HTML file with an .html or .htm extension.");
  }
  if (isInsideBackupDirectory(canonicalFile)) {
    throw new Error("Files inside an HTML Writer backup directory cannot be opened directly.");
  }

  const canonicalRoot = await realpath(path.dirname(canonicalFile));
  if (!isRealPathContained(canonicalRoot, canonicalFile)) {
    throw new Error("The selected HTML file resolves outside its parent directory.");
  }

  return {
    rootPath: canonicalRoot,
    document: {
      absolutePath: canonicalFile,
      relativePath: toPortableRelativePath(canonicalRoot, canonicalFile),
    },
  };
}

export class WorkspaceService {
  private recentWorkspaces: StoredRecentWorkspace[] = [];
  private active?: ActiveWorkspace;
  private openGeneration = 0;
  private refreshGeneration = 0;
  private preferenceWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly preferencesPath: string,
    private readonly discoverDocuments: WorkspaceDiscovery = discoverHtmlDocuments,
  ) {}

  async initialize(): Promise<void> {
    try {
      const stored = JSON.parse(await readFile(this.preferencesPath, "utf8")) as {
        schemaVersion?: unknown;
        recentWorkspaces?: unknown;
      };
      if (stored.schemaVersion !== 1 || !Array.isArray(stored.recentWorkspaces)) {
        return;
      }
      this.recentWorkspaces = stored.recentWorkspaces
        .flatMap((item) => {
          const parsed = parseStoredRecentWorkspace(item);
          return parsed ? [parsed] : [];
        })
        .slice(0, RECENT_WORKSPACE_LIMIT);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.recentWorkspaces = [];
      }
    }
  }

  getRecentWorkspaces(): RecentWorkspace[] {
    return this.recentWorkspaces.map(({ path: _path, lastDocumentRelativePath: _last, ...item }) => ({
      ...item,
    }));
  }

  async rootPath(): Promise<string> {
    if (!this.active) {
      throw new Error("No workspace is open.");
    }
    return this.active.rootPath;
  }

  async openWorkspace(requestedRootPath: string): Promise<WorkspaceSnapshot> {
    const generation = ++this.openGeneration;
    const canonicalRoot = await realpath(requestedRootPath);
    this.throwIfOpenWasSuperseded(generation);
    const matchingRecent = this.recentWorkspaces.find(
      (item) => item.kind === "folder" && item.path === canonicalRoot,
    );
    const handle = matchingRecent?.handle ?? randomUUID();
    const candidate: ActiveWorkspace = {
      handle,
      kind: "folder",
      rootPath: canonicalRoot,
      warnings: [],
      documentIdsByRelativePath: new Map(),
      documentsById: new Map(),
      states: new Map(),
    };

    const discovery = await this.discoverDocuments(canonicalRoot);
    this.throwIfOpenWasSuperseded(generation);
    this.active = this.withDiscovery(candidate, discovery);
    const snapshot = this.snapshot();
    const stored: StoredRecentWorkspace = {
      handle,
      kind: "folder",
      name: path.basename(canonicalRoot),
      displayPath: canonicalRoot,
      path: canonicalRoot,
      lastOpenedAt: new Date().toISOString(),
      lastDocumentRelativePath: matchingRecent?.lastDocumentRelativePath,
    };
    await this.rememberRecent(stored, generation);
    return snapshot;
  }

  async openFile(requestedFilePath: string): Promise<WorkspaceSnapshot> {
    const generation = ++this.openGeneration;
    const inspected = await inspectSingleHtmlFile(requestedFilePath);
    this.throwIfOpenWasSuperseded(generation);
    const canonicalFile = inspected.document.absolutePath;
    const matchingRecent = this.recentWorkspaces.find(
      (item) => item.kind === "file" && item.path === canonicalFile,
    );
    const handle = matchingRecent?.handle ?? randomUUID();
    const candidate: ActiveWorkspace = {
      handle,
      kind: "file",
      rootPath: inspected.rootPath,
      filePath: canonicalFile,
      warnings: [],
      documentIdsByRelativePath: new Map(),
      documentsById: new Map(),
      states: new Map(),
    };

    this.active = this.withDiscovery(candidate, {
      documents: [inspected.document],
      warnings: [],
    });
    const snapshot = this.snapshot();
    const stored: StoredRecentWorkspace = {
      handle,
      kind: "file",
      name: path.basename(canonicalFile),
      displayPath: canonicalFile,
      path: canonicalFile,
      lastOpenedAt: new Date().toISOString(),
      lastDocumentRelativePath: inspected.document.relativePath,
    };
    await this.rememberRecent(stored, generation);
    return snapshot;
  }

  async openRecentWorkspace(handle: WorkspaceHandle): Promise<WorkspaceSnapshot> {
    const recent = this.recentWorkspaces.find((item) => item.handle === handle);
    if (!recent) {
      throw new Error("Unknown recent workspace.");
    }
    return recent.kind === "file"
      ? this.openFile(recent.path)
      : this.openWorkspace(recent.path);
  }

  async refresh(): Promise<WorkspaceSnapshot> {
    if (!this.active) {
      throw new Error("No workspace is open.");
    }
    const active = this.active;
    const openGeneration = this.openGeneration;
    const refreshGeneration = ++this.refreshGeneration;
    let discovery: DiscoveryResult;
    if (active.kind === "file") {
      try {
        const inspected = await inspectSingleHtmlFile(active.filePath);
        discovery = {
          documents: [inspected.document],
          warnings: [],
        };
      } catch (error) {
        discovery = {
          documents: [],
          warnings: [
            {
              path: path.basename(active.filePath),
              message: `Could not inspect file: ${(error as Error).message}`,
            },
          ],
        };
      }
    } else {
      discovery = await this.discoverDocuments(active.rootPath);
    }
    if (
      this.active !== active ||
      this.openGeneration !== openGeneration ||
      this.refreshGeneration !== refreshGeneration
    ) {
      return this.snapshot();
    }
    this.active = this.withDiscovery(active, discovery);
    return this.snapshot();
  }

  selectDocument(documentId: DocumentId): WorkspaceSnapshot {
    this.resolveDocumentPath(documentId);
    if (!this.active) {
      throw new Error("No workspace is open.");
    }
    this.active.selectedDocumentId = documentId;
    return this.snapshot();
  }

  setDocumentState(documentId: DocumentId, state: DocumentState): WorkspaceSnapshot {
    this.resolveDocumentPath(documentId);
    this.active?.states.set(documentId, state);
    return this.snapshot();
  }

  resolveDocumentPath(documentId: DocumentId): string {
    const document = this.active?.documentsById.get(documentId);
    if (!document) {
      throw new Error("Unknown document.");
    }
    return document.absolutePath;
  }

  relativePathFor(documentId: DocumentId): string {
    const document = this.active?.documentsById.get(documentId);
    if (!document) {
      throw new Error("Unknown document.");
    }
    return document.relativePath;
  }

  snapshot(): WorkspaceSnapshot {
    if (!this.active) {
      throw new Error("No workspace is open.");
    }
    const documents = [...this.active.documentsById.entries()].map(([id, document]) =>
      this.toSummary(id, document),
    );
    documents.sort((left, right) =>
      left.relativePath.localeCompare(right.relativePath, undefined, {
        numeric: true,
        sensitivity: "base",
      }),
    );
    return {
      handle: this.active.handle,
      kind: this.active.kind,
      name:
        this.active.kind === "file"
          ? path.basename(this.active.filePath)
          : path.basename(this.active.rootPath),
      displayPath:
        this.active.kind === "file"
          ? this.active.filePath
          : this.active.rootPath,
      documents,
      warnings: [...this.active.warnings],
      selectedDocumentId: this.active.selectedDocumentId,
    };
  }

  private withDiscovery(
    workspace: ActiveWorkspace,
    discovery: DiscoveryResult,
  ): ActiveWorkspace {
    const nextWorkspace: ActiveWorkspace = {
      ...workspace,
      warnings: discovery.warnings,
      documentIdsByRelativePath: new Map(workspace.documentIdsByRelativePath),
      documentsById: new Map(),
      states: new Map(workspace.states),
    };
    const nextDocumentsById = new Map<DocumentId, DiscoveredHtmlDocument>();

    for (const document of discovery.documents) {
      const existingId = nextWorkspace.documentIdsByRelativePath.get(document.relativePath);
      const id = existingId ?? randomUUID();
      nextWorkspace.documentIdsByRelativePath.set(document.relativePath, id);
      nextDocumentsById.set(id, document);
      if (!nextWorkspace.states.has(id)) {
        nextWorkspace.states.set(id, "saved");
      }
    }

    nextWorkspace.documentsById = nextDocumentsById;
    if (
      nextWorkspace.selectedDocumentId &&
      !nextWorkspace.documentsById.has(nextWorkspace.selectedDocumentId)
    ) {
      nextWorkspace.selectedDocumentId = undefined;
    }
    if (
      nextWorkspace.kind === "file" &&
      nextWorkspace.documentsById.size === 1 &&
      !nextWorkspace.selectedDocumentId
    ) {
      nextWorkspace.selectedDocumentId = nextWorkspace.documentsById.keys().next().value;
    }
    return nextWorkspace;
  }

  private toSummary(id: DocumentId, document: DiscoveredHtmlDocument): DocumentSummary {
    if (!this.active) {
      throw new Error("No workspace is open.");
    }
    const directory = path.posix.dirname(document.relativePath);
    return {
      id,
      name: path.posix.basename(document.relativePath),
      relativePath: document.relativePath,
      directory: directory === "." ? "ROOT" : directory,
      depth: document.relativePath.split("/").length - 1,
      selected: this.active.selectedDocumentId === id,
      state: this.active.states.get(id) ?? "saved",
    };
  }

  private async persistPreferences(): Promise<void> {
    const preferences: PreferencesFile = {
      schemaVersion: 1,
      recentWorkspaces: this.recentWorkspaces,
    };
    const serializedPreferences = `${JSON.stringify(preferences, null, 2)}\n`;
    const write = this.preferenceWrite
      .catch(() => undefined)
      .then(() => atomicWriteFile(this.preferencesPath, serializedPreferences));
    this.preferenceWrite = write;
    await write;
  }

  private async rememberRecent(
    stored: StoredRecentWorkspace,
    generation: number,
  ): Promise<void> {
    this.recentWorkspaces = [
      stored,
      ...this.recentWorkspaces.filter(
        (item) => item.kind !== stored.kind || item.path !== stored.path,
      ),
    ].slice(0, RECENT_WORKSPACE_LIMIT);
    await this.persistPreferences();
    this.throwIfOpenWasSuperseded(generation);
  }

  private throwIfOpenWasSuperseded(generation: number): void {
    if (generation !== this.openGeneration) {
      throw new Error("Workspace open was superseded by a newer request.");
    }
  }
}
