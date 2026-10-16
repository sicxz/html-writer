// Keep the portable Windows application identity stable across releases.
export const WINDOWS_APP_USER_MODEL_ID = "io.github.sicxz.htmlwriter";

interface StartupPlatformOptions {
  platform: NodeJS.Platform;
  setAppUserModelId(id: string): void;
}

/**
 * Applies platform identity for a normal editor launch.
 */
export function preparePlatformStartup(
  options: StartupPlatformOptions,
): void {
  if (options.platform === "win32") {
    options.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
  }
}
