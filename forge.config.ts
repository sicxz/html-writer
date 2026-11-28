import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  rename,
  rm,
} from 'node:fs/promises';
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
import packageJson from './package.json';

const execFileAsync = promisify(execFile);
const projectOutDir = path.resolve('out');
// Documents can be backed by a macOS File Provider. Those providers may add
// FinderInfo xattrs to nested app bundles while a DMG is being assembled,
// which makes an otherwise valid code signature fail strict verification.
// Build the signed source bundle outside the provider, then copy only
// single-file archives and disk images back into the project.
const configuredForgeOutDir = process.env.HTML_WRITER_FORGE_OUT_DIR;
const forgeOutDir = configuredForgeOutDir
  ? path.resolve(configuredForgeOutDir)
  : path.join(os.tmpdir(), `html-writer-forge-${process.pid}`);

const macSigningIdentity = process.env.APPLE_SIGNING_IDENTITY?.trim();
const useMacDeveloperId =
  Boolean(macSigningIdentity) ||
  process.env.HTML_WRITER_MAC_SIGN === 'developer-id';

type ForgePackagerConfig = NonNullable<ForgeConfig['packagerConfig']>;

function resolveMacSignConfig(): ForgePackagerConfig['osxSign'] {
  if (!useMacDeveloperId) {
    return {
      identity: '-',
      identityValidation: false,
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      optionsForFile: () => ({
        hardenedRuntime: false,
        timestamp: 'none',
      }),
    };
  }

  return {
    ...(macSigningIdentity ? { identity: macSigningIdentity } : {}),
    ...(process.env.APPLE_KEYCHAIN_PATH
      ? { keychain: process.env.APPLE_KEYCHAIN_PATH }
      : {}),
    optionsForFile: () => ({
      entitlements: path.resolve('build/entitlements.mac.plist'),
      hardenedRuntime: true,
    }),
  };
}

function resolveMacNotarizeConfig(): ForgePackagerConfig['osxNotarize'] {
  if (!useMacDeveloperId) {
    return undefined;
  }

  const appleApiKey = process.env.APPLE_API_KEY?.trim();
  const appleApiKeyId = process.env.APPLE_API_KEY_ID?.trim();
  const appleApiIssuer = process.env.APPLE_API_ISSUER?.trim();
  if (appleApiKey && appleApiKeyId && appleApiIssuer) {
    return {
      appleApiKey,
      appleApiKeyId,
      appleApiIssuer,
    };
  }

  const appleId = process.env.APPLE_ID?.trim();
  const appleIdPassword = process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  if (appleId && appleIdPassword && teamId) {
    return {
      appleId,
      appleIdPassword,
      teamId,
    };
  }

  const keychainProfile = process.env.APPLE_NOTARY_KEYCHAIN_PROFILE?.trim();
  if (keychainProfile) {
    return {
      keychainProfile,
      ...(process.env.APPLE_NOTARY_KEYCHAIN
        ? { keychain: process.env.APPLE_NOTARY_KEYCHAIN }
        : {}),
    };
  }

  return undefined;
}

const macNotarizeConfig = resolveMacNotarizeConfig();

async function archiveApplication(source: string, destination: string) {
  const stagedDestination = `${destination}.staging-${process.pid}`;
  await mkdir(path.dirname(destination), { recursive: true });
  await rm(stagedDestination, { force: true });
  await execFileAsync('/usr/bin/ditto', [
    '-c',
    '-k',
    '--keepParent',
    '--noextattr',
    '--noqtn',
    source,
    stagedDestination,
  ]);
  await rename(stagedDestination, destination);
}

async function copyArtifact(source: string) {
  const destination = path.join(
    projectOutDir,
    'make',
    path.basename(source),
  );
  const stagedDestination = `${destination}.staging-${process.pid}`;
  await mkdir(path.dirname(destination), { recursive: true });
  await rm(stagedDestination, { force: true });
  await copyFile(source, stagedDestination);
  await rename(stagedDestination, destination);
  return destination;
}

const config: ForgeConfig = {
  outDir: forgeOutDir,
  packagerConfig: {
    asar: true,
    extraResource: ['src/templates'],
    // Omit extension so Electron Packager selects icon.icns on macOS and
    // icon.ico on Windows automatically.
    icon: 'assets/icon',
    name: 'HTML Writer',
    executableName: 'HTML Writer',
    appBundleId: 'com.htmlwriter.desktop',
    appCategoryType: 'public.app-category.productivity',
    osxSign: resolveMacSignConfig(),
    ...(macNotarizeConfig ? { osxNotarize: macNotarizeConfig } : {}),
  },
  rebuildConfig: {},
  hooks: {
    async postPackage(_forgeConfig, { arch, platform, outputPaths }) {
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
            '--strict',
            appPath,
          ]);
          await archiveApplication(
            appPath,
            path.join(
              projectOutDir,
              'package',
              `HTML Writer-${packageJson.version}-${arch}.zip`,
            ),
          );
        }),
      );
    },
    async postMake(_forgeConfig, makeResults) {
      const copiedResults = await Promise.all(
        makeResults.map(async (result) => ({
          ...result,
          artifacts: await Promise.all(
            result.artifacts.map(async (artifact) => {
              const copied = await copyArtifact(artifact);
              if (
                result.platform === 'darwin' &&
                useMacDeveloperId &&
                copied.endsWith('.dmg')
              ) {
                const identity =
                  macSigningIdentity ?? 'Developer ID Application';
                await execFileAsync('/usr/bin/codesign', [
                  '--force',
                  '--timestamp',
                  '--sign',
                  identity,
                  copied,
                ]);
              }
              return copied;
            }),
          ),
        })),
      );
      return copiedResults;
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
          window: {
            size: { width: 658, height: 498 },
          },
        },
      },
      ['darwin'],
    ),
    new MakerSquirrel(
      {
        name: 'html_writer',
        authors: 'HTML Writer contributors',
        description: packageJson.description,
        setupExe: `HTML-Writer-${packageJson.version}-Setup.exe`,
        setupIcon: path.resolve('assets/icon.ico'),
        ...(process.env.WINDOWS_CERTIFICATE_FILE
          ? {
              certificateFile: process.env.WINDOWS_CERTIFICATE_FILE,
              certificatePassword: process.env.WINDOWS_CERTIFICATE_PASSWORD,
            }
          : {}),
        ...(process.env.WINDOWS_SIGN_PARAMS
          ? { signWithParams: process.env.WINDOWS_SIGN_PARAMS }
          : {}),
      },
      ['win32'],
    ),
    new MakerZIP({}, ['win32']),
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
