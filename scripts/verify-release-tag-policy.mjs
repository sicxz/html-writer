#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateReleaseTagPolicy } from "./lib/release-candidate.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

const argumentsList = process.argv.slice(2);
const inlineTag = argumentsList.find((entry) => entry.startsWith("--tag="));
const tagIndex = argumentsList.indexOf("--tag");
const tag = inlineTag?.slice("--tag=".length) ??
  (tagIndex >= 0 ? argumentsList[tagIndex + 1] : undefined);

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
  const expectedTag = await runVerifyReleaseTagPolicy(tag);
  console.log(`Release tag policy accepted ${expectedTag}.`);
}
