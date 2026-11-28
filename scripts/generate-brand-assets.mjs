import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const assets = path.join(repositoryRoot, "assets");
const iconset = path.join(assets, "icon.iconset");
// Keep release builds independent of OS SVG decoder availability. The SVG
// files remain the editable design sources; these checked-in master rasters are
// the deterministic inputs used to assemble the packaged artwork.
const iconSource = path.join(assets, "icon.png");
const icoDestination = path.join(assets, "icon.ico");
const dmgSource = path.join(assets, "dmg-background@2x.png");
const approvedIconHash =
  "66947e573fe0b971a97ea47dadc0a002bd0609fa7e065b3ecbf95281b769f3e3";

async function verifyApprovedIcon() {
  const digest = createHash("sha256")
    .update(await readFile(iconSource))
    .digest("hex");
  if (digest !== approvedIconHash) {
    throw new Error(
      "assets/icon.png does not match the approved icon master. " +
        "Regenerate it from icon.svg at 1023px, resize it to 1024px, " +
        "visually verify the glyph, and update approvedIconHash.",
    );
  }
}

async function renderPng(source, destination, size) {
  await execFileAsync("/usr/bin/sips", [
    "-s",
    "format",
    "png",
    "-z",
    String(size),
    String(size),
    source,
    "--out",
    destination,
  ]);
}

/**
 * Packs PNG frames into a standard Vista+ multi-resolution Windows `.ico` file
 * without external native dependencies.
 */
function buildIcoFromPngBuffers(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // image type: icon
  header.writeUInt16LE(frames.length, 4);

  const directory = Buffer.alloc(frames.length * 16);
  let offset = header.length + directory.length;

  for (let index = 0; index < frames.length; index += 1) {
    const { size, data } = frames[index];
    const entryOffset = index * 16;
    const dimensionByte = size >= 256 ? 0 : size;
    directory.writeUInt8(dimensionByte, entryOffset);
    directory.writeUInt8(dimensionByte, entryOffset + 1);
    directory.writeUInt8(0, entryOffset + 2); // color palette
    directory.writeUInt8(0, entryOffset + 3); // reserved
    directory.writeUInt16LE(1, entryOffset + 4); // color planes
    directory.writeUInt16LE(32, entryOffset + 6); // bits per pixel
    directory.writeUInt32LE(data.length, entryOffset + 8);
    directory.writeUInt32LE(offset, entryOffset + 12);
    offset += data.length;
  }

  return Buffer.concat([header, directory, ...frames.map((frame) => frame.data)]);
}

await verifyApprovedIcon();

if (process.platform !== "darwin") {
  if (!existsSync(icoDestination) || (await stat(icoDestination)).size === 0) {
    throw new Error(
      "assets/icon.ico is missing. Run `npm run assets:brand` on macOS and commit the generated icon.ico.",
    );
  }
  console.log("Verified checked-in HTML Writer brand assets for non-macOS build.");
  process.exit(0);
}

await mkdir(iconset, { recursive: true });

const ico48Path = path.join(iconset, "icon_48x48.png");

await Promise.all([
  renderPng(iconSource, path.join(iconset, "icon_16x16.png"), 16),
  renderPng(iconSource, path.join(iconset, "icon_16x16@2x.png"), 32),
  renderPng(iconSource, path.join(iconset, "icon_32x32.png"), 32),
  renderPng(iconSource, path.join(iconset, "icon_32x32@2x.png"), 64),
  renderPng(iconSource, ico48Path, 48),
  renderPng(iconSource, path.join(iconset, "icon_128x128.png"), 128),
  renderPng(iconSource, path.join(iconset, "icon_128x128@2x.png"), 256),
  renderPng(iconSource, path.join(iconset, "icon_256x256.png"), 256),
  renderPng(iconSource, path.join(iconset, "icon_256x256@2x.png"), 512),
  renderPng(iconSource, path.join(iconset, "icon_512x512.png"), 512),
  renderPng(iconSource, path.join(iconset, "icon_512x512@2x.png"), 1024),
  execFileAsync("/usr/bin/sips", [
    "-s",
    "format",
    "png",
    "-z",
    "498",
    "658",
    dmgSource,
    "--out",
    path.join(assets, "dmg-background.png"),
  ]),
]);

const icoFrames = await Promise.all([
  { size: 16, file: path.join(iconset, "icon_16x16.png") },
  { size: 32, file: path.join(iconset, "icon_32x32.png") },
  { size: 48, file: ico48Path },
  { size: 64, file: path.join(iconset, "icon_32x32@2x.png") },
  { size: 128, file: path.join(iconset, "icon_128x128.png") },
  { size: 256, file: path.join(iconset, "icon_256x256.png") },
].map(async ({ size, file }) => ({ size, data: await readFile(file) })));

await writeFile(icoDestination, buildIcoFromPngBuffers(icoFrames));

// Remove 48x48 before iconutil because macOS .iconset only permits standard
// Apple icon sizes.
const { rm } = await import("node:fs/promises");
await rm(ico48Path, { force: true });

await execFileAsync("/usr/bin/iconutil", [
  "-c",
  "icns",
  iconset,
  "-o",
  path.join(assets, "icon.icns"),
]);

console.log("Generated HTML Writer .icns, .ico, and DMG brand assets.");
