#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NOTICE_FILES = Object.freeze(["LICENSE", "LICENSES.chromium.html"]);

async function sha256(filePath) {
  const digest = createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = createReadStream(filePath);
    input.once("error", reject);
    input.on("data", (chunk) => digest.update(chunk));
    input.once("end", resolve);
  });
  return digest.digest("hex");
}

async function prepareNotice(sourceDirectory, stagingDirectory, fileName) {
  const sourcePath = path.join(sourceDirectory, fileName);
  const destinationPath = path.join(stagingDirectory, fileName);
  try {
    await copyFile(sourcePath, destinationPath);
  } catch (error) {
    try {
      if (!(await stat(sourcePath)).isFile()) {
        throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
      }
    } catch (inspectionError) {
      if (
        inspectionError instanceof Error &&
        inspectionError.message.startsWith("Electron runtime notice is missing or empty:")
      ) {
        throw inspectionError;
      }
      if ((inspectionError).code === "ENOENT") {
        throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
      }
    }
    throw error;
  }
  const destinationDetails = await stat(destinationPath);
  if (!destinationDetails.isFile() || destinationDetails.size === 0) {
    throw new Error(`Electron runtime notice is missing or empty: ${sourcePath}`);
  }
  const [sourceDigest, destinationDigest] = await Promise.all([
    sha256(sourcePath),
    sha256(destinationPath),
  ]);
  if (sourceDigest !== destinationDigest) {
    throw new Error(`Electron runtime notice copy failed verification: ${fileName}`);
  }
  return { fileName, sha256: sourceDigest, size: destinationDetails.size };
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
    const results = await Promise.allSettled(
      NOTICE_FILES.map((fileName) =>
        prepareNotice(sourceDirectory, stagingDirectory, fileName),
      ),
    );
    const failure = results.find(
      (result) => result.status === "rejected",
    );
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
    const files = results.map((result) => {
      if (result.status !== "fulfilled") {
        throw new Error("Runtime notice preparation did not settle.");
      }
      return result.value;
    });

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
