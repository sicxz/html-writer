#!/usr/bin/env node

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  createNativeReleaseReceipt,
  nativeReceiptFileName,
} from "./lib/release-receipt.mjs";
import { loadNativeBuildProofFile } from "./lib/native-build-proof.mjs";
import {
  loadReleaseManifest,
  repositoryRoot,
} from "./lib/release-manifest.mjs";
import { parseCliOptions } from "./lib/cli-options.mjs";
import { getInstalledElectronForgeVersion } from "./release-preflight.mjs";

const NATIVE_RECEIPT_OPTIONS = Object.freeze([
  "--target",
  "--expected-commit",
  "--compiler-proof",
  "--compiler-proof-sha256",
  "--source-integrity-sha256",
  "--artifacts",
  "--smoke",
  "--output",
  "--repository",
  "--workflow-run",
  "--workflow-attempt",
  "--runner-os",
]);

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
    "expected-commit",
    "compiler-proof",
    "compiler-proof-sha256",
    "source-integrity-sha256",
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
  const [packageDocument, lockDocument] = await Promise.all([
    readFile(path.join(repositoryRoot, "package.json"), "utf8").then(JSON.parse),
    readFile(path.join(repositoryRoot, "package-lock.json"), "utf8").then(
      JSON.parse,
    ),
  ]);
  const smokeResult = JSON.parse(
    await readFile(path.resolve(options.smoke), "utf8"),
  );
  const target = manifest.targets.find(
    (candidate) => candidate.id === options.target,
  );
  if (!target) {
    throw new Error(`Unsupported release target ${options.target}.`);
  }
  const buildProof = await loadNativeBuildProofFile({
    buildProofPath: path.resolve(options["compiler-proof"]),
    buildProofSha256: options["compiler-proof-sha256"],
    expectedTarget: target,
    expectedSourceCommit: options["expected-commit"],
    expectedSourceIntegritySha256: options["source-integrity-sha256"],
    confinementRoot: repositoryRoot,
  });
  const receipt = await createNativeReleaseReceipt({
    manifest,
    targetId: options.target,
    buildProof,
    artifactDirectory: path.resolve(options.artifacts),
    smokeResult,
    build: {
      repository: options.repository,
      workflowRunId: options["workflow-run"],
      workflowRunAttempt: Number(options["workflow-attempt"]),
      runnerOs: options["runner-os"],
      nodeVersion: process.version,
      electronVersion: packageDocument.devDependencies.electron,
      electronForgeVersion: getInstalledElectronForgeVersion(lockDocument),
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
  const result = await runCreateReleaseReceipt(
    parseCliOptions(process.argv.slice(2), {
      valueOptions: NATIVE_RECEIPT_OPTIONS,
    }),
  );
  console.log(
    `Created ${path.basename(result.outputPath)} for ${result.receipt.target.id}.`,
  );
}
