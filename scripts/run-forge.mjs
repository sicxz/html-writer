#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadReleaseManifest } from "./lib/release-manifest.mjs";

const command = process.argv[2];
if (command !== "package" && command !== "make") {
  throw new Error(
    "Usage: node scripts/run-forge.mjs <package|make> [--target=<platform>-<arch>] [Forge options]",
  );
}

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const forgeEntryPoint = path.join(
  repositoryRoot,
  "node_modules",
  "@electron-forge",
  "cli",
  "dist",
  "electron-forge.js",
);
if (!existsSync(forgeEntryPoint)) {
  throw new Error("Electron Forge is not installed. Run npm ci first.");
}

const forwardedArguments = process.argv.slice(3);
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
  (argument) => argument !== targetOption,
);
if (
  forgeArguments.some(
    (argument) =>
      argument.startsWith("--arch") || argument.startsWith("--platform"),
  )
) {
  throw new Error("Use --target instead of passing --arch or --platform directly.");
}
const forgeOutDir = await mkdtemp(
  path.join(os.tmpdir(), "html-writer-forge-"),
);

try {
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        forgeEntryPoint,
        command,
        `--platform=${target.platform}`,
        `--arch=${target.arch}`,
        ...forgeArguments,
      ],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          HTML_WRITER_FORGE_OUT_DIR: forgeOutDir,
          HTML_WRITER_RELEASE_TARGET: targetId,
        },
        stdio: "inherit",
      },
    );
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`Electron Forge exited after signal ${signal}.`));
        return;
      }
      resolve(code ?? 1);
    });
  });
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
} finally {
  await rm(forgeOutDir, { recursive: true, force: true });
}
