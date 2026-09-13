// Squirrel.Windows stamps Start Menu shortcuts as
// `com.squirrel.<maker name>.<exe basename>`. Keep this synchronized with the
// MakerSquirrel `name` and release-manifest executable name; packaged smoke
// reads the installed shortcut and rejects drift.
export const WINDOWS_APP_USER_MODEL_ID =
  "com.squirrel.HTMLWriter.HTMLWriter";

interface StartupPlatformOptions {
  platform: NodeJS.Platform;
  setAppUserModelId(id: string): void;
}

/**
 * Applies platform identity for a normal editor launch. Squirrel lifecycle
 * launches are stopped by main-entry.ts before this module can load.
 */
export function preparePlatformStartup(
  options: StartupPlatformOptions,
): void {
  if (options.platform === "win32") {
    options.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
  }
}
