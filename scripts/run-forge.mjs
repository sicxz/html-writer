#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadReleaseManifest } from "./lib/release-manifest.mjs";
import {
  createNativeBuildProof,
  createNativeTreeManifestRecord,
  serializeNativeApplicationTree,
  serializeNativeBuildProof,
} from "./lib/native-build-proof.mjs";
import {
  COMPILER_PROOF_CAPTURE_ENV,
  COMPILER_PROOF_MESSAGE_TYPE,
  createCompilerProofMessageReceiver,
} from "./lib/smoke-package.mjs";
import {
  captureSourceIntegrityManifest,
  loadAndVerifySourceIntegrityManifest,
  serializeSourceIntegrityManifest,
  verifySourceIntegrityManifest,
} from "./lib/source-integrity.mjs";

const command = process.argv[2];
if (command !== "package" && command !== "make") {
  throw new Error(
    "Usage: node scripts/run-forge.mjs <package|make> [--target=<platform>-<arch>] [--compiler-proof-result=<path>] [--smoke-result=<path>] [--source-integrity-manifest=<path> --source-integrity-sha256=<digest> --source-commit=<commit>]",
  );
}

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const forwardedArguments = process.argv.slice(3);
const smokeResultOption = forwardedArguments.find((argument) =>
  argument.startsWith("--smoke-result="),
);
const compilerProofResultOption = forwardedArguments.find((argument) =>
  argument.startsWith("--compiler-proof-result="),
);
const sourceIntegrityManifestOption = forwardedArguments.find((argument) =>
  argument.startsWith("--source-integrity-manifest="),
);
const sourceIntegritySha256Option = forwardedArguments.find((argument) =>
  argument.startsWith("--source-integrity-sha256="),
);
const sourceCommitOption = forwardedArguments.find((argument) =>
  argument.startsWith("--source-commit="),
);
if (compilerProofResultOption && command !== "make") {
  throw new Error(
    "--compiler-proof-result is supported only for Forge make runs.",
  );
}
const compilerProofResultPath = compilerProofResultOption
  ? path.resolve(
      repositoryRoot,
      compilerProofResultOption.slice("--compiler-proof-result=".length),
    )
  : undefined;
const sourceIntegrityManifestPath = sourceIntegrityManifestOption
  ? path.resolve(
      repositoryRoot,
      sourceIntegrityManifestOption.slice("--source-integrity-manifest=".length),
    )
  : undefined;
const configuredSourceIntegritySha256 = sourceIntegritySha256Option?.slice(
  "--source-integrity-sha256=".length,
);
const configuredSourceCommit = sourceCommitOption?.slice("--source-commit=".length);
if (smokeResultOption && command !== "make") {
  throw new Error("--smoke-result is supported only for Forge make runs.");
}
const smokeResultPath = smokeResultOption
  ? path.resolve(
      repositoryRoot,
      smokeResultOption.slice("--smoke-result=".length),
    )
  : undefined;
const targetOption = forwardedArguments.find((argument) =>
  argument.startsWith("--target="),
);
const targetId =
  targetOption?.slice("--target=".length) ??
  `${process.platform}-${process.arch}`;
const manifest = await loadReleaseManifest(
  path.join(repositoryRoot, "release-manifest.json"),
);
const target = manifest.targets.find((candidate) => candidate.id === targetId);
if (!target) {
  throw new Error(`Unsupported release target ${targetId}.`);
}
if (target.platform !== process.platform || target.arch !== process.arch) {
  throw new Error(
    `Target ${targetId} requires a native ${target.platform}/${target.arch} host; current host is ${process.platform}/${process.arch}.`,
  );
}
const forgeArguments = forwardedArguments.filter(
  (argument) =>
    argument !== targetOption &&
    argument !== smokeResultOption &&
    argument !== compilerProofResultOption &&
    argument !== sourceIntegrityManifestOption &&
    argument !== sourceIntegritySha256Option &&
    argument !== sourceCommitOption,
);
if (forgeArguments.length > 0) {
  throw new Error(
    `Unsupported Forge option ${forgeArguments[0]}. Use --target to select a native release target.`,
  );
}
const forgeOutDir = await mkdtemp(
  path.join(os.tmpdir(), "html-writer-forge-"),
);
const compilerProofRequested = Boolean(
  smokeResultPath || compilerProofResultPath,
);
const suppliedSourceIntegrityOptionCount = [
  sourceIntegrityManifestPath,
  configuredSourceIntegritySha256,
  configuredSourceCommit,
].filter(Boolean).length;
if (
  suppliedSourceIntegrityOptionCount !== 0 &&
  suppliedSourceIntegrityOptionCount !== 3
) {
  throw new Error(
    "--source-integrity-manifest, --source-integrity-sha256, and --source-commit must be supplied together.",
  );
}
let sourceIntegrity;
let effectiveSourceIntegritySha256 = configuredSourceIntegritySha256;
if (sourceIntegrityManifestPath) {
  sourceIntegrity = await loadAndVerifySourceIntegrityManifest({
    manifestPath: sourceIntegrityManifestPath,
    repositoryRoot,
    expectedManifestSha256: configuredSourceIntegritySha256,
    expectedCommit: configuredSourceCommit,
  });
} else if (compilerProofRequested) {
  const sourceManifest = await captureSourceIntegrityManifest({
    repositoryRoot,
    commit: "HEAD",
  });
  effectiveSourceIntegritySha256 = createHash("sha256")
    .update(serializeSourceIntegrityManifest(sourceManifest))
    .digest("hex");
  sourceIntegrity = {
    manifest: sourceManifest,
    source: await verifySourceIntegrityManifest({
      manifest: sourceManifest,
      repositoryRoot,
      expectedManifestSha256: effectiveSourceIntegritySha256,
      expectedCommit: sourceManifest.commit,
    }),
  };
}
const proofReceiver = compilerProofRequested
  ? createCompilerProofMessageReceiver(target)
  : undefined;
const proofListener = proofReceiver
  ? (message) => proofReceiver.accept(message)
  : undefined;
const forgeEnvironmentNames = [
  "GITHUB_OUTPUT",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_STEP_SUMMARY",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_RUNTIME_URL",
  "ACTIONS_RESULTS_URL",
  "ACTIONS_CACHE_URL",
];
const savedForgeEnvironment = new Map(
  [
    ...forgeEnvironmentNames,
    "HTML_WRITER_FORGE_OUT_DIR",
    "HTML_WRITER_RELEASE_TARGET",
    COMPILER_PROOF_CAPTURE_ENV,
  ].map((name) => [name, process.env[name]]),
);
const githubOutputPath = process.env.GITHUB_OUTPUT;
let ephemeralProofDirectory;

function restoreForgeEnvironment() {
  for (const [name, value] of savedForgeEnvironment) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

try {
  for (const name of forgeEnvironmentNames) {
    delete process.env[name];
  }
  process.env.HTML_WRITER_FORGE_OUT_DIR = forgeOutDir;
  process.env.HTML_WRITER_RELEASE_TARGET = targetId;
  if (proofListener) {
    process.env[COMPILER_PROOF_CAPTURE_ENV] = "1";
    process.on(COMPILER_PROOF_MESSAGE_TYPE, proofListener);
  } else {
    delete process.env[COMPILER_PROOF_CAPTURE_ENV];
  }

  const { api: forgeApi } = await import("@electron-forge/core");
  await forgeApi[command]({
    dir: repositoryRoot,
    interactive: false,
    platform: target.platform,
    arch: target.arch,
    outDir: forgeOutDir,
  });
  restoreForgeEnvironment();

  if (sourceIntegrity) {
    await verifySourceIntegrityManifest({
      manifest: sourceIntegrity.manifest,
      repositoryRoot,
      expectedManifestSha256: effectiveSourceIntegritySha256,
      expectedCommit: sourceIntegrity.source.commit,
    });
  }

  if (proofReceiver) {
    const capturedProof = proofReceiver.take();
    const proofDirectory = compilerProofResultPath
      ? path.dirname(compilerProofResultPath)
      : await (async () => {
          const proofRoot = path.join(repositoryRoot, "out");
          await mkdir(proofRoot, { recursive: true });
          ephemeralProofDirectory = await mkdtemp(
            path.join(proofRoot, ".native-build-proof-"),
          );
          return ephemeralProofDirectory;
        })();
    await mkdir(proofDirectory, { recursive: true });
    const nativeTreeBytes = serializeNativeApplicationTree(
      capturedProof.nativeApplicationTree,
    );
    const nativeTreeRecord = createNativeTreeManifestRecord(
      targetId,
      nativeTreeBytes,
    );
    const sourceIntegrityBytes = serializeSourceIntegrityManifest(
      sourceIntegrity.manifest,
    );
    const sourceIntegrityFileName = `${targetId}.source-integrity.json`;
    const sourceProof = {
      ...sourceIntegrity.source,
      integrityManifestFileName: sourceIntegrityFileName,
      integrityManifestSizeBytes: sourceIntegrityBytes.length,
    };
    const compilerProof = createNativeBuildProof({
      target,
      source: sourceProof,
      compiler: capturedProof.compiler,
      treeRecord: nativeTreeRecord,
    });
    const proofBytes = serializeNativeBuildProof(compilerProof);
    const proofSha256 = createHash("sha256")
      .update(proofBytes)
      .digest("hex");
    const effectiveCompilerProofPath =
      compilerProofResultPath ?? path.join(proofDirectory, `${targetId}.json`);
    const nativeTreePath = path.join(
      proofDirectory,
      nativeTreeRecord.fileName,
    );
    const sourceIntegrityProofPath = path.join(
      proofDirectory,
      sourceIntegrityFileName,
    );
    await writeFile(sourceIntegrityProofPath, sourceIntegrityBytes, {
      flag: "wx",
    });
    await writeFile(nativeTreePath, nativeTreeBytes, { flag: "wx" });
    await writeFile(effectiveCompilerProofPath, proofBytes, { flag: "wx" });
    if (compilerProofResultPath && githubOutputPath) {
      await appendFile(
        githubOutputPath,
        [
          `compiler-proof-sha256=${proofSha256}`,
          `native-tree-sha256=${nativeTreeRecord.sha256}`,
          `native-tree-file=${nativeTreeRecord.fileName}`,
          `source-integrity-sha256=${sourceProof.integrityManifestSha256}`,
          `source-integrity-file=${sourceProof.integrityManifestFileName}`,
          "",
        ].join("\n"),
        "utf8",
      );
    }
    if (smokeResultPath) {
      const smokeExitCode = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            path.join(repositoryRoot, "scripts", "smoke-packaged.mjs"),
            "--target-id",
            targetId,
            "--artifact-dir",
            path.join("out", "release", targetId),
            "--result",
            smokeResultPath,
            "--compiler-proof-file",
            effectiveCompilerProofPath,
            "--compiler-proof-sha256",
            proofSha256,
            "--native-tree-file",
            nativeTreePath,
            "--native-tree-sha256",
            nativeTreeRecord.sha256,
            "--webpack-bundle-dir",
            path.join(".webpack", target.arch),
          ],
          {
            cwd: repositoryRoot,
            env: process.env,
            stdio: "inherit",
          },
        );
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (signal) {
            reject(new Error(`Packaged smoke exited after signal ${signal}.`));
            return;
          }
          resolve(code ?? 1);
        });
      });
      if (smokeExitCode !== 0) {
        process.exitCode = smokeExitCode;
      }
    }
  }
} finally {
  if (proofListener) {
    process.off(COMPILER_PROOF_MESSAGE_TYPE, proofListener);
  }
  restoreForgeEnvironment();
  if (ephemeralProofDirectory) {
    await rm(ephemeralProofDirectory, { recursive: true, force: true });
  }
  await rm(forgeOutDir, { recursive: true, force: true });
}
