import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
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
import { loadReleaseManifestSync } from './scripts/lib/release-manifest.mjs';

const execFileAsync = promisify(execFile);
const projectOutDir = path.resolve('out');
const releaseManifest = loadReleaseManifestSync();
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

const config: ForgeConfig = {
  outDir: forgeOutDir,
  packagerConfig: {
    asar: true,
    extraResource: [
      ...releaseManifest.requiredResources.map(
        (resource: { path: string }) => path.resolve(resource.path),
      ),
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
      if (platform === 'darwin') {
        await Promise.all(
          outputPaths.map(async (outputPath) => {
            const appPath = outputPath.endsWith('.app')
              ? outputPath
              : path.join(outputPath, `${releaseManifest.product.name}.app`);
            if (!existsSync(appPath)) {
              throw new Error(`Packaged app was not found at ${appPath}.`);
            }
            await execFileAsync('/usr/bin/xattr', ['-cr', appPath]);
            await execFileAsync('/usr/bin/codesign', [
              '--verify',
              '--deep',
              '--strict',
              appPath,
            ]);
          }),
        );
      }
      await publishPackagedOutput(outputPaths, `${platform}-${arch}`);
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
    new MakerSquirrel(
      {
        name: 'HTMLWriter',
        exe: `${releaseManifest.product.executableName}.exe`,
        setupExe: releaseManifest.targets
          .find((target: { id: string }) => target.id === 'win32-x64')
          .artifacts.find((artifact: { kind: string }) => artifact.kind === 'squirrel')
          .fileName,
        setupIcon: path.resolve('assets/icon.ico'),
        noMsi: true,
      },
      ['win32'],
    ),
  ],
  plugins: [
    new WebpackPlugin({
      mainConfig,
      renderer: {
        config: rendererConfig,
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

export default config;
