import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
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
// Keep release builds independent of macOS SVG decoder availability. The SVG
// files remain the editable design sources; these checked-in master rasters are
// the deterministic inputs used to assemble the packaged artwork.
const iconSource = path.join(assets, "icon.png");
const dmgSource = path.join(assets, "dmg-background@2x.png");
const approvedIconHash =
  "1549b8fe20579eb04891a23fa7a18a432106685ca2002ac3a50a7f350f97ec9b";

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

await verifyApprovedIcon();
await mkdir(iconset, { recursive: true });

await Promise.all([
  renderPng(iconSource, path.join(iconset, "icon_16x16.png"), 16),
  renderPng(iconSource, path.join(iconset, "icon_16x16@2x.png"), 32),
  renderPng(iconSource, path.join(iconset, "icon_32x32.png"), 32),
  renderPng(iconSource, path.join(iconset, "icon_32x32@2x.png"), 64),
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

await execFileAsync("/usr/bin/iconutil", [
  "-c",
  "icns",
  iconset,
  "-o",
  path.join(assets, "icon.icns"),
]);

console.log("Generated HTML Writer icon and DMG brand assets.");
