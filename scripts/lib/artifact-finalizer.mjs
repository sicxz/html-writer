import { randomUUID } from "node:crypto";
import { copyFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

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

const ZIP_CENTRAL_FILE_HEADER_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_LOCAL_FILE_HEADER_SIZE = 30;
const ZIP_DATA_DESCRIPTOR_FLAG = 0x0008;
const ZIP_MAX_SYMLINK_TARGET_BYTES = 16 * 1024;
const ZIP_UNIX_FILE_TYPE_MASK = 0o170000;
const ZIP_UNIX_SYMBOLIC_LINK = 0o120000;
const ZIP64_UINT16_SENTINEL = 0xffff;
const ZIP64_UINT32_SENTINEL = 0xffffffff;

function listZipEntryRecords(buffer) {
  const entries = [];
  for (let offset = 0; offset + 46 <= buffer.length; ) {
    const signature = buffer.readUInt32LE(offset);
    if (signature !== ZIP_CENTRAL_FILE_HEADER_SIGNATURE) {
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
    const fileName = Buffer.from(
      buffer.subarray(offset + 46, offset + 46 + fileNameLength),
    );
    entries.push({
      name: fileName.toString("utf8"),
      fileName,
      flags: buffer.readUInt16LE(offset + 8),
      compressionMethod: buffer.readUInt16LE(offset + 10),
      crc32: buffer.readUInt32LE(offset + 16),
      compressedSize: buffer.readUInt32LE(offset + 20),
      uncompressedSize: buffer.readUInt32LE(offset + 24),
      externalAttributes: buffer.readUInt32LE(offset + 38),
      localHeaderOffset: buffer.readUInt32LE(offset + 42),
    });
    offset = end;
  }
  if (entries.length === 0) {
    throw new Error("ZIP has no readable central-directory entries.");
  }
  return entries;
}

export function listZipEntries(buffer) {
  return listZipEntryRecords(buffer).map(({ name }) => name);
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
    const diskNumber = tail.readUInt16LE(endOfCentralDirectory + 4);
    const centralDirectoryDisk = tail.readUInt16LE(endOfCentralDirectory + 6);
    const entriesOnDisk = tail.readUInt16LE(endOfCentralDirectory + 8);
    const entryCount = tail.readUInt16LE(endOfCentralDirectory + 10);
    const centralDirectorySize = tail.readUInt32LE(endOfCentralDirectory + 12);
    const centralDirectoryOffset = tail.readUInt32LE(endOfCentralDirectory + 16);
    if (
      entryCount === ZIP64_UINT16_SENTINEL ||
      centralDirectorySize === ZIP64_UINT32_SENTINEL ||
      centralDirectoryOffset === ZIP64_UINT32_SENTINEL
    ) {
      throw new Error("ZIP64 release archives are unsupported.");
    }
    if (
      diskNumber !== 0 ||
      centralDirectoryDisk !== 0 ||
      entriesOnDisk !== entryCount
    ) {
      throw new Error("Multi-disk release ZIP archives are unsupported.");
    }
    if (
      centralDirectorySize === 0 ||
      centralDirectoryOffset + centralDirectorySize > details.size
    ) {
      throw new Error("ZIP central directory is truncated.");
    }
    const centralDirectory = Buffer.alloc(centralDirectorySize);
    await readExactly(handle, centralDirectory, centralDirectoryOffset);
    return {
      centralDirectory,
      centralDirectoryOffset,
      entryCount,
    };
  } finally {
    await handle.close();
  }
}

function isZipSymbolicLink(entry) {
  const unixMode = entry.externalAttributes >>> 16;
  return (unixMode & ZIP_UNIX_FILE_TYPE_MASK) === ZIP_UNIX_SYMBOLIC_LINK;
}

function assertSafeZipSymbolicLink(entry, target, platform) {
  if (platform === "win32") {
    throw new Error(
      `Release ZIP contains a symbolic link unsupported by Windows extraction: ${entry.name}`,
    );
  }
  if (
    target.length === 0 ||
    target.includes("\0") ||
    target.includes("\\") ||
    path.posix.isAbsolute(target) ||
    /^[A-Za-z]:/u.test(target)
  ) {
    throw new Error(
      `Release ZIP contains an unsafe symbolic link target: ${entry.name} -> ${target}`,
    );
  }
  const resolvedTarget = path.posix.normalize(
    path.posix.join(path.posix.dirname(entry.name), target),
  );
  if (!isSafeRelativePath(resolvedTarget)) {
    throw new Error(
      `Release ZIP contains an unsafe symbolic link target: ${entry.name} -> ${target}`,
    );
  }
}

async function readSymbolicLinkTarget(handle, entry, dataOffset) {
  if (
    entry.flags & 0x0001 ||
    entry.compressedSize > ZIP_MAX_SYMLINK_TARGET_BYTES ||
    entry.uncompressedSize > ZIP_MAX_SYMLINK_TARGET_BYTES
  ) {
    throw new Error(
      `Release ZIP contains an unreadable symbolic link: ${entry.name}`,
    );
  }
  const compressed = Buffer.alloc(entry.compressedSize);
  await readExactly(handle, compressed, dataOffset);
  let targetBytes;
  if (entry.compressionMethod === 0) {
    targetBytes = compressed;
  } else if (entry.compressionMethod === 8) {
    try {
      targetBytes = inflateRawSync(compressed, {
        maxOutputLength: ZIP_MAX_SYMLINK_TARGET_BYTES,
      });
    } catch (error) {
      throw new Error(
        `Release ZIP contains an unreadable symbolic link: ${entry.name}`,
        { cause: error },
      );
    }
  } else {
    throw new Error(
      `Release ZIP contains an unsupported symbolic link compression method: ${entry.name}`,
    );
  }
  if (targetBytes.length !== entry.uncompressedSize) {
    throw new Error(
      `Release ZIP contains an unreadable symbolic link: ${entry.name}`,
    );
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(targetBytes);
  } catch (error) {
    throw new Error(
      `Release ZIP contains a non-UTF-8 symbolic link target: ${entry.name}`,
      { cause: error },
    );
  }
}

async function verifyZipLocalEntries(
  zipPath,
  entries,
  centralDirectoryOffset,
  platform,
) {
  // Native extractors consume local headers, while our inventory is sourced
  // from the central directory. Bind both views before any archive is handed
  // to ditto or Expand-Archive so they cannot disagree about output paths.
  const handle = await open(zipPath, "r");
  const symbolicLinkPaths = [];
  try {
    for (const entry of entries) {
      if (
        entry.compressedSize === ZIP64_UINT32_SENTINEL ||
        entry.uncompressedSize === ZIP64_UINT32_SENTINEL ||
        entry.localHeaderOffset === ZIP64_UINT32_SENTINEL
      ) {
        throw new Error(
          `Release ZIP contains an unsupported ZIP64 entry: ${entry.name}`,
        );
      }
      if (
        entry.localHeaderOffset >
        centralDirectoryOffset - ZIP_LOCAL_FILE_HEADER_SIZE
      ) {
        throw new Error(
          `Release ZIP contains an invalid local header offset: ${entry.name}`,
        );
      }
      const header = Buffer.alloc(ZIP_LOCAL_FILE_HEADER_SIZE);
      await readExactly(handle, header, entry.localHeaderOffset);
      if (header.readUInt32LE(0) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
        throw new Error(
          `Release ZIP contains an invalid local file header: ${entry.name}`,
        );
      }
      const localFlags = header.readUInt16LE(6);
      const localCompressionMethod = header.readUInt16LE(8);
      const localCrc32 = header.readUInt32LE(14);
      const localCompressedSize = header.readUInt32LE(18);
      const localUncompressedSize = header.readUInt32LE(22);
      if (
        localFlags !== entry.flags ||
        localCompressionMethod !== entry.compressionMethod
      ) {
        throw new Error(
          `Release ZIP local header metadata disagrees with its central directory entry: ${entry.name}`,
        );
      }
      if (
        localCompressedSize === ZIP64_UINT32_SENTINEL ||
        localUncompressedSize === ZIP64_UINT32_SENTINEL
      ) {
        throw new Error(
          `Release ZIP contains an unsupported ZIP64 local entry: ${entry.name}`,
        );
      }
      const usesDataDescriptor = (localFlags & ZIP_DATA_DESCRIPTOR_FLAG) !== 0;
      if (usesDataDescriptor && isZipSymbolicLink(entry)) {
        throw new Error(
          `Release ZIP contains a symbolic link with an unsupported data descriptor: ${entry.name}`,
        );
      }
      if (
        !usesDataDescriptor &&
        (localCrc32 !== entry.crc32 ||
          localCompressedSize !== entry.compressedSize ||
          localUncompressedSize !== entry.uncompressedSize)
      ) {
        throw new Error(
          `Release ZIP local header CRC or size metadata disagrees with its central directory entry: ${entry.name}`,
        );
      }
      const localNameLength = header.readUInt16LE(26);
      const localExtraLength = header.readUInt16LE(28);
      const localName = Buffer.alloc(localNameLength);
      await readExactly(
        handle,
        localName,
        entry.localHeaderOffset + ZIP_LOCAL_FILE_HEADER_SIZE,
      );
      if (!localName.equals(entry.fileName)) {
        throw new Error(
          `Release ZIP local filename does not match its central filename: ${entry.name}`,
        );
      }
      const dataOffset =
        entry.localHeaderOffset +
        ZIP_LOCAL_FILE_HEADER_SIZE +
        localNameLength +
        localExtraLength;
      if (dataOffset + entry.compressedSize > centralDirectoryOffset) {
        throw new Error(
          `Release ZIP entry data overlaps its central directory: ${entry.name}`,
        );
      }
      if (isZipSymbolicLink(entry)) {
        const target = await readSymbolicLinkTarget(handle, entry, dataOffset);
        assertSafeZipSymbolicLink(entry, target, platform);
        symbolicLinkPaths.push(entry.name.replace(/\/$/u, ""));
      }
    }
  } finally {
    await handle.close();
  }

  for (const symbolicLinkPath of symbolicLinkPaths) {
    const normalizedSymbolicLinkPath = symbolicLinkPath
      .normalize("NFC")
      .toLowerCase();
    const child = entries.find(
      ({ name }) => {
        const normalizedName = name
          .replace(/\/$/u, "")
          .normalize("NFC")
          .toLowerCase();
        return normalizedName.startsWith(`${normalizedSymbolicLinkPath}/`);
      },
    );
    if (child) {
      throw new Error(
        `Release ZIP contains an entry beneath symbolic link ${symbolicLinkPath}: ${child.name}`,
      );
    }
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

function normalizeArchiveEntrySeparators(entry, platform) {
  if (platform !== "win32" || !entry.includes("\\")) {
    return entry;
  }
  if (entry.includes("/")) {
    throw new Error(`Release ZIP contains an unsafe Windows ZIP path: ${entry}`);
  }
  return entry.replaceAll("\\", "/");
}

export async function verifyReleaseZip(zipPath, target = {}) {
  const { centralDirectory, centralDirectoryOffset, entryCount } =
    await readZipCentralDirectory(zipPath);
  const records = listZipEntryRecords(centralDirectory);
  if (records.length !== entryCount) {
    throw new Error("ZIP central-directory entry count is inconsistent.");
  }
  const entries = records.map(({ name }) => name);
  const seenEntries = new Set();
  for (const entry of entries) {
    const portableEntry = normalizeArchiveEntrySeparators(
      entry,
      target.platform,
    );
    const entryPath = portableEntry.endsWith("/")
      ? portableEntry.slice(0, -1)
      : portableEntry;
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
  await verifyZipLocalEntries(
    zipPath,
    records,
    centralDirectoryOffset,
    target.platform,
  );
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
