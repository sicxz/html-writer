import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { MakerDMG } from "@electron-forge/maker-dmg";
import { WebpackPlugin } from "@electron-forge/plugin-webpack";

import forgeConfig from "../forge.config";

describe("native maker configuration", () => {
  it("preserves the reviewed package metadata while pruning modules", async () => {
    const source = await readFile(path.resolve("package.json"), "utf8");
    const packageDocument = JSON.parse(source) as Record<string, unknown>;
    const sanitizers = forgeConfig.packagerConfig?.sanitizePackageJson;

    expect(sanitizers).toHaveLength(1);
    const sanitized = await sanitizers?.[0]?.(
      structuredClone(packageDocument),
      "44.3.0",
      "darwin",
      "arm64",
    );

    expect(sanitized).toEqual(packageDocument);
    expect(sanitized).toHaveProperty("scripts");
    expect(sanitized).toHaveProperty("devDependencies.node-gyp", "12.4.0");
    expect(`${JSON.stringify(packageDocument, null, 2)}\n`).toBe(source);
    expect(forgeConfig.packagerConfig?.prune).not.toBe(false);
  });

  it("keeps development-server patterns project-controlled", () => {
    const webpackPlugin = forgeConfig.plugins?.find(
      (plugin) => plugin instanceof WebpackPlugin,
    );

    if (!(webpackPlugin instanceof WebpackPlugin)) {
      throw new Error("The Forge configuration is missing its Webpack plugin.");
    }
    const devServer = webpackPlugin.config.devServer ?? {};
    expect(devServer).not.toHaveProperty("watchFiles");
    expect(devServer).not.toHaveProperty("proxy");
  });

  it("uses APFS so Intel DMG creation skips appdmg's legacy blessing path", async () => {
    const dmgMaker = forgeConfig.makers?.find(
      (maker) => maker instanceof MakerDMG,
    );

    if (!(dmgMaker instanceof MakerDMG)) {
      throw new Error("The Forge configuration is missing its DMG maker.");
    }
    await dmgMaker.prepareConfig("x64");
    expect(
      (dmgMaker.config.additionalDMGOptions as Record<string, unknown>)
        .filesystem,
    ).toBe("APFS");
  });
});
