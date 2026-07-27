import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import type { ForgeConfig } from '@electron-forge/shared-types';

import mainConfig from './webpack.main.config';
import rendererConfig from './webpack.renderer.config';

const execFileAsync = promisify(execFile);

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    extraResource: ['src/templates'],
    icon: 'assets/icon.icns',
    name: 'HTML Writer',
    executableName: 'HTML Writer',
    appBundleId: 'com.htmlwriter.desktop',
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
    async postPackage(_forgeConfig, { platform, outputPaths }) {
      if (platform !== 'darwin') {
        return;
      }
      await Promise.all(
        outputPaths.map(async (outputPath) => {
          const appPath = outputPath.endsWith('.app')
            ? outputPath
            : path.join(outputPath, 'HTML Writer.app');
          if (!existsSync(appPath)) {
            throw new Error(`Packaged app was not found at ${appPath}.`);
          }
          await execFileAsync('/usr/bin/xattr', ['-cr', appPath]);
          // `xattr -c` intentionally leaves Finder metadata behind. Remove it
          // before the maker snapshots the app; file providers may add their
          // own metadata again later without invalidating normal verification.
          await execFileAsync('/usr/bin/xattr', [
            '-rd',
            'com.apple.FinderInfo',
            appPath,
          ]);
          await execFileAsync('/usr/bin/xattr', [
            '-rd',
            'com.apple.ResourceFork',
            appPath,
          ]);
          await execFileAsync('/usr/bin/codesign', [
            '--verify',
            '--deep',
            appPath,
          ]);
        }),
      );
    },
  },
  makers: [
    new MakerDMG(
      {
        format: 'ULFO',
      },
      ['darwin'],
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
