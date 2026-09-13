// Squirrel invokes the installed executable for short lifecycle hooks during
// install, update, and uninstall. Keep this bootstrap as the main bundle entry
// so those hooks finish before any editor services or windows are loaded.
const squirrelStartupHandled = Boolean(require("electron-squirrel-startup"));

if (!squirrelStartupHandled) {
  require("./main");
}
