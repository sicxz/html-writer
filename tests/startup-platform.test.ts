import { describe, expect, it, vi } from "vitest";

import mainWebpackConfig from "../webpack.main.config";

import {
  WINDOWS_APP_USER_MODEL_ID,
  preparePlatformStartup,
} from "../src/main/startup-platform";

describe("Windows startup platform adapter", () => {
  it("loads the application directly without an installer lifecycle bootstrap", () => {
    const webpackEntries = mainWebpackConfig.entry as Record<string, string>;
    expect(webpackEntries.index).toBe("./src/main.ts");
  });

  it("uses the stable portable Windows application identity", () => {
    const setAppUserModelId = vi.fn();

    preparePlatformStartup({
      platform: "win32",
      setAppUserModelId,
    });
    expect(setAppUserModelId).toHaveBeenCalledExactlyOnceWith(
      WINDOWS_APP_USER_MODEL_ID,
    );
    expect(WINDOWS_APP_USER_MODEL_ID).toBe("io.github.sicxz.htmlwriter");
  });

  it("leaves macOS identity handling to macOS", () => {
    const setAppUserModelId = vi.fn();

    preparePlatformStartup({
      platform: "darwin",
      setAppUserModelId,
    });
    expect(setAppUserModelId).not.toHaveBeenCalled();
  });
});
