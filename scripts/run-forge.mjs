#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const command = process.argv[2];
if (command !== "package" && command !== "make") {
  throw new Error("Usage: node scripts/run-forge.mjs <package|make>");
}

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const forgeExecutable = path.join(
  repositoryRoot,
  "node_modules",
  ".bin",
  "electron-forge",
);
const forgeOutDir = await mkdtemp(
  path.join(os.tmpdir(), "html-writer-forge-"),
);

try {
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(forgeExecutable, [command, "--arch=arm64"], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        HTML_WRITER_FORGE_OUT_DIR: forgeOutDir,
      },
      stdio: "inherit",
    });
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
