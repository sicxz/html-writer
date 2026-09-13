// Squirrel.Windows stamps Start Menu shortcuts as
// `com.squirrel.<maker name>.<exe basename>`. Keep this synchronized with the
// MakerSquirrel `name` and release-manifest executable name; packaged smoke
// reads the installed shortcut and rejects drift.
export const WINDOWS_APP_USER_MODEL_ID =
  "com.squirrel.HTMLWriter.HTML Writer";

const SQUIRREL_LIFECYCLE_ARGUMENTS = new Set([
  "--squirrel-install",
  "--squirrel-updated",
  "--squirrel-uninstall",
  "--squirrel-obsolete",
]);

export function isSquirrelLifecycleLaunch(
  platform: NodeJS.Platform,
  argv: readonly string[],
): boolean {
  return (
    platform === "win32" &&
    typeof argv[1] === "string" &&
    SQUIRREL_LIFECYCLE_ARGUMENTS.has(argv[1])
  );
}

interface StartupPlatformOptions {
  platform: NodeJS.Platform;
  squirrelStartupHandled: boolean;
  quit(): void;
  setAppUserModelId(id: string): void;
}

/**
 * Runs before app.whenReady(). A false return means Squirrel owns this
 * short-lived process and the normal editor session must not start.
 */
export function preparePlatformStartup(
  options: StartupPlatformOptions,
): boolean {
  if (options.platform === "win32" && options.squirrelStartupHandled) {
    options.quit();
    return false;
  }

  if (options.platform === "win32") {
    options.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
  }
  return true;
}
