#!/usr/bin/env node

import path from "node:path";
import { pathToFileURL } from "node:url";

import { verifyReleaseBundle } from "./lib/release-bundle.mjs";
import { parseCliOptions } from "./lib/cli-options.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

export async function runVerifyReleaseBundle(options) {
  const bundleRoot = options.bundle;
  if (!bundleRoot) {
    throw new Error("Usage: verify-release-bundle --bundle <directory> [--commit <sha>] [--repository <owner/name>]");
  }
  const manifest = await loadReleaseManifest();
  return verifyReleaseBundle({
    manifest,
    bundleRoot: path.resolve(bundleRoot),
    commit: options.commit,
    repository: options.repository,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await runVerifyReleaseBundle(
    parseCliOptions(process.argv.slice(2), {
      valueOptions: ["--bundle", "--commit", "--repository"],
    }),
  );
  console.log(
    `Verified release bundle for ${result.aggregateReceipt.source.tag} at ${result.aggregateReceipt.source.commit}.`,
  );
}
