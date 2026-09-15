import { describe, expect, it } from "vitest";

// Repository scripts intentionally have no declaration bundle.
// @ts-expect-error Node ESM module exercised directly by release tooling.
import * as compilerProof from "../scripts/lib/production-licenses-compiler-proof.mjs";
// @ts-expect-error Node ESM module exercised directly by release tooling.
import * as makerProvenance from "../scripts/lib/production-licenses-maker-provenance.mjs";
// @ts-expect-error Node ESM module exercised directly by release tooling.
import * as licenseSet from "../scripts/lib/production-licenses-set.mjs";
// @ts-expect-error Node ESM module exercised directly by release tooling.
import * as shared from "../scripts/lib/production-licenses-shared.mjs";
// @ts-expect-error Stable facade consumed by Forge and release scripts.
import * as facade from "../scripts/production-licenses.mjs";

const facadeBindings = {
  assertConfiguredMakerProvenance: makerProvenance.assertConfiguredMakerProvenance,
  assertContainedRealDirectory: shared.assertContainedRealDirectory,
  assertReviewedLicenseExpression: shared.assertReviewedLicenseExpression,
  buildProductionLicenseSet: licenseSet.buildProductionLicenseSet,
  createWebpackCompilationProofCollector:
    compilerProof.createWebpackCompilationProofCollector,
  isExplicitlyRedistributedPackage: shared.isExplicitlyRedistributedPackage,
  isWebpackCompilationProofPath: compilerProof.isWebpackCompilationProofPath,
  loadMakerProvenanceContractSync:
    makerProvenance.loadMakerProvenanceContractSync,
  serializeWebpackCompilationProof:
    compilerProof.serializeWebpackCompilationProof,
  validateMakerProvenanceContract:
    makerProvenance.validateMakerProvenanceContract,
  verifyMakerPayloadInputs: makerProvenance.verifyMakerPayloadInputs,
  verifyMakerResultProvenance: makerProvenance.verifyMakerResultProvenance,
  verifyProductionLicenseSet: licenseSet.verifyProductionLicenseSet,
  verifyWebpackBundleLicenseCoverage:
    compilerProof.verifyWebpackBundleLicenseCoverage,
  webpackCompilationProofFileName:
    compilerProof.webpackCompilationProofFileName,
  writeProductionLicenseSet: licenseSet.writeProductionLicenseSet,
};

describe("production license module boundaries", () => {
  it("keeps the original facade surface bound to the focused modules", () => {
    expect(Object.keys(facade).sort()).toEqual(Object.keys(facadeBindings).sort());
    for (const [name, implementation] of Object.entries(facadeBindings)) {
      expect(facade[name as keyof typeof facade]).toBe(implementation);
    }
  });
});
