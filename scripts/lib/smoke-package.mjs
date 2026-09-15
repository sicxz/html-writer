// Stable public facade for packaged-smoke and Forge consumers. Keep this list
// explicit so internal collaboration helpers do not become release API.
export {
  assertCanonicalArchiveApplicationPayload,
  assertMacDmgRootInventory,
  assertMacZipRootInventory,
  assertWindowsPortableInventory,
  createMacDmgMountLifecycle,
  prepareReleaseArtifact,
  resolveReleaseArtifacts,
  selectCanonicalMacApplication,
  snapshotReleaseArtifact,
} from "./smoke-package-archive.mjs";

export { sha256File } from "./file-identity.mjs";

export {
  COMPILER_PROOF_CAPTURE_ENV,
  COMPILER_PROOF_MESSAGE_TYPE,
  assertPackagedPreviewVisibility,
  createCompilerProofMessageReceiver,
  createNativeCommandRunner,
  createPackagedAppLaunchEnvironment,
  createPackagedAppLaunchInvocation,
  createWindowsPowerShellInvocation,
  getPackagedSmokeWindowSizes,
  parseSmokeArguments,
  resolveWindowsSystemExecution,
  runCleanupSteps,
  runWithCleanupPreservingFailure,
  terminateWindowsProcessTree,
} from "./smoke-package-launch.mjs";

export {
  assertNativeTarget,
  inspectPreparedApplication,
  lipoOutputMatchesTargetArchitecture,
  readPortableExecutableArchitecture,
  readPortableExecutableArchitectureFromFile,
} from "./smoke-package-native.mjs";

export {
  assertAsarContents,
  assertPackagedPackageMetadata,
  assertPackagedProductionLicenses,
  assertPackagedWebpackArchiveAssets,
  assertPackagedWebpackAssetBytes,
} from "./smoke-package-resources.mjs";
