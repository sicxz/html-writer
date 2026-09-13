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
import { parseCliOptions } from "./lib/cli-options.mjs";

const exactVersionPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function getInstalledElectronForgeVersion(lockDocument) {
  const version =
    lockDocument?.packages?.["node_modules/@electron-forge/cli"]?.version;
  if (typeof version !== "string" || !exactVersionPattern.test(version)) {
    throw new Error(
      "package-lock.json must contain an exact installed @electron-forge/cli version.",
    );
  }
  return version;
}

function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function validateChangelogVersion(changelog, version) {
  const versionHeading = new RegExp(
    `^##[ \\t]+${escapeRegularExpression(version)}(?:[ \\t]+—[ \\t]+\\d{4}-\\d{2}-\\d{2})?[ \\t]*$`,
  );
  const matches = [];
  let fence;
  for (const [index, line] of changelog.split(/\r?\n/).entries()) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) {
        fence = { character: marker[0], length: marker.length };
      } else if (
        marker[0] === fence.character &&
        marker.length >= fence.length &&
        fenceMatch[2].trim().length === 0
      ) {
        fence = undefined;
      }
      continue;
    }
    if (!fence && versionHeading.test(line)) {
      matches.push(index + 1);
    }
  }
  if (matches.length !== 1) {
    throw new Error(
      `CHANGELOG.md must contain exactly one level-two heading for ${version}` +
        " (optionally followed by an em dash and YYYY-MM-DD date)." +
        ` Found ${matches.length}.`,
    );
  }
  return { version, line: matches[0] };
}

export async function runReleasePreflight({
  tag,
  targetId,
  root = repositoryRoot,
} = {}) {
  const [manifest, packageDocument, lockDocument, changelog] = await Promise.all([
    loadReleaseManifest(path.join(root, "release-manifest.json")),
    readFile(path.join(root, "package.json"), "utf8").then(JSON.parse),
    readFile(path.join(root, "package-lock.json"), "utf8").then(JSON.parse),
    readFile(path.join(root, "CHANGELOG.md"), "utf8"),
  ]);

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
  const changelogVersion = validateChangelogVersion(
    changelog,
    manifest.product.version,
  );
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

  const electronForgeVersion = getInstalledElectronForgeVersion(lockDocument);

  return {
    version: manifest.product.version,
    tag: tag ?? null,
    targetId: targetId ?? null,
    node: process.version,
    electron: packageDocument.devDependencies?.electron ?? null,
    electronForge: electronForgeVersion,
    vitest: packageDocument.devDependencies?.vitest ?? null,
    changelogLine: changelogVersion.line,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const argumentsList = process.argv.slice(2);
  const options = parseCliOptions(argumentsList, {
    valueOptions: ["--tag", "--target"],
    booleanOptions: ["--json"],
  });
  const environmentTag =
    process.env.GITHUB_REF_TYPE === "tag"
      ? process.env.GITHUB_REF_NAME
      : undefined;
  const result = await runReleasePreflight({
    tag: options.tag ?? environmentTag,
    targetId: options.target,
  });
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Release preflight passed for HTML Writer ${result.version}` +
        (result.targetId ? ` (${result.targetId})` : "") +
        ".",
    );
  }
}
