#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NOTICE_FILES = Object.freeze(["LICENSE", "LICENSES.chromium.html"]);

async function sha256(filePath) {
  return createHash("sha256")
    .update(await readFile(filePath))
    .digest("hex");
}

export async function prepareRuntimeNotices({
  sourceDirectory,
  destinationDirectory,
}) {
  const stagingDirectory = `${destinationDirectory}.staging-${randomUUID()}`;
  const previousDirectory = `${destinationDirectory}.previous-${randomUUID()}`;
  await rm(stagingDirectory, { force: true, recursive: true });
  await rm(previousDirectory, { force: true, recursive: true });
  await mkdir(stagingDirectory, { recursive: true });

  try {
    const files = [];
    for (const fileName of NOTICE_FILES) {
      const sourcePath = path.join(sourceDirectory, fileName);
      const destinationPath = path.join(stagingDirectory, fileName);
      let sourceDetails;
      try {
        sourceDetails = await stat(sourcePath);
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
        }
        throw error;
      }
      if (!sourceDetails.isFile() || sourceDetails.size === 0) {
        throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
      }
      await copyFile(sourcePath, destinationPath);
      const [sourceDigest, destinationDigest] = await Promise.all([
        sha256(sourcePath),
        sha256(destinationPath),
      ]);
      if (sourceDigest !== destinationDigest) {
        throw new Error(`Electron runtime notice copy failed verification: ${fileName}`);
      }
      files.push({ fileName, sha256: sourceDigest, size: sourceDetails.size });
    }

    let movedPrevious = false;
    try {
      await rename(destinationDirectory, previousDirectory);
      movedPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
    try {
      await rename(stagingDirectory, destinationDirectory);
    } catch (error) {
      if (movedPrevious) {
        await rename(previousDirectory, destinationDirectory);
      }
      throw error;
    }
    if (movedPrevious) {
      await rm(previousDirectory, { force: true, recursive: true });
    }
    return files;
  } finally {
    await rm(stagingDirectory, { force: true, recursive: true });
  }
}

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const prepared = await prepareRuntimeNotices({
    sourceDirectory: path.join(repositoryRoot, "node_modules", "electron", "dist"),
    destinationDirectory: path.join(repositoryRoot, "out", "runtime-notices"),
  });
  console.log(
    `Prepared ${prepared.length} exact Electron runtime notices for packaging.`,
  );
}
