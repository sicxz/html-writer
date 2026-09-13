#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { validateReleaseCandidate } from "./lib/release-candidate.mjs";
import { parseCliOptions } from "./lib/cli-options.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

export async function runVerifyReleaseCandidate(options) {
  const { tag, commit, repository } = options;
  const tagObject = options["tag-object"];
  const eventPath = options.event;
  const mainRunsPath = options["main-runs"];
  if (!tag || !tagObject || !commit || !eventPath || !mainRunsPath || !repository) {
    throw new Error(
      "Usage: verify-release-candidate --tag <tag> --tag-object <sha> --commit <sha> --event <event.json> --main-runs <runs.json> --repository <owner/name>",
    );
  }
  const [manifest, event, mainRuns] = await Promise.all([
    loadReleaseManifest(),
    readFile(path.resolve(eventPath), "utf8").then(JSON.parse),
    readFile(path.resolve(mainRunsPath), "utf8").then(JSON.parse),
  ]);
  return validateReleaseCandidate({
    manifest,
    tag,
    tagObject,
    commit,
    event,
    mainRuns,
    repository,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await runVerifyReleaseCandidate(
    parseCliOptions(process.argv.slice(2), {
      valueOptions: [
        "--tag",
        "--tag-object",
        "--commit",
        "--event",
        "--main-runs",
        "--repository",
      ],
    }),
  );
  console.log(
    `Release candidate ${result.tag} is bound to successful main CI run ${result.mainCiRunId}.`,
  );
}
