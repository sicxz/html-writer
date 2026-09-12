#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  loadReleaseManifest,
  repositoryRoot,
} from "./lib/release-manifest.mjs";

function inspectPng(buffer, asset) {
  const pngSignature = "89504e470d0a1a0a";
  if (
    buffer.length < 24 ||
    buffer.subarray(0, 8).toString("hex") !== pngSignature ||
    buffer.subarray(12, 16).toString("ascii") !== "IHDR"
  ) {
    throw new Error(`${asset.path} is not a valid PNG header.`);
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width !== asset.width || height !== asset.height) {
    throw new Error(
      `${asset.path} is ${width}x${height}; expected ${asset.width}x${asset.height}.`,
    );
  }
}

function inspectIcns(buffer, asset) {
  if (
    buffer.length < 8 ||
    buffer.subarray(0, 4).toString("ascii") !== "icns" ||
    buffer.readUInt32BE(4) !== buffer.length
  ) {
    throw new Error(`${asset.path} is not a valid ICNS container.`);
  }
}

function inspectIco(buffer, asset) {
  if (
    buffer.length < 6 ||
    buffer.readUInt16LE(0) !== 0 ||
    buffer.readUInt16LE(2) !== 1
  ) {
    throw new Error(`${asset.path} is not a valid ICO container.`);
  }
  const count = buffer.readUInt16LE(4);
  if (count === 0 || buffer.length < 6 + count * 16) {
    throw new Error(`${asset.path} has an invalid ICO directory.`);
  }
  const sizes = [];
  for (let index = 0; index < count; index += 1) {
    const offset = 6 + index * 16;
    const width = buffer.readUInt8(offset) || 256;
    const height = buffer.readUInt8(offset + 1) || 256;
    const imageLength = buffer.readUInt32LE(offset + 8);
    const imageOffset = buffer.readUInt32LE(offset + 12);
    if (width !== height || imageLength === 0 || imageOffset + imageLength > buffer.length) {
      throw new Error(`${asset.path} has an invalid ICO image entry.`);
    }
    sizes.push(width);
  }
  if (JSON.stringify(sizes) !== JSON.stringify(asset.sizes)) {
    throw new Error(
      `${asset.path} contains sizes ${sizes.join(", ")}; expected ${asset.sizes.join(", ")}.`,
    );
  }
}

export async function verifyBrandAssets({
  manifest,
  root = repositoryRoot,
} = {}) {
  const resolvedManifest = manifest ?? (await loadReleaseManifest());
  for (const asset of resolvedManifest.brandAssets) {
    const contents = await readFile(path.join(root, asset.path));
    const digest = createHash("sha256").update(contents).digest("hex");
    if (digest !== asset.sha256) {
      throw new Error(
        `${asset.path} failed its SHA-256 check (expected ${asset.sha256}, received ${digest}).`,
      );
    }
    if (asset.format === "png") {
      inspectPng(contents, asset);
    } else if (asset.format === "icns") {
      inspectIcns(contents, asset);
    } else if (asset.format === "ico") {
      inspectIco(contents, asset);
    }
  }
  return resolvedManifest.brandAssets.map(({ path: assetPath }) => assetPath);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const verified = await verifyBrandAssets();
  console.log(`Verified ${verified.length} checked-in brand assets.`);
}
