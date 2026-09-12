#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  getReleaseTarget,
  loadReleaseManifest,
  repositoryRoot,
  verifyRequiredResources,
} from "./lib/release-manifest.mjs";
import { verifyBrandAssets } from "./verify-brand-assets.mjs";

function optionValue(argumentsList, name) {
  const prefix = `${name}=`;
  const inline = argumentsList.find((argument) => argument.startsWith(prefix));
  if (inline) {
    return inline.slice(prefix.length);
  }
  const position = argumentsList.indexOf(name);
  return position >= 0 ? argumentsList[position + 1] : undefined;
}

export async function runReleasePreflight({
  tag,
  targetId,
  root = repositoryRoot,
} = {}) {
  const manifest = await loadReleaseManifest(path.join(root, "release-manifest.json"));
  const packageDocument = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  const lockDocument = JSON.parse(
    await readFile(path.join(root, "package-lock.json"), "utf8"),
  );

  if (packageDocument.version !== manifest.product.version) {
    throw new Error(
      `package.json version ${packageDocument.version} does not match release manifest ${manifest.product.version}.`,
    );
  }
  if (lockDocument.version !== manifest.product.version) {
    throw new Error(
      `package-lock.json version ${lockDocument.version} does not match release manifest ${manifest.product.version}.`,
    );
  }
  if (lockDocument.packages?.[""]?.version !== manifest.product.version) {
    throw new Error("The root lockfile package version does not match the release manifest.");
  }
  if (packageDocument.productName !== manifest.product.name) {
    throw new Error("package.json productName does not match the release manifest.");
  }
  if (tag && tag !== `v${manifest.product.version}`) {
    throw new Error(
      `Release tag ${tag} must equal v${manifest.product.version}.`,
    );
  }
  if (targetId) {
    getReleaseTarget(manifest, targetId);
  }

  await verifyRequiredResources(manifest, root);
  await verifyBrandAssets({ manifest, root });

  return {
    version: manifest.product.version,
    tag: tag ?? null,
    targetId: targetId ?? null,
    node: process.version,
    electron: packageDocument.devDependencies?.electron ?? null,
    electronForge: packageDocument.devDependencies?.["@electron-forge/cli"] ?? null,
    vitest: packageDocument.devDependencies?.vitest ?? null,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const argumentsList = process.argv.slice(2);
  const result = await runReleasePreflight({
    tag: optionValue(argumentsList, "--tag") ?? process.env.GITHUB_REF_NAME,
    targetId: optionValue(argumentsList, "--target"),
  });
  if (argumentsList.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Release preflight passed for HTML Writer ${result.version}` +
        (result.targetId ? ` (${result.targetId})` : "") +
        ".",
    );
  }
}
