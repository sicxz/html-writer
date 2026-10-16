interface StoredZipEntry {
  centralName: string;
  localName?: string;
  data?: string | Uint8Array;
  unixMode?: number;
  localFlags?: number;
  centralFlags?: number;
  localCrc32?: number;
  centralCrc32?: number;
  localCompressedSize?: number;
  centralCompressedSize?: number;
  localUncompressedSize?: number;
  centralUncompressedSize?: number;
}

export function crc32(bytes: Uint8Array): number {
  let checksum = 0xffffffff;
  for (const byte of bytes) {
    checksum ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      checksum = (checksum >>> 1) ^
        (checksum & 1 ? 0xedb88320 : 0);
    }
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

/**
 * Builds the small, uncompressed ZIP fixtures used by archive-hardening tests.
 * Local and central names are independently configurable so parser-differential
 * cases remain real ZIP structures rather than mocked entry lists.
 */
export function createStoredZip(entries: readonly StoredZipEntry[]): Buffer {
  const localRecords: Buffer[] = [];
  const centralRecords: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const localName = Buffer.from(entry.localName ?? entry.centralName, "utf8");
    const centralName = Buffer.from(entry.centralName, "utf8");
    const data = Buffer.from(entry.data ?? "");
    const checksum = crc32(data);
    const defaultMode = entry.centralName.endsWith("/") ? 0o040755 : 0o100644;
    const unixMode = entry.unixMode ?? defaultMode;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(entry.localFlags ?? 0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(entry.localCrc32 ?? checksum, 14);
    localHeader.writeUInt32LE(entry.localCompressedSize ?? data.length, 18);
    localHeader.writeUInt32LE(entry.localUncompressedSize ?? data.length, 22);
    localHeader.writeUInt16LE(localName.length, 26);
    localRecords.push(localHeader, localName, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(entry.centralFlags ?? 0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(entry.centralCrc32 ?? checksum, 16);
    centralHeader.writeUInt32LE(
      entry.centralCompressedSize ?? data.length,
      20,
    );
    centralHeader.writeUInt32LE(
      entry.centralUncompressedSize ?? data.length,
      24,
    );
    centralHeader.writeUInt16LE(centralName.length, 28);
    centralHeader.writeUInt32LE(
      (((unixMode & 0xffff) << 16) |
        (entry.centralName.endsWith("/") ? 0x10 : 0)) >>> 0,
      38,
    );
    centralHeader.writeUInt32LE(localOffset, 42);
    centralRecords.push(centralHeader, centralName);

    localOffset += localHeader.length + localName.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  endOfCentralDirectory.writeUInt16LE(entries.length, 8);
  endOfCentralDirectory.writeUInt16LE(entries.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDirectory.writeUInt32LE(localOffset, 16);

  return Buffer.concat([
    ...localRecords,
    centralDirectory,
    endOfCentralDirectory,
  ]);
}
