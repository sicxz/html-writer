import { randomUUID } from "node:crypto";
import { copyFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import {
  getReleaseTarget,
  isSafeRelativePath,
} from "./release-manifest.mjs";

export function containsForbiddenArchivePath(entry) {
  const normalized = String(entry).replaceAll("\\", "/");
  return normalized
    .split("/")
    .some(
      (segment) =>
        segment === "__MACOSX" ||
        segment === ".DS_Store" ||
        segment.startsWith("._"),
    );
}

export function listZipEntries(buffer) {
  const entries = [];
  for (let offset = 0; offset + 46 <= buffer.length; ) {
    const signature = buffer.readUInt32LE(offset);
    if (signature !== 0x02014b50) {
      offset += 1;
      continue;
    }
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const end = offset + 46 + fileNameLength + extraLength + commentLength;
    if (end > buffer.length) {
      throw new Error("ZIP central directory is truncated.");
    }
    entries.push(buffer.subarray(offset + 46, offset + 46 + fileNameLength).toString("utf8"));
    offset = end;
  }
  if (entries.length === 0) {
    throw new Error("ZIP has no readable central-directory entries.");
  }
  return entries;
}

const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_END_OF_CENTRAL_DIRECTORY_SIZE = 22;
const ZIP_MAX_COMMENT_BYTES = 0xffff;

async function readExactly(handle, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesRead === 0) {
      throw new Error("ZIP central directory is truncated.");
    }
    offset += bytesRead;
  }
}

async function readZipCentralDirectory(zipPath) {
  const handle = await open(zipPath, "r");
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.size < ZIP_END_OF_CENTRAL_DIRECTORY_SIZE) {
      throw new Error("ZIP has no readable central-directory entries.");
    }
    const tailLength = Math.min(
      details.size,
      ZIP_END_OF_CENTRAL_DIRECTORY_SIZE + ZIP_MAX_COMMENT_BYTES,
    );
    const tail = Buffer.alloc(tailLength);
    await readExactly(handle, tail, details.size - tailLength);

    let endOfCentralDirectory = -1;
    for (let offset = tail.length - ZIP_END_OF_CENTRAL_DIRECTORY_SIZE; offset >= 0; offset -= 1) {
      if (
        tail.readUInt32LE(offset) === ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE &&
        offset + ZIP_END_OF_CENTRAL_DIRECTORY_SIZE + tail.readUInt16LE(offset + 20) ===
          tail.length
      ) {
        endOfCentralDirectory = offset;
        break;
      }
    }
    if (endOfCentralDirectory < 0) {
      throw new Error("ZIP has no readable central-directory entries.");
    }
    const centralDirectorySize = tail.readUInt32LE(endOfCentralDirectory + 12);
    const centralDirectoryOffset = tail.readUInt32LE(endOfCentralDirectory + 16);
    if (
      centralDirectorySize === 0 ||
      centralDirectoryOffset + centralDirectorySize > details.size
    ) {
      throw new Error("ZIP central directory is truncated.");
    }
    const centralDirectory = Buffer.alloc(centralDirectorySize);
    await readExactly(handle, centralDirectory, centralDirectoryOffset);
    return centralDirectory;
  } finally {
    await handle.close();
  }
}

function assertSafeWindowsArchiveEntryPath(entryPath) {
  for (const segment of entryPath.split("/")) {
    if (/[<>:"\\|?*\u0000-\u001f]/u.test(segment) || /[ .]$/u.test(segment)) {
      throw new Error(`Release ZIP contains an unsafe Windows ZIP path: ${entryPath}`);
    }
    const baseName = segment
      .split(".", 1)[0]
      .replace(/[ .]+$/u, "")
      .normalize("NFC")
      .toLowerCase();
    if (
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$|clock\$)$/u.test(
        baseName,
      )
    ) {
      throw new Error(`Release ZIP contains an unsafe Windows ZIP path: ${entryPath}`);
    }
  }
}

function normalizeWindowsArchiveEntryPath(entryPath) {
  return entryPath
    .split("/")
    .map((segment) => segment.normalize("NFC").replace(/[ .]+$/u, "").toLowerCase())
    .join("/");
}

export async function verifyReleaseZip(zipPath, target = {}) {
  const entries = listZipEntries(await readZipCentralDirectory(zipPath));
  const seenEntries = new Set();
  for (const entry of entries) {
    const entryPath = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    if (!isSafeRelativePath(entryPath)) {
      throw new Error(`Release ZIP contains an unsafe ZIP path: ${entry}`);
    }
    const normalizedEntry = target.platform === "win32"
      ? normalizeWindowsArchiveEntryPath(entryPath)
      : entryPath.normalize("NFC").toLowerCase();
    if (seenEntries.has(normalizedEntry)) {
      throw new Error(`Release ZIP contains duplicate archive entry: ${entry}`);
    }
    if (target.platform === "win32") {
      assertSafeWindowsArchiveEntryPath(entryPath);
    }
    seenEntries.add(normalizedEntry);
  }
  const forbidden = entries.filter(containsForbiddenArchivePath);
  if (forbidden.length > 0) {
    throw new Error(
      `Release ZIP contains forbidden metadata: ${forbidden.join(", ")}`,
    );
  }
  return entries;
}

export function classifyMakerArtifact(artifactPath) {
  const name = path.basename(artifactPath).toLowerCase();
  if (name.endsWith(".dmg")) {
    return "dmg";
  }
  if (name.endsWith(".zip")) {
    return "zip";
  }
  return undefined;
}

function normalizeArtifacts(artifacts) {
  return artifacts.flatMap((artifact) => {
    if (typeof artifact === "string") {
      const kind = classifyMakerArtifact(artifact);
      return kind ? [{ kind, path: artifact }] : [];
    }
    return artifact?.kind && artifact?.path ? [artifact] : [];
  });
}

export async function finalizeReleaseArtifacts({
  manifest,
  targetId,
  artifacts,
  destinationRoot,
  allowIncomplete = false,
}) {
  const target = getReleaseTarget(manifest, targetId);
  const candidates = normalizeArtifacts(artifacts);
  const selected = [];

  for (const specification of target.artifacts) {
    const matches = candidates.filter(({ kind }) => kind === specification.kind);
    if (matches.length > 1) {
      throw new Error(
        `Maker produced more than one ${specification.kind} artifact for ${targetId}.`,
      );
    }
    if (matches.length === 0) {
      if (allowIncomplete) {
        continue;
      }
      throw new Error(
        `Maker did not produce required ${specification.kind} artifact for ${targetId}.`,
      );
    }
    selected.push({ ...specification, source: matches[0].path });
  }

  if (selected.length === 0) {
    throw new Error(`Maker produced no public artifacts for ${targetId}.`);
  }

  const targetDirectory = path.join(destinationRoot, targetId);
  const stagingDirectory = `${targetDirectory}.staging-${randomUUID()}`;
  const previousDirectory = `${targetDirectory}.previous-${randomUUID()}`;
  await mkdir(path.dirname(targetDirectory), { recursive: true });
  await mkdir(stagingDirectory, { recursive: true });

  try {
    for (const artifact of selected) {
      const stagedPath = path.join(stagingDirectory, artifact.fileName);
      try {
        await copyFile(artifact.source, stagedPath);
      } catch (error) {
        try {
          if (!(await stat(artifact.source)).isFile()) {
            throw new Error(`Release artifact is not a file: ${artifact.source}`);
          }
        } catch (inspectionError) {
          if (inspectionError instanceof Error && inspectionError.message.startsWith("Release artifact is not a file:")) {
            throw inspectionError;
          }
        }
        throw error;
      }
      const details = await stat(stagedPath);
      if (!details.isFile()) {
        throw new Error(`Release artifact is not a file: ${artifact.source}`);
      }
      if (artifact.kind === "zip") {
        await verifyReleaseZip(stagedPath, target);
      }
    }

    let movedPrevious = false;
    try {
      await rename(targetDirectory, previousDirectory);
      movedPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
    try {
      await rename(stagingDirectory, targetDirectory);
    } catch (error) {
      if (movedPrevious) {
        await rename(previousDirectory, targetDirectory);
      }
      throw error;
    }
    if (movedPrevious) {
      await rm(previousDirectory, { force: true, recursive: true });
    }
  } finally {
    await rm(stagingDirectory, { force: true, recursive: true });
  }

  return selected.map(({ fileName }) => path.join(targetDirectory, fileName));
}
