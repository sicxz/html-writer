import { describe, expect, it } from "vitest";

// Release helpers are plain Node ESM and intentionally have no declaration bundle.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageModule from "../scripts/lib/smoke-package.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as archiveModule from "../scripts/lib/smoke-package-archive.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as launchModule from "../scripts/lib/smoke-package-launch.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as nativeModule from "../scripts/lib/smoke-package-native.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as resourcesModule from "../scripts/lib/smoke-package-resources.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as fileIdentityModule from "../scripts/lib/file-identity.mjs";

const publicExportsByModule = [
  [
    archiveModule,
    [
      "assertCanonicalArchiveApplicationPayload",
      "assertMacDmgRootInventory",
      "assertMacZipRootInventory",
      "assertWindowsPortableInventory",
      "createMacDmgMountLifecycle",
      "prepareReleaseArtifact",
      "resolveReleaseArtifacts",
      "selectCanonicalMacApplication",
      "snapshotReleaseArtifact",
    ],
  ],
  [fileIdentityModule, ["sha256File"]],
  [
    launchModule,
    [
      "COMPILER_PROOF_CAPTURE_ENV",
      "COMPILER_PROOF_MESSAGE_TYPE",
      "assertPackagedPreviewVisibility",
      "createCompilerProofMessageReceiver",
      "createNativeCommandRunner",
      "createPackagedAppLaunchEnvironment",
      "createPackagedAppLaunchInvocation",
      "createWindowsPowerShellInvocation",
      "getPackagedSmokeWindowSizes",
      "parseSmokeArguments",
      "resolveWindowsSystemExecution",
      "runCleanupSteps",
      "runWithCleanupPreservingFailure",
      "terminateWindowsProcessTree",
    ],
  ],
  [
    nativeModule,
    [
      "assertNativeTarget",
      "inspectPreparedApplication",
      "lipoOutputMatchesTargetArchitecture",
      "readPortableExecutableArchitecture",
      "readPortableExecutableArchitectureFromFile",
    ],
  ],
  [
    resourcesModule,
    [
      "assertAsarContents",
      "assertPackagedPackageMetadata",
      "assertPackagedProductionLicenses",
      "assertPackagedWebpackArchiveAssets",
      "assertPackagedWebpackAssetBytes",
    ],
  ],
] as const;

describe("packaged-smoke module facade", () => {
  it("preserves the exact public export surface while delegating by concern", () => {
    const facade = smokePackageModule as Record<string, unknown>;
    const expectedNames = publicExportsByModule
      .flatMap(([, names]) => names)
      .sort();

    expect(Object.keys(facade).sort()).toEqual(expectedNames);
    for (const [implementation, names] of publicExportsByModule) {
      const implementationExports = implementation as Record<string, unknown>;
      for (const name of names) {
        expect(facade[name]).toBe(implementationExports[name]);
      }
    }
  });
});
