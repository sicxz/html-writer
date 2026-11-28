import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import type { FileRevision } from "../shared/contracts";
import { isRealPathContained } from "../shared/security";

export class FileConflictError extends Error {
  constructor(message = "The file changed outside HTML Writer.") {
    super(message);
    this.name = "FileConflictError";
  }
}

export class UnsafePathError extends Error {
  constructor(message = "The requested file is outside the active workspace.") {
    super(message);
    this.name = "UnsafePathError";
  }
}

export function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function fileRevision(filePath: string): Promise<FileRevision> {
  const [bytes, metadata] = await Promise.all([readFile(filePath), stat(filePath)]);
  if (!metadata.isFile()) {
    throw new Error("The selected path is not a regular file.");
  }

  return {
    hash: hashBytes(bytes),
    mtimeMs: metadata.mtimeMs,
    size: metadata.size,
  };
}

export function revisionsMatch(left: FileRevision, right: FileRevision): boolean {
  return (
    left.hash === right.hash &&
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size
  );
}

export async function assertContainedExistingFile(
  workspaceRoot: string,
  filePath: string,
): Promise<string> {
  const [rootRealPath, fileRealPath] = await Promise.all([
    realpath(workspaceRoot),
    realpath(filePath),
  ]);
  if (!isRealPathContained(rootRealPath, fileRealPath)) {
    throw new UnsafePathError();
  }

  const metadata = await stat(fileRealPath);
  if (!metadata.isFile()) {
    throw new UnsafePathError("The requested path is not a regular file.");
  }
  return fileRealPath;
}

async function syncDirectory(directoryPath: string): Promise<void> {
  let directory;
  try {
    directory = await open(directoryPath, "r");
    await directory.sync();
  } catch {
    // Some filesystems do not permit directory fsync. The file itself has
    // already been synced and renamed atomically, so this is best-effort.
  } finally {
    await directory?.close().catch(() => undefined);
  }
}

async function stageAtomicFile(
  filePath: string,
  data: string | Uint8Array,
  mode: number,
): Promise<string> {
  const directory = path.dirname(filePath);
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.html-writer-${randomUUID()}.tmp`,
  );
  let handle;
  try {
    handle = await open(temporaryPath, "wx", mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(temporaryPath, mode);
    return temporaryPath;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 150];

function isTransientWindowsLockError(error: unknown): boolean {
  if (process.platform !== "win32") {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function renameWithWindowsRetry(
  temporaryPath: string,
  filePath: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporaryPath, filePath);
      return;
    } catch (error) {
      const delayMs = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
      if (!isTransientWindowsLockError(error) || delayMs === undefined) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function publishStagedFile(
  temporaryPath: string,
  filePath: string,
): Promise<void> {
  await renameWithWindowsRetry(temporaryPath, filePath);
  await syncDirectory(path.dirname(filePath));
}

export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });

  let mode = 0o644;
  try {
    mode = (await stat(filePath)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const temporaryPath = await stageAtomicFile(filePath, data, mode);
  try {
    await publishStagedFile(temporaryPath, filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function backupTimestamp(): string {
  return `${new Date().toISOString().replaceAll(/[-:.TZ]/g, "")}-${randomUUID()}`;
}

function backupDirectory(workspaceRoot: string, filePath: string): string {
  const relativePath = path.relative(workspaceRoot, filePath);
  if (
    relativePath.length === 0 ||
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    throw new UnsafePathError();
  }

  return path.join(workspaceRoot, ".html-writer-backups", relativePath);
}

async function safeBackupDirectory(
  workspaceRoot: string,
  filePath: string,
  createMissing: boolean,
): Promise<string> {
  const directory = backupDirectory(workspaceRoot, filePath);
  const relativeDirectory = path.relative(workspaceRoot, directory);
  let currentPath = workspaceRoot;

  for (const component of relativeDirectory.split(path.sep)) {
    currentPath = path.join(currentPath, component);
    let metadata;
    try {
      metadata = await lstat(currentPath);
    } catch (error) {
      if (!createMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }

      try {
        await mkdir(currentPath);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") {
          throw mkdirError;
        }
      }
      metadata = await lstat(currentPath);
    }

    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new UnsafePathError(
        "The backup path contains a symbolic link or non-directory component.",
      );
    }
  }

  const directoryRealPath = await realpath(directory);
  if (!isRealPathContained(workspaceRoot, directoryRealPath)) {
    throw new UnsafePathError("The backup path is outside the active workspace.");
  }

  return directory;
}

async function createBackup(
  workspaceRoot: string,
  filePath: string,
  mode: number,
): Promise<string> {
  const directory = await safeBackupDirectory(workspaceRoot, filePath, true);
  const extension = path.extname(filePath) || ".html";
  const backupPath = path.join(directory, `${backupTimestamp()}${extension}`);
  await copyFile(filePath, backupPath, constants.COPYFILE_EXCL);
  await chmod(backupPath, mode);
  return backupPath;
}

async function pruneBackups(
  workspaceRoot: string,
  filePath: string,
  limit: number,
): Promise<void> {
  const directory = await safeBackupDirectory(workspaceRoot, filePath, false);
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  await Promise.all(
    files.slice(limit).map((name) => unlink(path.join(directory, name))),
  );
}

export interface SaveWithBackupOptions {
  workspaceRoot: string;
  filePath: string;
  data: string | Uint8Array;
  expectedRevision?: FileRevision;
  backupLimit?: number;
  beforePublish?: () => Promise<void>;
}

export async function saveWithBackup({
  workspaceRoot,
  filePath,
  data,
  expectedRevision,
  backupLimit = 10,
  beforePublish,
}: SaveWithBackupOptions): Promise<FileRevision> {
  if (!Number.isInteger(backupLimit) || backupLimit < 1) {
    throw new RangeError("backupLimit must be a positive integer.");
  }

  const workspaceRealRoot = await realpath(workspaceRoot);
  const containedPath = await assertContainedExistingFile(workspaceRealRoot, filePath);
  const currentRevision = await fileRevision(containedPath);
  if (expectedRevision && !revisionsMatch(currentRevision, expectedRevision)) {
    throw new FileConflictError();
  }

  const metadata = await stat(containedPath);
  const mode = metadata.mode & 0o777;
  const temporaryPath = await stageAtomicFile(containedPath, data, mode);
  try {
    await createBackup(workspaceRealRoot, containedPath, mode);
    await beforePublish?.();
    const publicationRevision = await fileRevision(containedPath);
    if (!revisionsMatch(publicationRevision, currentRevision)) {
      throw new FileConflictError(
        "The file changed outside HTML Writer while the save was being prepared.",
      );
    }
    await publishStagedFile(temporaryPath, containedPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
  const nextRevision = await fileRevision(containedPath);
  // Retention maintenance happens after the atomic replacement is durable.
  // A pruning error must not make callers believe the save itself failed and
  // keep a stale revision in memory.
  await pruneBackups(workspaceRealRoot, containedPath, backupLimit).catch(
    () => undefined,
  );
  return nextRevision;
}
