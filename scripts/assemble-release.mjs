#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { assembleReleaseBundle } from "./lib/release-bundle.mjs";
import { parseCliOptions } from "./lib/cli-options.mjs";
import {
  loadReleaseManifest,
  repositoryRoot,
} from "./lib/release-manifest.mjs";

const RELEASE_ASSEMBLY_OPTIONS = Object.freeze([
  "--input",
  "--output",
  "--repository",
  "--tag",
  "--commit",
  "--workflow-run",
  "--workflow-attempt",
  "--actor",
  "--event",
]);

export async function runAssembleRelease(options) {
  for (const required of [
    "input",
    "output",
    "repository",
    "tag",
    "commit",
    "workflow-run",
    "workflow-attempt",
    "actor",
  ]) {
    if (!options[required]) {
      throw new Error(`Missing required --${required} option.`);
    }
  }
  const [manifest, packageLock] = await Promise.all([
    loadReleaseManifest(),
    readFile(path.join(repositoryRoot, "package-lock.json"), "utf8").then(JSON.parse),
  ]);
  return assembleReleaseBundle({
    manifest,
    packageLock,
    inputRoot: path.resolve(options.input),
    outputRoot: path.resolve(options.output),
    repository: options.repository,
    tag: options.tag,
    commit: options.commit,
    workflowRunId: options["workflow-run"],
    workflowRunAttempt: Number(options["workflow-attempt"]),
    actor: options.actor,
    event: options.event ?? "push",
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await runAssembleRelease(
    parseCliOptions(process.argv.slice(2), {
      valueOptions: RELEASE_ASSEMBLY_OPTIONS,
    }),
  );
  console.log(
    `Assembled and verified ${result.fileNames.length} release files in ${result.outputRoot}.`,
  );
}
