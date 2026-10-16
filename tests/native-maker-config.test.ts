import { describe, expect, it } from "vitest";
import { MakerDMG } from "@electron-forge/maker-dmg";
import { WebpackPlugin } from "@electron-forge/plugin-webpack";

import forgeConfig from "../forge.config";

describe("native maker configuration", () => {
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
