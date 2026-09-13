#!/usr/bin/env node

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createNativeReleaseReceipt,
  nativeReceiptFileName,
} from "./lib/release-receipt.mjs";
import {
  loadReleaseManifest,
  repositoryRoot,
} from "./lib/release-manifest.mjs";

function parseOptions(argumentsList) {
  const supported = new Set([
    "--target",
    "--commit",
    "--artifacts",
    "--smoke",
    "--output",
    "--repository",
    "--workflow-run",
    "--workflow-attempt",
    "--runner-os",
  ]);
  const result = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const entry = argumentsList[index];
    const separator = entry.indexOf("=");
    const name = separator >= 0 ? entry.slice(0, separator) : entry;
    if (!supported.has(name)) {
      throw new Error(`Unknown option: ${entry}`);
    }
    const value =
      separator >= 0 ? entry.slice(separator + 1) : argumentsList[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${name}.`);
    }
    result[name.slice(2)] = value;
    if (separator < 0) {
      index += 1;
    }
  }
  return result;
}

async function writeJsonAtomically(filePath, document) {
  const resolvedPath = path.resolve(filePath);
  await mkdir(path.dirname(resolvedPath), { recursive: true });
  const temporaryPath = `${resolvedPath}.tmp-${process.pid}`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await rename(temporaryPath, resolvedPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function runCreateReleaseReceipt(options) {
  for (const required of [
    "target",
    "commit",
    "artifacts",
    "smoke",
    "repository",
    "workflow-run",
    "workflow-attempt",
    "runner-os",
  ]) {
    if (!options[required]) {
      throw new Error(`Missing required --${required} option.`);
    }
  }
  const manifest = await loadReleaseManifest();
  const packageDocument = JSON.parse(
    await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
  );
  const smokeResult = JSON.parse(
    await readFile(path.resolve(options.smoke), "utf8"),
  );
  const receipt = await createNativeReleaseReceipt({
    manifest,
    targetId: options.target,
    commit: options.commit,
    artifactDirectory: path.resolve(options.artifacts),
    smokeResult,
    build: {
      repository: options.repository,
      workflowRunId: options["workflow-run"],
      workflowRunAttempt: Number(options["workflow-attempt"]),
      runnerOs: options["runner-os"],
      nodeVersion: process.version,
      electronVersion: packageDocument.devDependencies.electron,
      electronForgeVersion:
        packageDocument.devDependencies["@electron-forge/cli"],
    },
  });
  const outputPath =
    options.output ??
    path.join(
      path.resolve(options.artifacts),
      nativeReceiptFileName(manifest, options.target),
    );
  await writeJsonAtomically(outputPath, receipt);
  return { outputPath: path.resolve(outputPath), receipt };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await runCreateReleaseReceipt(parseOptions(process.argv.slice(2)));
  console.log(
    `Created ${path.basename(result.outputPath)} for ${result.receipt.target.id}.`,
  );
}
