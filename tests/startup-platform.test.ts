import { describe, expect, it, vi } from "vitest";

import {
  WINDOWS_APP_USER_MODEL_ID,
  isSquirrelLifecycleLaunch,
  preparePlatformStartup,
} from "../src/main/startup-platform";

describe("Windows startup platform adapter", () => {
  it.each([
    "--squirrel-install",
    "--squirrel-updated",
    "--squirrel-uninstall",
    "--squirrel-obsolete",
  ])("recognizes the %s lifecycle launch", (argument) => {
    expect(
      isSquirrelLifecycleLaunch("win32", ["HTML Writer.exe", argument]),
    ).toBe(true);
  });

  it("does not classify normal launches or non-Windows arguments as Squirrel lifecycle work", () => {
    expect(isSquirrelLifecycleLaunch("win32", ["HTML Writer.exe"])).toBe(
      false,
    );
    expect(
      isSquirrelLifecycleLaunch("darwin", [
        "HTML Writer",
        "--squirrel-install",
      ]),
    ).toBe(false);
  });

  it("quits before normal startup when electron-squirrel-startup handled the launch", () => {
    const quit = vi.fn();
    const setAppUserModelId = vi.fn();

    expect(
      preparePlatformStartup({
        platform: "win32",
        squirrelStartupHandled: true,
        quit,
        setAppUserModelId,
      }),
    ).toBe(false);
    expect(quit).toHaveBeenCalledOnce();
    expect(setAppUserModelId).not.toHaveBeenCalled();
  });

  it("uses the same Windows identity that Squirrel stamps on shortcuts", () => {
    const quit = vi.fn();
    const setAppUserModelId = vi.fn();

    expect(
      preparePlatformStartup({
        platform: "win32",
        squirrelStartupHandled: false,
        quit,
        setAppUserModelId,
      }),
    ).toBe(true);
    expect(setAppUserModelId).toHaveBeenCalledExactlyOnceWith(
      WINDOWS_APP_USER_MODEL_ID,
    );
    expect(WINDOWS_APP_USER_MODEL_ID).toBe(
      "com.squirrel.HTMLWriter.HTMLWriter",
    );
    expect(quit).not.toHaveBeenCalled();
  });

  it("leaves macOS identity and lifecycle handling to macOS", () => {
    const quit = vi.fn();
    const setAppUserModelId = vi.fn();

    expect(
      preparePlatformStartup({
        platform: "darwin",
        squirrelStartupHandled: false,
        quit,
        setAppUserModelId,
      }),
    ).toBe(true);
    expect(setAppUserModelId).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });
});
