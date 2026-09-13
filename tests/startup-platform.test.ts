import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import mainWebpackConfig from "../webpack.main.config";

import {
  WINDOWS_APP_USER_MODEL_ID,
  preparePlatformStartup,
} from "../src/main/startup-platform";

describe("Windows startup platform adapter", () => {
  it("runs the Squirrel lifecycle bootstrap before loading the application", () => {
    const webpackEntries = mainWebpackConfig.entry as Record<string, string>;
    const entryFile = webpackEntries.index;
    if (typeof entryFile !== "string") {
      throw new Error("The main Webpack entry must be a source-file path.");
    }
    const entryPath = path.resolve(process.cwd(), entryFile);
    const entrySource = readFileSync(entryPath, "utf8");
    const executeEntry = (squirrelStartupHandled: boolean) => {
      const loadedModules: string[] = [];
      vm.runInNewContext(entrySource, {
        Boolean,
        require(moduleName: string) {
          loadedModules.push(moduleName);
          if (moduleName === "electron-squirrel-startup") {
            return squirrelStartupHandled;
          }
          if (moduleName === "./main") {
            return {};
          }
          throw new Error(`Unexpected main-entry dependency: ${moduleName}`);
        },
      });
      return loadedModules;
    };

    expect(executeEntry(true)).toEqual(["electron-squirrel-startup"]);
    expect(executeEntry(false)).toEqual([
      "electron-squirrel-startup",
      "./main",
    ]);
  });

  it("uses the same Windows identity that Squirrel stamps on shortcuts", () => {
    const setAppUserModelId = vi.fn();

    preparePlatformStartup({
      platform: "win32",
      setAppUserModelId,
    });
    expect(setAppUserModelId).toHaveBeenCalledExactlyOnceWith(
      WINDOWS_APP_USER_MODEL_ID,
    );
    expect(WINDOWS_APP_USER_MODEL_ID).toBe(
      "com.squirrel.HTMLWriter.HTMLWriter",
    );
  });

  it("leaves macOS identity and lifecycle handling to macOS", () => {
    const setAppUserModelId = vi.fn();

    preparePlatformStartup({
      platform: "darwin",
      setAppUserModelId,
    });
    expect(setAppUserModelId).not.toHaveBeenCalled();
  });
});
