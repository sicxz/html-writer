#!/usr/bin/env node

import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  verifyProductionLicenseSet,
  writeProductionLicenseSet,
} from "./lib/production-licenses-set.mjs";
import { assert } from "./lib/production-licenses-shared.mjs";

export {
  createWebpackCompilationProofCollector,
  isWebpackCompilationProofPath,
  serializeWebpackCompilationProof,
  verifyWebpackBundleLicenseCoverage,
  webpackCompilationProofFileName,
} from "./lib/production-licenses-compiler-proof.mjs";
export {
  assertConfiguredMakerProvenance,
  loadMakerProvenanceContractSync,
  validateMakerProvenanceContract,
  verifyMakerPayloadInputs,
  verifyMakerResultProvenance,
} from "./lib/production-licenses-maker-provenance.mjs";
export {
  buildProductionLicenseSet,
  verifyProductionLicenseSet,
  writeProductionLicenseSet,
} from "./lib/production-licenses-set.mjs";
export {
  assertContainedRealDirectory,
  assertReviewedLicenseExpression,
  isExplicitlyRedistributedPackage,
} from "./lib/production-licenses-shared.mjs";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const checkOnly = process.argv.includes("--check");
  assert(
    process.argv.slice(2).every((argument) => argument === "--check"),
    "usage: node scripts/production-licenses.mjs [--check]",
  );
  const manifest = checkOnly
    ? await verifyProductionLicenseSet()
    : await writeProductionLicenseSet();
  console.log(
    `${checkOnly ? "Verified" : "Prepared"} ${manifest.packageCount} production dependencies and ${manifest.uniqueLicenseTextCount} distinct license texts.`,
  );
}
