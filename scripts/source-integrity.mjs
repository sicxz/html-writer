#!/usr/bin/env node

import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseCliOptions } from "./lib/cli-options.mjs";
import { repositoryRoot } from "./lib/release-manifest.mjs";
import {
  captureSourceIntegrityManifest,
  loadAndVerifySourceIntegrityManifest,
  serializeSourceIntegrityManifest,
} from "./lib/source-integrity.mjs";

const VALUE_OPTIONS = [
  "--root",
  "--commit",
  "--output",
  "--manifest",
  "--sha256",
  "--github-output",
];

async function writeAtomically(filePath, bytes) {
  const destination = path.resolve(filePath);
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp-${process.pid}`;
  try {
    await writeFile(temporary, bytes, { flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function runSourceIntegrity(argv) {
  const [command, ...arguments_] = argv;
  if (command !== "capture" && command !== "verify") {
    throw new Error("Usage: source-integrity.mjs <capture|verify> [options]");
  }
  const options = parseCliOptions(arguments_, { valueOptions: VALUE_OPTIONS });
  const root = path.resolve(options.root ?? repositoryRoot);
  if (command === "capture") {
    if (!options.commit || !options.output) {
      throw new Error("Source capture requires --commit and --output.");
    }
    const manifest = await captureSourceIntegrityManifest({
      repositoryRoot: root,
      commit: options.commit,
    });
    const bytes = serializeSourceIntegrityManifest(manifest);
    const { createHash } = await import("node:crypto");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await writeAtomically(options.output, bytes);
    if (options["github-output"]) {
      await appendFile(
        options["github-output"],
        [
          `source-integrity-sha256=${sha256}`,
          `source-commit=${manifest.commit}`,
          `source-tree=${manifest.tree}`,
          "",
        ].join("\n"),
        "utf8",
      );
    }
    return { manifest, sha256 };
  }
  if (!options.manifest || !options.sha256 || !options.commit) {
    throw new Error("Source verification requires --manifest, --sha256, and --commit.");
  }
  const result = await loadAndVerifySourceIntegrityManifest({
    manifestPath: path.resolve(options.manifest),
    repositoryRoot: root,
    expectedManifestSha256: options.sha256,
    expectedCommit: options.commit,
  });
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await runSourceIntegrity(process.argv.slice(2));
  if (process.argv[2] === "capture") {
    console.log(
      `Captured ${result.manifest.files.length} tracked files at ${result.manifest.commit}.`,
    );
  } else {
    console.log(`Verified tracked source at ${result.source.commit}.`);
  }
}
