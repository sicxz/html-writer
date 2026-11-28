import { spawn } from "node:child_process";
import path from "node:path";

import type { App } from "electron";

function runSquirrelUpdate(args: string[], onExit: () => void): void {
  const appFolder = path.resolve(process.execPath, "..");
  const rootAtomFolder = path.resolve(appFolder, "..");
  const updateExe = path.resolve(path.join(rootAtomFolder, "Update.exe"));

  try {
    const child = spawn(updateExe, args, { detached: true, stdio: "ignore" });
    child.once("error", onExit);
    child.once("close", onExit);
  } catch {
    onExit();
  }
}

/**
 * Handles Squirrel.Windows installer lifecycle flags (install, update,
 * uninstall, obsolete) so Start Menu and Desktop shortcuts are created and
 * cleaned up automatically without opening the main window.
 */
export function handleSquirrelEvent(electronApp: App): boolean {
  if (process.platform !== "win32") {
    return false;
  }

  const squirrelCommand = process.argv[1];
  if (
    squirrelCommand !== "--squirrel-install" &&
    squirrelCommand !== "--squirrel-updated" &&
    squirrelCommand !== "--squirrel-uninstall" &&
    squirrelCommand !== "--squirrel-obsolete"
  ) {
    return false;
  }

  const exeName = path.basename(process.execPath);
  const quit = (): void => {
    electronApp.quit();
  };

  if (
    squirrelCommand === "--squirrel-install" ||
    squirrelCommand === "--squirrel-updated"
  ) {
    runSquirrelUpdate([`--createShortcut=${exeName}`], quit);
    return true;
  }

  if (squirrelCommand === "--squirrel-uninstall") {
    runSquirrelUpdate([`--removeShortcut=${exeName}`], quit);
    return true;
  }

  quit();
  return true;
}
