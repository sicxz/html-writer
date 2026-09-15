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
  const expectedTitle = options.title;
  const notesPath = options["notes-file"];
  if (!statePath || !commit) {
    throw new Error(
      "Usage: verify-draft-release --state <release.json> --commit <sha> [--title <title> --notes-file <path>]",
    );
  }
  if (Boolean(expectedTitle) !== Boolean(notesPath)) {
    throw new Error("--title and --notes-file must be provided together.");
  }
  const [manifest, release, expectedBody] = await Promise.all([
    loadReleaseManifest(),
    readFile(path.resolve(statePath), "utf8").then(JSON.parse),
    notesPath ? readFile(path.resolve(notesPath), "utf8") : undefined,
  ]);
  return validateDraftReleaseState(release, manifest, commit, {
    allowIncomplete: options["allow-incomplete"] === true,
    ...(expectedTitle && expectedBody !== undefined
      ? { expectedTitle, expectedBody }
      : {}),
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const release = await runVerifyDraftRelease(
    parseCliOptions(process.argv.slice(2), {
      valueOptions: ["--state", "--commit", "--title", "--notes-file"],
      booleanOptions: ["--allow-incomplete"],
    }),
  );
  console.log(`Verified draft release ${release.tagName} with ${release.assets.length} assets.`);
}
