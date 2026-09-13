#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { validateDraftReleaseState } from "./lib/release-bundle.mjs";
import { parseCliOptions } from "./lib/cli-options.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

export async function runVerifyDraftRelease(options) {
  const statePath = options.state;
  const commit = options.commit;
  if (!statePath || !commit) {
    throw new Error("Usage: verify-draft-release --state <release.json> --commit <sha>");
  }
  const [manifest, release] = await Promise.all([
    loadReleaseManifest(),
    readFile(path.resolve(statePath), "utf8").then(JSON.parse),
  ]);
  return validateDraftReleaseState(release, manifest, commit, {
    allowIncomplete: options["allow-incomplete"] === true,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const release = await runVerifyDraftRelease(
    parseCliOptions(process.argv.slice(2), {
      valueOptions: ["--state", "--commit"],
      booleanOptions: ["--allow-incomplete"],
    }),
  );
  console.log(`Verified draft release ${release.tagName} with ${release.assets.length} assets.`);
}
