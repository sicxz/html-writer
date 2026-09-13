#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";

import { verifyReleaseBundle } from "./lib/release-bundle.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

function option(argumentsList, name) {
  const inline = argumentsList.find((entry) => entry.startsWith(`${name}=`));
  if (inline) {
    return inline.slice(name.length + 1);
  }
  const index = argumentsList.indexOf(name);
  return index >= 0 ? argumentsList[index + 1] : undefined;
}

export async function runVerifyReleaseBundle(argumentsList) {
  const bundleRoot = option(argumentsList, "--bundle");
  if (!bundleRoot) {
    throw new Error("Usage: verify-release-bundle --bundle <directory> [--commit <sha>] [--repository <owner/name>]");
  }
  const manifest = await loadReleaseManifest();
  return verifyReleaseBundle({
    manifest,
    bundleRoot: path.resolve(bundleRoot),
    commit: option(argumentsList, "--commit"),
    repository: option(argumentsList, "--repository"),
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await runVerifyReleaseBundle(process.argv.slice(2));
  console.log(
    `Verified release bundle for ${result.aggregateReceipt.source.tag} at ${result.aggregateReceipt.source.commit}.`,
  );
}
