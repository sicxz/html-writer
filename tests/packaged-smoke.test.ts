import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

// Packaged-smoke helpers are plain Node ESM so CI runs the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageModule from "../scripts/lib/smoke-package.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokeResultModule from "../scripts/lib/smoke-result.mjs";

const { parseSmokeArguments, readPortableExecutableArchitecture } =
  smokePackageModule;
const {
  REQUIRED_SMOKE_BEHAVIORS,
  createSmokeResult,
  validateSmokeResult,
} = smokeResultModule;

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("packaged smoke command contract", () => {
  it("requires an explicit target, artifact directory, and result path", () => {
    expect(
      parseSmokeArguments([
        "--target-id",
        "darwin-arm64",
        "--artifact-dir",
        "out/release/darwin-arm64",
        "--result",
        "out/smoke/darwin-arm64/smoke-result.json",
      ], "/repo"),
    ).toEqual({
      targetId: "darwin-arm64",
      artifactDirectory: "/repo/out/release/darwin-arm64",
      resultPath: "/repo/out/smoke/darwin-arm64/smoke-result.json",
      screenshotPath: undefined,
    });
    expect(() => parseSmokeArguments([], "/repo")).toThrow(/target-id/i);
    expect(() =>
      parseSmokeArguments([
        "--target-id",
        "darwin-arm64",
        "--artifact-dir",
        "artifacts",
        "--result",
        "result.json",
        "--mystery",
      ], "/repo"),
    ).toThrow(/unknown/i);
  });

  it("reads Windows x64 architecture from the PE header without platform tools", () => {
    const executable = Buffer.alloc(256);
    executable.write("MZ", 0, "ascii");
    executable.writeUInt32LE(128, 0x3c);
    executable.write("PE\0\0", 128, "binary");
    executable.writeUInt16LE(0x8664, 132);

    expect(readPortableExecutableArchitecture(executable)).toBe("x64");
    executable.writeUInt16LE(0x014c, 132);
    expect(readPortableExecutableArchitecture(executable)).toBe("ia32");
    executable.write("NO", 0, "ascii");
    expect(() => readPortableExecutableArchitecture(executable)).toThrow(
      /DOS header/i,
    );
  });
});

describe("smoke result contract", () => {
  it("emits the release receipt fields for both exact native packages", () => {
    const result = createSmokeResult({
      targetId: "darwin-arm64",
      signingClass: "ad-hoc",
      packages: [
        {
          fileName: "HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg",
          kind: "dmg",
          smokeStatus: "passed",
          verificationResults: ["canonical-name", "behavior-suite"],
        },
        {
          fileName: "HTML-Writer-0.2.0-beta.1-macOS-arm64.zip",
          kind: "zip",
          smokeStatus: "passed",
          verificationResults: ["canonical-name", "behavior-suite"],
        },
      ],
    });

    expect(result.schemaVersion).toBe(1);
    expect(result.status).toBe("passed");
    expect(result.completedBehaviors).toEqual(
      expect.arrayContaining(REQUIRED_SMOKE_BEHAVIORS),
    );
    expect(result.completedBehaviors).toContain("restart-persistence");
    expect(validateSmokeResult(result)).toEqual(result);
  });

  it("rejects incomplete behavior evidence and duplicate package kinds", () => {
    const base = createSmokeResult({
      targetId: "win32-x64",
      signingClass: "unsigned",
      packages: [
        {
          fileName: "setup.exe",
          kind: "squirrel",
          smokeStatus: "passed",
          verificationResults: ["behavior-suite"],
        },
        {
          fileName: "portable.zip",
          kind: "zip",
          smokeStatus: "passed",
          verificationResults: ["behavior-suite"],
        },
      ],
    });
    expect(() =>
      validateSmokeResult({
        ...base,
        completedBehaviors: ["package-inspection"],
      }),
    ).toThrow(/completed behavior/i);
    expect(() =>
      validateSmokeResult({
        ...base,
        packages: [base.packages[0], base.packages[0]],
      }),
    ).toThrow(/duplicate package kind/i);
  });

  it("writes no test files outside its temporary root", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-smoke-contract-"),
    );
    temporaryDirectories.push(directory);
    await writeFile(path.join(directory, "marker"), "ok");
    expect(directory.startsWith(os.tmpdir())).toBe(true);
  });
});
