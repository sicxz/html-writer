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
  const tagObjectType = options["tag-object-type"];
  const mainCommitBefore = options["main-commit-before"];
  const mainCommitAfter = options["main-commit-after"];
  const eventPath = options.event;
  const tagRefPath = options["tag-ref"];
  const mainRunsPath = options["main-runs"];
  if (
    !tag ||
    !tagObject ||
    !tagObjectType ||
    !commit ||
    !mainCommitBefore ||
    !mainCommitAfter ||
    !eventPath ||
    !tagRefPath ||
    !mainRunsPath ||
    !repository
  ) {
    throw new Error(
      "Usage: verify-release-candidate --tag <tag> --tag-object <sha> --tag-object-type <type> --commit <sha> --main-commit-before <sha> --main-commit-after <sha> --event <event.json> --tag-ref <tag-ref.json> --main-runs <runs.json> --repository <owner/name>",
    );
  }
  const [manifest, event, tagRef, mainRuns] = await Promise.all([
    loadReleaseManifest(),
    readFile(path.resolve(eventPath), "utf8").then(JSON.parse),
    readFile(path.resolve(tagRefPath), "utf8").then(JSON.parse),
    readFile(path.resolve(mainRunsPath), "utf8").then(JSON.parse),
  ]);
  return validateReleaseCandidate({
    manifest,
    tag,
    tagObject,
    tagObjectType,
    commit,
    mainCommitBefore,
    mainCommitAfter,
    event,
    tagRef,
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
        "--tag-object-type",
        "--commit",
        "--main-commit-before",
        "--main-commit-after",
        "--event",
        "--tag-ref",
        "--main-runs",
        "--repository",
      ],
    }),
  );
  console.log(
    `Release candidate ${result.tag} is bound to successful main CI run ${result.mainCiRunId}.`,
  );
}
