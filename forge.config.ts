import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerZIP } from '@electron-forge/maker-zip';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import type { ForgeConfig } from '@electron-forge/shared-types';

import mainConfig from './webpack.main.config';
import rendererConfig from './webpack.renderer.config';
// Forge and the release scripts execute this same Node ESM validation module.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import { finalizeReleaseArtifacts } from './scripts/lib/artifact-finalizer.mjs';
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as nativeBuildProofModule from './scripts/lib/native-build-proof.mjs';
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageModule from './scripts/lib/smoke-package.mjs';
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import { loadReleaseManifestSync } from './scripts/lib/release-manifest.mjs';
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as productionLicensesModule from './scripts/production-licenses.mjs';

const {
  assertConfiguredMakerProvenance,
  createWebpackCompilationProofCollector,
  loadMakerProvenanceContractSync,
  verifyMakerResultProvenance,
  verifyWebpackBundleLicenseCoverage,
} = productionLicensesModule;
const {
  COMPILER_PROOF_CAPTURE_ENV,
  COMPILER_PROOF_MESSAGE_TYPE,
} = smokePackageModule;
const {
  assertNativeApplicationTree,
  captureNativeApplicationTree,
} = nativeBuildProofModule;

const webpackCompilationProof = createWebpackCompilationProofCollector();
const packagedApplicationProofs = new Map<
  string,
  { applicationRoot: string; nativeApplicationTree: unknown }
>();
const auditedMainConfig = {
  ...mainConfig,
  plugins: [...(mainConfig.plugins ?? []), webpackCompilationProof.plugin],
};
const auditedRendererConfig = {
  ...rendererConfig,
  plugins: [
    ...(rendererConfig.plugins ?? []),
    webpackCompilationProof.plugin,
  ],
};

const execFileAsync = promisify(execFile);
const POST_PACKAGE_COMMAND_TIMEOUT_MS = 120_000;
const projectOutDir = path.resolve('out');
const releaseManifest = loadReleaseManifestSync();
const makerProvenance = loadMakerProvenanceContractSync();
const packagedRequiredResources = releaseManifest.requiredResources.map(
  (resource: { path: string }) => path.resolve(resource.path),
);
for (const legalResource of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'third_party']) {
  if (!packagedRequiredResources.includes(path.resolve(legalResource))) {
    throw new Error(
      `The release manifest must package the legal resource ${legalResource}.`,
    );
  }
}
// Build the maker source outside a synced project directory so File Provider
// metadata cannot invalidate a signed app while the DMG and ZIP are assembled.
const configuredForgeOutDir = process.env.HTML_WRITER_FORGE_OUT_DIR;
const forgeOutDir = configuredForgeOutDir
  ? path.resolve(configuredForgeOutDir)
  : path.join(os.tmpdir(), `html-writer-forge-${process.pid}`);

async function publishPackagedOutput(
  outputPaths: string[],
  targetId: string,
) {
  const destination = path.join(projectOutDir, 'package', targetId);
  const staging = `${destination}.staging-${process.pid}`;
  const previous = `${destination}.previous-${process.pid}`;
  await rm(staging, { force: true, recursive: true });
  await rm(previous, { force: true, recursive: true });
  await mkdir(staging, { recursive: true });
  for (const outputPath of outputPaths) {
    await cp(outputPath, path.join(staging, path.basename(outputPath)), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  let movedPrevious = false;
  try {
    await rename(destination, previous);
    movedPrevious = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  try {
    await rename(staging, destination);
  } catch (error) {
    if (movedPrevious) {
      await rename(previous, destination);
    }
    throw error;
  }
  if (movedPrevious) {
    await rm(previous, { force: true, recursive: true });
  }
}

function packagedApplicationRoot(
  outputPaths: string[],
  platform: string,
): string {
  if (outputPaths.length !== 1) {
    throw new Error(
      `Expected exactly one packaged application root; found ${outputPaths.length}.`,
    );
  }
  const outputPath = outputPaths[0]!;
  if (platform === 'darwin') {
    return outputPath.endsWith('.app')
      ? outputPath
      : path.join(outputPath, `${releaseManifest.product.name}.app`);
  }
  if (platform === 'win32') {
    return outputPath;
  }
  throw new Error(`Unsupported packaged application platform ${platform}.`);
}

const config: ForgeConfig = {
  outDir: forgeOutDir,
  packagerConfig: {
    asar: true,
    // The packaged manifest is part of the reviewed release evidence. Keep its
    // bytes stable while Packager still prunes development modules normally.
    sanitizePackageJson: [(packageJson) => packageJson],
    extraResource: [
      ...packagedRequiredResources,
      path.resolve('out/runtime-notices'),
    ],
    icon: path.resolve('assets/icon'),
    name: releaseManifest.product.name,
    executableName: releaseManifest.product.executableName,
    appBundleId: releaseManifest.product.applicationId,
    appCategoryType: 'public.app-category.productivity',
    osxSign: {
      identity: '-',
      identityValidation: false,
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      optionsForFile: () => ({
        hardenedRuntime: false,
        timestamp: 'none',
      }),
    },
  },
  rebuildConfig: {},
  hooks: {
    async postPackage(_forgeConfig, { arch, platform, outputPaths }) {
      const compilationProof = webpackCompilationProof.proofForBundleRoot(
        path.resolve('.webpack'),
      );
      const webpackProof = await verifyWebpackBundleLicenseCoverage({
        root: path.resolve('.'),
        bundleRoot: path.resolve('.webpack', arch),
        compilationProof,
      });
      if (platform === 'darwin') {
        await Promise.all(
          outputPaths.map(async (outputPath) => {
            const appPath = outputPath.endsWith('.app')
              ? outputPath
              : path.join(outputPath, `${releaseManifest.product.name}.app`);
            if (!existsSync(appPath)) {
              throw new Error(`Packaged app was not found at ${appPath}.`);
            }
            await execFileAsync('/usr/bin/xattr', ['-cr', appPath], {
              timeout: POST_PACKAGE_COMMAND_TIMEOUT_MS,
            });
            await execFileAsync(
              '/usr/bin/codesign',
              ['--verify', '--deep', '--strict', appPath],
              { timeout: POST_PACKAGE_COMMAND_TIMEOUT_MS },
            );
          }),
        );
      }
      const targetId = `${platform}-${arch}`;
      if (
        process.env.HTML_WRITER_RELEASE_TARGET &&
        process.env.HTML_WRITER_RELEASE_TARGET !== targetId
      ) {
        throw new Error(
          `Forge packaged ${targetId} while the parent requested ${process.env.HTML_WRITER_RELEASE_TARGET}.`,
        );
      }
      const target = releaseManifest.targets.find(
        (candidate: { id: string }) => candidate.id === targetId,
      );
      if (!target) {
        throw new Error(`Forge packaged unsupported target ${targetId}.`);
      }
      const applicationRoot = packagedApplicationRoot(outputPaths, platform);
      const nativeApplicationTree = await captureNativeApplicationTree({
        applicationRoot,
        target,
        product: releaseManifest.product,
      });
      packagedApplicationProofs.set(targetId, {
        applicationRoot,
        nativeApplicationTree,
      });
      if (process.env[COMPILER_PROOF_CAPTURE_ENV] === '1') {
        const received = Reflect.apply(process.emit, process, [
          COMPILER_PROOF_MESSAGE_TYPE,
          {
            type: COMPILER_PROOF_MESSAGE_TYPE,
            targetId,
            compiler: {
              schemaVersion: compilationProof.schemaVersion,
              assets: compilationProof.assets,
              carriers: webpackProof.compilationProofFiles,
            },
            nativeApplicationTree,
          },
        ]) as boolean;
        if (!received) {
          throw new Error(
            'The trusted Forge parent did not receive the compiler/native proof.',
          );
        }
      }
      await publishPackagedOutput(outputPaths, targetId);
    },
    async postMake(_forgeConfig, makeResults) {
      const firstResult = makeResults[0];
      if (!firstResult) {
        throw new Error('Forge completed without a make result.');
      }
      const targetId = `${firstResult.platform}-${firstResult.arch}`;
      if (
        makeResults.some(
          (result) =>
            result.platform !== firstResult.platform ||
            result.arch !== firstResult.arch,
        )
      ) {
        throw new Error('One Forge run may finalize only one native target.');
      }
      const packagedProof = packagedApplicationProofs.get(targetId);
      if (!packagedProof) {
        throw new Error(
          `Forge has no post-package native application proof for ${targetId}.`,
        );
      }
      const target = releaseManifest.targets.find(
        (candidate: { id: string }) => candidate.id === targetId,
      );
      if (!target) {
        throw new Error(`Forge made unsupported target ${targetId}.`);
      }
      await assertNativeApplicationTree({
        applicationRoot: packagedProof.applicationRoot,
        target,
        product: releaseManifest.product,
        expected: packagedProof.nativeApplicationTree,
      });
      await verifyMakerResultProvenance({
        root: path.resolve('.'),
        platform: firstResult.platform,
        makeResults,
        contract: makerProvenance,
      });
      const artifacts = await finalizeReleaseArtifacts({
        manifest: releaseManifest,
        targetId,
        artifacts: makeResults.flatMap((result) => result.artifacts),
        destinationRoot: path.join(projectOutDir, 'release'),
      });
      return [{ ...firstResult, artifacts }];
    },
  },
  makers: [
    new MakerDMG(
      {
        format: 'ULFO',
        title: 'HTML Writer',
        background: path.resolve('assets/dmg-background.png'),
        icon: path.resolve('assets/icon.icns'),
        iconSize: 104,
        contents: (options) => [
          { x: 190, y: 308, type: 'file', path: options.appPath },
          { x: 468, y: 308, type: 'link', path: '/Applications' },
        ],
        additionalDMGOptions: {
          'background-color': '#f5f5f7',
          // appdmg supports this specification key, but @types/appdmg omits it.
          // APFS skips appdmg's legacy Intel `bless --openfolder` path.
          // @ts-expect-error Runtime-supported appdmg specification option.
          filesystem: 'APFS',
          window: {
            size: { width: 658, height: 498 },
          },
        },
      },
      ['darwin'],
    ),
    new MakerZIP({}, ['darwin', 'win32']),
  ],
  plugins: [
    new WebpackPlugin({
      mainConfig: auditedMainConfig,
      renderer: {
        config: auditedRendererConfig,
        entryPoints: [
          {
            html: './src/index.html',
            js: './src/renderer.ts',
            name: 'main_window',
            preload: {
              js: './src/preload.ts',
            },
          },
          {
            html: './src/document.html',
            js: './src/document-renderer.ts',
            name: 'document_view',
            preload: {
              js: './src/editor-preload.ts',
            },
          },
        ],
      },
    }),
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
      [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    }),
  ],
};

assertConfiguredMakerProvenance(config.makers, makerProvenance, {
  root: path.resolve('.'),
  expectedClasses: {
    dmg: MakerDMG,
    zip: MakerZIP,
  },
});

export default config;
