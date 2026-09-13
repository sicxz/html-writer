#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateReleaseCandidate } from "./lib/release-candidate.mjs";
import { loadReleaseManifest } from "./lib/release-manifest.mjs";

function option(argumentsList, name) {
  const inline = argumentsList.find((entry) => entry.startsWith(`${name}=`));
  if (inline) {
    return inline.slice(name.length + 1);
  }
  const index = argumentsList.indexOf(name);
  return index >= 0 ? argumentsList[index + 1] : undefined;
}

export async function runVerifyReleaseCandidate(argumentsList) {
  const tag = option(argumentsList, "--tag");
  const tagObject = option(argumentsList, "--tag-object");
  const commit = option(argumentsList, "--commit");
  const eventPath = option(argumentsList, "--event");
  const mainRunsPath = option(argumentsList, "--main-runs");
  const repository = option(argumentsList, "--repository");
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
  const result = await runVerifyReleaseCandidate(process.argv.slice(2));
  console.log(
    `Release candidate ${result.tag} is bound to successful main CI run ${result.mainCiRunId}.`,
  );
}
