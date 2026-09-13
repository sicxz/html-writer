#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { assembleReleaseBundle } from "./lib/release-bundle.mjs";
import {
  loadReleaseManifest,
  repositoryRoot,
} from "./lib/release-manifest.mjs";

function parseOptions(argumentsList) {
  const supported = new Set([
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
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const raw = argumentsList[index];
    const separator = raw.indexOf("=");
    const name = separator >= 0 ? raw.slice(0, separator) : raw;
    if (!supported.has(name)) {
      throw new Error(`Unknown option: ${raw}`);
    }
    const value = separator >= 0 ? raw.slice(separator + 1) : argumentsList[++index];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${name}.`);
    }
    options[name.slice(2)] = value;
  }
  return options;
}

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
  const result = await runAssembleRelease(parseOptions(process.argv.slice(2)));
  console.log(
    `Assembled and verified ${result.fileNames.length} release files in ${result.outputRoot}.`,
  );
}
