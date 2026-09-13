#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateDraftReleaseState } from "./lib/release-bundle.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

function option(argumentsList, name) {
  const inline = argumentsList.find((entry) => entry.startsWith(`${name}=`));
  if (inline) {
    return inline.slice(name.length + 1);
  }
  const index = argumentsList.indexOf(name);
  return index >= 0 ? argumentsList[index + 1] : undefined;
}

export async function runVerifyDraftRelease(argumentsList) {
  const statePath = option(argumentsList, "--state");
  const commit = option(argumentsList, "--commit");
  if (!statePath || !commit) {
    throw new Error("Usage: verify-draft-release --state <release.json> --commit <sha>");
  }
  const [manifest, release] = await Promise.all([
    loadReleaseManifest(),
    readFile(path.resolve(statePath), "utf8").then(JSON.parse),
  ]);
  return validateDraftReleaseState(release, manifest, commit, {
    allowIncomplete: argumentsList.includes("--allow-incomplete"),
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const release = await runVerifyDraftRelease(process.argv.slice(2));
  console.log(`Verified draft release ${release.tagName} with ${release.assets.length} assets.`);
}
