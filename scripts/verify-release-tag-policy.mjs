#!/usr/bin/env node

import path from "node:path";
import { pathToFileURL } from "node:url";

import { validateReleaseTagPolicy } from "./lib/release-candidate.mjs";
import { parseCliOptions } from "./lib/cli-options.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

export async function runVerifyReleaseTagPolicy(candidateTag) {
  if (!candidateTag) {
    throw new Error("Usage: verify-release-tag-policy --tag <tag>");
  }
  const manifest = await loadReleaseManifest();
  return validateReleaseTagPolicy(manifest, candidateTag);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const { tag } = parseCliOptions(process.argv.slice(2), {
    valueOptions: ["--tag"],
  });
  const expectedTag = await runVerifyReleaseTagPolicy(tag);
  console.log(`Release tag policy accepted ${expectedTag}.`);
}
