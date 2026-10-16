import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MakerDMG } from "@electron-forge/maker-dmg";
import { MakerZIP } from "@electron-forge/maker-zip";
import { afterEach, describe, expect, it } from "vitest";

import forgeConfig from "../forge.config";
// The license generator is ordinary Node ESM so builds and tests use the same code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as productionLicensesModule from "../scripts/production-licenses.mjs";

const {
  assertConfiguredMakerProvenance,
  assertContainedRealDirectory,
  assertReviewedLicenseExpression,
  buildProductionLicenseSet,
  createWebpackCompilationProofCollector,
  verifyMakerPayloadInputs,
  verifyProductionLicenseSet,
  verifyMakerResultProvenance,
  verifyWebpackBundleLicenseCoverage,
  loadMakerProvenanceContractSync,
  serializeWebpackCompilationProof,
  webpackCompilationProofFileName,
} = productionLicensesModule;

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

function digest(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

function minimalLicensePackage(
  lockPath: string,
  name: string,
  reasons: string[],
  integrity = "sha512-fixture",
) {
  return {
    name,
    version: "1.0.0",
    lockPath,
    integrity,
    declaredLicense: "MIT",
    scopeReasons: reasons,
    licenseFiles: [
      {
        path: `third_party/licenses/npm/${"a".repeat(64)}.txt`,
        sha256: "a".repeat(64),
        source: { kind: "fixture" },
      },
    ],
  };
}

async function writeWebpackFixture({
  sources,
  sourcesContent = sources.map(() => "export {};"),
  sourceFiles = {},
  includeMap = true,
  bundleFileName = "index.js",
  javascript,
  mappings = "AAAA",
  lockPackages = {},
  manifestPackages = [],
}: {
  sources: string[];
  sourcesContent?: string[];
  sourceFiles?: Record<string, string>;
  includeMap?: boolean;
  bundleFileName?: string;
  javascript?: string;
  mappings?: string;
  lockPackages?: Record<string, Record<string, unknown>>;
  manifestPackages?: Array<Record<string, unknown>>;
}) {
  const javascriptContents =
    javascript ??
    `console.log('fixture');\n//# sourceMappingURL=${bundleFileName}.map\n`;
  const root = await mkdtemp(path.join(os.tmpdir(), "html-writer-webpack-license-"));
  temporaryDirectories.push(root);
  const bundleRoot = path.join(root, ".webpack", "x64");
  const mainRoot = path.join(bundleRoot, "main");
  await mkdir(mainRoot, { recursive: true });
  for (const [relativePath, contents] of Object.entries(sourceFiles)) {
    const destination = path.join(root, ...relativePath.split("/"));
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, contents);
  }
  await writeFile(
    path.join(root, "package-lock.json"),
    `${JSON.stringify({
      lockfileVersion: 3,
      packages: { "": { name: "fixture" }, ...lockPackages },
    })}\n`,
  );
  await writeFile(path.join(mainRoot, bundleFileName), javascriptContents);
  const compilationAssets = [
    {
      relativePath: bundleFileName,
      sha256: digest(Buffer.from(javascriptContents, "utf8")),
      sizeBytes: Buffer.byteLength(javascriptContents),
    },
  ];
  if (includeMap) {
    const sourceMap = `${JSON.stringify({
        version: 3,
        file: bundleFileName,
        sourceRoot: "",
        sources,
        sourcesContent,
        names: [],
        mappings,
      })}\n`;
    await writeFile(path.join(mainRoot, `${bundleFileName}.map`), sourceMap);
    compilationAssets.push({
      relativePath: `${bundleFileName}.map`,
      sha256: digest(Buffer.from(sourceMap, "utf8")),
      sizeBytes: Buffer.byteLength(sourceMap),
    });
  }
  const carrierProof = { schemaVersion: 1, assets: compilationAssets };
  const carrierBytes = serializeWebpackCompilationProof(carrierProof);
  const carrierName = webpackCompilationProofFileName(carrierProof);
  const carrierPath = path.join(mainRoot, carrierName);
  await writeFile(carrierPath, carrierBytes);
  return {
    root,
    bundleRoot,
    carrierName,
    carrierPath,
    carrierRecord: {
      relativePath: `main/${carrierName}`,
      sha256: digest(carrierBytes),
      sizeBytes: carrierBytes.length,
    },
    compilationProof: {
      schemaVersion: 1,
      assets: compilationAssets.map((asset) => ({
        ...asset,
        relativePath: `main/${asset.relativePath}`,
      })),
    },
    licenseManifest: {
      schemaVersion: 2,
      packages: manifestPackages,
    },
  };
}

describe("production dependency licenses", () => {
  it("captures every compiler-emitted runtime asset, including renderer HTML", () => {
    const collector = createWebpackCompilationProofCollector();
    let receiveCompilation: (compilation: unknown) => void = () => {
      throw new Error("compiler hook was not registered");
    };
    let collectAssets: () => void = () => {
      throw new Error("processAssets hook was not registered");
    };
    const emittedAssets: Array<{ name: string; source: unknown }> = [];
    const compiler = {
      options: {
        target: "electron-renderer",
        output: { filename: "index.js" },
      },
      hooks: {
        thisCompilation: {
          tap: (_name: string, callback: (compilation: unknown) => void) => {
            receiveCompilation = callback;
          },
        },
      },
      webpack: {
        Compilation: { PROCESS_ASSETS_STAGE_REPORT: 5_000 },
        sources: {
          RawSource: class {
            constructor(readonly value: string) {}
          },
        },
      },
    };
    collector.plugin.apply(compiler);
    const emittedContents: Array<[string, string]> = [
      ["index.html", "<!doctype html><main>HTML Writer</main>"],
      ["index.js", "console.log('trusted')"],
      ["index.js.map", "{}"],
    ];
    const assets = emittedContents.map(([name, contents]) => ({
      name,
      source: { buffer: () => Buffer.from(contents) },
    }));
    receiveCompilation({
      outputOptions: { path: "/bundle/renderer" },
      hooks: {
        processAssets: {
          tap: (
            _options: { name: string; stage: number },
            callback: () => void,
          ) => {
            collectAssets = callback;
          },
        },
      },
      getAssets: () => assets,
      getAsset: () => undefined,
      emitAsset: (name: string, source: unknown) => {
        emittedAssets.push({ name, source });
      },
    });
    collectAssets();

    expect(collector.proofForBundleRoot("/bundle").assets).toEqual(
      assets.map(({ name, source }) => {
        const bytes = source.buffer();
        return {
          relativePath: `renderer/${name}`,
          sha256: digest(bytes),
          sizeBytes: bytes.length,
        };
      }),
    );
    expect(emittedAssets).toHaveLength(1);
  });

  it("maps every locked production package to verified, checked-in text", async () => {
    const lock = JSON.parse(await readFile(path.resolve("package-lock.json"), "utf8"));
    const expectedLockPaths = Object.entries(
      lock.packages as Record<string, { dev?: boolean; link?: boolean }>,
    )
      .filter(
        ([lockPath, packageInfo]) =>
          lockPath.startsWith("node_modules/") &&
          (packageInfo.dev !== true ||
            [
              "node_modules/css-loader",
              "node_modules/electron",
              "node_modules/style-loader",
              "node_modules/webpack",
            ].includes(lockPath)) &&
          packageInfo.link !== true,
      )
      .map(([lockPath]) => lockPath)
      .sort();

    const manifest = await verifyProductionLicenseSet();

    expect(manifest.packages.map(({ lockPath }: { lockPath: string }) => lockPath)).toEqual(
      expectedLockPaths,
    );
    expect(manifest.packageCount).toBe(expectedLockPaths.length);
    expect(manifest.uniqueLicenseTextCount).toBeGreaterThan(0);
    expect(
      manifest.packages.every(
        ({ licenseFiles, scopeReasons }: {
          licenseFiles: Array<{ path: string }>;
          scopeReasons: string[];
        }) => licenseFiles.length > 0 && scopeReasons.length > 0,
      ),
    ).toBe(true);
  });

  it("adds the exact redistributed build and runtime owners with reasons", async () => {
    const { manifest } = await buildProductionLicenseSet();
    const byLockPath = new Map(
      manifest.packages.map((entry: { lockPath: string }) => [entry.lockPath, entry]),
    );

    expect(byLockPath.get("node_modules/css-loader")).toMatchObject({
      name: "css-loader",
      version: "7.1.4",
      scopeReasons: ["webpack-source-map"],
      licenseFiles: [
        expect.objectContaining({
          sha256: "9068a8782d2fb4c6e432cfa25334efa56f722822180570802bf86e71b6003b1e",
        }),
      ],
    });
    expect(byLockPath.get("node_modules/style-loader")).toMatchObject({
      name: "style-loader",
      version: "4.0.0",
      scopeReasons: ["webpack-source-map"],
      licenseFiles: [
        expect.objectContaining({
          sha256: "9068a8782d2fb4c6e432cfa25334efa56f722822180570802bf86e71b6003b1e",
        }),
      ],
    });
    expect(byLockPath.get("node_modules/webpack")).toMatchObject({
      name: "webpack",
      version: "5.109.0",
      scopeReasons: ["webpack-runtime"],
      licenseFiles: [
        expect.objectContaining({
          sha256: "9068a8782d2fb4c6e432cfa25334efa56f722822180570802bf86e71b6003b1e",
        }),
      ],
    });
    expect(byLockPath.get("node_modules/electron")).toMatchObject({
      name: "electron",
      version: "44.3.0",
      scopeReasons: ["electron-runtime"],
      licenseFiles: [
        expect.objectContaining({
          sha256: "5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d",
        }),
      ],
    });
    expect(byLockPath.get("node_modules/parse5")).toMatchObject({
      scopeReasons: ["npm-production-closure"],
    });
  });

  it("rejects unreviewed license expressions", () => {
    expect(() => assertReviewedLicenseExpression("GPL-3.0-only", "fixture")).toThrow(
      /reviewed permissive license policy/i,
    );
    expect(() => assertReviewedLicenseExpression("MIT", "fixture")).not.toThrow();
    expect(() => assertReviewedLicenseExpression("Apache-2.0", "fixture")).not.toThrow();
  });

  it("retains the exact non-MIT license families and the explicit format exception", async () => {
    const { outputFiles, manifest } = await buildProductionLicenseSet();
    const byName = new Map(
      manifest.packages.map((entry: { name: string }) => [entry.name, entry]),
    );

    expect((byName.get("yaml") as { declaredLicense: string }).declaredLicense).toBe(
      "ISC",
    );
    expect(
      (byName.get("@ungap/structured-clone") as { declaredLicense: string })
        .declaredLicense,
    ).toBe("ISC");
    expect((byName.get("entities") as { declaredLicense: string }).declaredLicense).toBe(
      "BSD-2-Clause",
    );

    const format = byName.get("format") as {
      declaredLicense: string;
      licenseFiles: Array<{
        path: string;
        sha256: string;
        source: { kind: string; evidence: string[] };
      }>;
    };
    expect(format.declaredLicense).toBe("MIT");
    expect(format.licenseFiles[0]?.source).toEqual({
      kind: "reconstructed-from-package-metadata",
      evidence: [
        "node_modules/format/package.json#licenses",
        "node_modules/format/Readme.md#License",
      ],
    });
    const relativeOutputPath = format.licenseFiles[0]!.path.replace(
      "third_party/licenses/",
      "",
    );
    expect(digest(outputFiles.get(relativeOutputPath)!)).toBe(
      format.licenseFiles[0]!.sha256,
    );
  });

  it("makes every legal resource an explicit Forge packaging invariant", () => {
    const extraResources = forgeConfig.packagerConfig?.extraResource;
    expect(Array.isArray(extraResources)).toBe(true);
    expect(extraResources).toEqual(
      expect.arrayContaining([
        path.resolve("LICENSE"),
        path.resolve("THIRD_PARTY_NOTICES.md"),
        path.resolve("third_party"),
      ]),
    );
  });

  it("rejects a symbolic-link production-license root before reading it", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "html-writer-license-root-link-"),
    );
    temporaryDirectories.push(root);
    const actualLicenses = path.join(root, "actual-licenses");
    await mkdir(path.join(root, "third_party"), { recursive: true });
    await mkdir(actualLicenses, { recursive: true });
    await symlink(
      actualLicenses,
      path.join(root, "third_party", "licenses"),
      "dir",
    );

    await expect(
      assertContainedRealDirectory(
        root,
        "third_party/licenses",
        "source production license directory",
      ),
    ).rejects.toThrow(/must resolve through real directories/i);
  });

  it("rejects a newly bundled development package that has no notice mapping", async () => {
    const lockPath = "node_modules/dev-owned";
    const fixture = await writeWebpackFixture({
      sources: ["webpack://fixture/./node_modules/dev-owned/index.js"],
      lockPackages: {
        [lockPath]: {
          version: "1.0.0",
          integrity: "sha512-fixture",
          dev: true,
          license: "MIT",
        },
      },
    });

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).rejects.toThrow(
      /dev-owned.*absent from the production license manifest/i,
    );
  });

  it("rejects a non-empty bundle without a map and an unknown mapped source", async () => {
    const missingMap = await writeWebpackFixture({
      sources: [],
      includeMap: false,
    });
    await expect(verifyWebpackBundleLicenseCoverage(missingMap)).rejects.toThrow(
      /non-empty webpack bundle.*source map/i,
    );

    const unknownSource = await writeWebpackFixture({
      sources: ["webpack://fixture/generated mystery"],
    });
    await expect(verifyWebpackBundleLicenseCoverage(unknownSource)).rejects.toThrow(
      /unknown webpack source/i,
    );
  });

  it("audits CommonJS bundles and their adjacent source maps", async () => {
    const lockPath = "node_modules/webpack";
    const fixture = await writeWebpackFixture({
      bundleFileName: "index.cjs",
      sources: ["webpack://fixture/webpack/startup"],
      lockPackages: {
        [lockPath]: {
          version: "5.109.0",
          integrity: "sha512-webpack",
          dev: true,
          license: "MIT",
        },
      },
      manifestPackages: [
        {
          ...minimalLicensePackage(
            lockPath,
            "webpack",
            ["webpack-runtime"],
            "sha512-webpack",
          ),
          version: "5.109.0",
        },
      ],
    });

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).resolves.toMatchObject({
      bundles: [
        {
          relativePath: "main/index.cjs",
          sourceMap: "main/index.cjs.map",
        },
      ],
    });
  });

  it("maps webpack bootstrap and startup code to the exact locked webpack notice", async () => {
    const lockPath = "node_modules/webpack";
    const fixture = await writeWebpackFixture({
      sources: [
        "webpack://fixture/webpack/bootstrap",
        "webpack://fixture/webpack/startup",
        "webpack://fixture/webpack/runtime/define property getters",
      ],
      lockPackages: {
        [lockPath]: {
          version: "5.109.0",
          integrity: "sha512-webpack",
          dev: true,
          license: "MIT",
        },
      },
      manifestPackages: [
        {
          ...minimalLicensePackage(
            lockPath,
            "webpack",
            ["webpack-runtime"],
            "sha512-webpack",
          ),
          version: "5.109.0",
        },
      ],
    });

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).resolves.toMatchObject({
      packageLockPaths: [lockPath],
    });
    await expect(
      verifyWebpackBundleLicenseCoverage({
        ...fixture,
        licenseManifest: { ...fixture.licenseManifest, packages: [] },
      }),
    ).rejects.toThrow(/webpack.*absent from the production license manifest/i);
  });

  it("accepts only Electron and Node built-ins as webpack externals", async () => {
    const electronLockPath = "node_modules/electron";
    const fixture = await writeWebpackFixture({
      sources: [
        'webpack://fixture/external node-commonjs "electron"',
        'webpack://fixture/external node-commonjs "node:fs"',
      ],
      lockPackages: {
        [electronLockPath]: {
          version: "44.3.0",
          integrity: "sha512-electron",
          dev: true,
          license: "MIT",
        },
      },
      manifestPackages: [
        {
          ...minimalLicensePackage(
            electronLockPath,
            "electron",
            ["electron-runtime"],
            "sha512-electron",
          ),
          version: "44.3.0",
        },
      ],
    });

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).resolves.toMatchObject({
      packageLockPaths: [electronLockPath],
      externals: ["electron", "node:fs"],
    });

    const unknown = await writeWebpackFixture({
      sources: ['webpack://fixture/external node-commonjs "unreviewed-runtime"'],
    });
    await expect(verifyWebpackBundleLicenseCoverage(unknown)).rejects.toThrow(
      /unknown external module.*unreviewed-runtime/i,
    );
  });

  it("attributes nested package sources to the longest exact lockfile path", async () => {
    const outer = "node_modules/outer";
    const nested = "node_modules/outer/node_modules/shared";
    const fixture = await writeWebpackFixture({
      sources: [
        "webpack://fixture/./node_modules/outer/node_modules/shared/index.js",
      ],
      sourceFiles: {
        "node_modules/outer/node_modules/shared/index.js": "export {};",
      },
      lockPackages: {
        [outer]: {
          name: "outer",
          version: "1.0.0",
          integrity: "sha512-outer",
          license: "MIT",
        },
        [nested]: {
          name: "shared",
          version: "1.0.0",
          integrity: "sha512-nested",
          license: "MIT",
        },
      },
      manifestPackages: [
        minimalLicensePackage(
          outer,
          "outer",
          ["npm-production-closure"],
          "sha512-outer",
        ),
        minimalLicensePackage(
          nested,
          "shared",
          ["npm-production-closure"],
          "sha512-nested",
        ),
      ],
    });

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).resolves.toMatchObject({
      packageLockPaths: [nested],
    });
  });

  it("rejects stale package and local sourcesContent and empty mappings", async () => {
    const lockPath = "node_modules/locked-source";
    const lockedPackage = await writeWebpackFixture({
      sources: ["webpack://fixture/./node_modules/locked-source/index.js"],
      sourcesContent: ["export const answer = 41;"],
      sourceFiles: {
        "node_modules/locked-source/index.js": "export const answer = 42;",
      },
      lockPackages: {
        [lockPath]: {
          version: "1.0.0",
          integrity: "sha512-locked",
          license: "MIT",
        },
      },
      manifestPackages: [
        minimalLicensePackage(
          lockPath,
          "locked-source",
          ["npm-production-closure"],
          "sha512-locked",
        ),
      ],
    });
    await expect(
      verifyWebpackBundleLicenseCoverage(lockedPackage),
    ).rejects.toThrow(/package source content differs.*locked-source/i);

    const localSource = await writeWebpackFixture({
      sources: ["webpack://fixture/./src/local.ts"],
      sourcesContent: ["export const answer = 41;"],
      sourceFiles: { "src/local.ts": "export const answer = 42;" },
    });
    await expect(
      verifyWebpackBundleLicenseCoverage(localSource),
    ).rejects.toThrow(/local source content differs.*local\.ts/i);

    const emptyMappings = await writeWebpackFixture({
      sources: ["webpack://fixture/webpack/startup"],
      mappings: "",
      lockPackages: {
        "node_modules/webpack": {
          version: "5.109.0",
          integrity: "sha512-webpack",
          dev: true,
          license: "MIT",
        },
      },
      manifestPackages: [
        {
          ...minimalLicensePackage(
            "node_modules/webpack",
            "webpack",
            ["webpack-runtime"],
            "sha512-webpack",
          ),
          version: "5.109.0",
        },
      ],
    });
    await expect(
      verifyWebpackBundleLicenseCoverage(emptyMappings),
    ).rejects.toThrow(/source map.*incomplete/i);
  });

  it("rejects post-compilation bytes even with a forged carrier proof", async () => {
    const lockPath = "node_modules/webpack";
    const trustedJavaScript =
      "console.log('trusted');\n//# sourceMappingURL=index.js.map\n";
    const fixture = await writeWebpackFixture({
      sources: ["webpack://fixture/webpack/startup"],
      javascript: trustedJavaScript,
      lockPackages: {
        [lockPath]: {
          version: "5.109.0",
          integrity: "sha512-webpack",
          dev: true,
          license: "MIT",
        },
      },
      manifestPackages: [
        {
          ...minimalLicensePackage(
            lockPath,
            "webpack",
            ["webpack-runtime"],
            "sha512-webpack",
          ),
          version: "5.109.0",
        },
      ],
    });

    const alteredJavaScript = trustedJavaScript.replace("trusted", "altered");
    await writeFile(
      path.join(fixture.bundleRoot, "main", "index.js"),
      alteredJavaScript,
    );
    const forgedProof = {
      schemaVersion: 1,
      assets: fixture.compilationProof.assets.map((asset) =>
        asset.relativePath === "main/index.js"
          ? {
              ...asset,
              relativePath: "index.js",
              sha256: digest(Buffer.from(alteredJavaScript, "utf8")),
            }
          : { ...asset, relativePath: asset.relativePath.slice("main/".length) },
      ),
    };
    await writeFile(fixture.carrierPath, serializeWebpackCompilationProof(forgedProof));

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).rejects.toThrow(
      /canonical compiler-proof filename/i,
    );
  });

  it("rejects a map-only post-compilation rewrite with a forged carrier proof", async () => {
    const lockPath = "node_modules/webpack";
    const fixture = await writeWebpackFixture({
      sources: ["webpack://fixture/webpack/startup"],
      lockPackages: {
        [lockPath]: {
          version: "5.109.0",
          integrity: "sha512-webpack",
          dev: true,
          license: "MIT",
        },
      },
      manifestPackages: [
        {
          ...minimalLicensePackage(
            lockPath,
            "webpack",
            ["webpack-runtime"],
            "sha512-webpack",
          ),
          version: "5.109.0",
        },
      ],
    });
    const mapPath = path.join(
      fixture.bundleRoot,
      "main",
      "index.js.map",
    );
    const alteredMap = Buffer.from(
      `${JSON.stringify({
        ...JSON.parse(await readFile(mapPath, "utf8")),
        x_postCompilationRewrite: true,
      })}\n`,
      "utf8",
    );
    await writeFile(mapPath, alteredMap);
    const forgedProof = {
      schemaVersion: 1,
      assets: fixture.compilationProof.assets.map((asset) =>
        asset.relativePath === "main/index.js.map"
          ? {
              relativePath: "index.js.map",
              sha256: digest(alteredMap),
              sizeBytes: alteredMap.length,
            }
          : { ...asset, relativePath: asset.relativePath.slice("main/".length) },
      ),
    };
    await writeFile(fixture.carrierPath, serializeWebpackCompilationProof(forgedProof));

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).rejects.toThrow(
      /canonical compiler-proof filename/i,
    );
  });

  it("rejects webpack outputs without compiler-emitted proof", async () => {
    const fixture = await writeWebpackFixture({
      sources: [],
      includeMap: false,
      javascript: "",
    });
    await rm(fixture.carrierPath);

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).rejects.toThrow(
      /webpack build has no compilation proof/i,
    );
  });

  it("rejects renamed, reformatted, and repartitioned compiler-proof carriers", async () => {
    const renamed = await writeWebpackFixture({
      sources: [],
      includeMap: false,
      javascript: "",
    });
    const renamedPath = path.join(
      path.dirname(renamed.carrierPath),
      `html-writer-compilation-proof-${"f".repeat(64)}.json`,
    );
    await rename(renamed.carrierPath, renamedPath);
    await expect(
      verifyWebpackBundleLicenseCoverage({
        ...renamed,
        compilationProofFiles: [renamed.carrierRecord],
      }),
    ).rejects.toThrow(/canonical compiler-proof filename/i);

    const reformatted = await writeWebpackFixture({
      sources: [],
      includeMap: false,
      javascript: "",
    });
    const parsedCarrier = JSON.parse(
      await readFile(reformatted.carrierPath, "utf8"),
    );
    const compactBytes = Buffer.from(JSON.stringify(parsedCarrier), "utf8");
    const compactName = `html-writer-compilation-proof-${digest(compactBytes)}.json`;
    const compactPath = path.join(path.dirname(reformatted.carrierPath), compactName);
    await rm(reformatted.carrierPath);
    await writeFile(compactPath, compactBytes);
    await expect(
      verifyWebpackBundleLicenseCoverage({
        ...reformatted,
        compilationProofFiles: [
          {
            relativePath: `main/${compactName}`,
            sha256: digest(compactBytes),
            sizeBytes: compactBytes.length,
          },
        ],
      }),
    ).rejects.toThrow(/canonical serialized bytes/i);

    const repartitioned = await writeWebpackFixture({ sources: [] });
    const carrierProof = JSON.parse(
      await readFile(repartitioned.carrierPath, "utf8"),
    );
    await rm(repartitioned.carrierPath);
    for (const asset of carrierProof.assets) {
      const partition = { schemaVersion: 1, assets: [asset] };
      const bytes = serializeWebpackCompilationProof(partition);
      await writeFile(
        path.join(
          path.dirname(repartitioned.carrierPath),
          webpackCompilationProofFileName(partition),
        ),
        bytes,
      );
    }
    await expect(
      verifyWebpackBundleLicenseCoverage({
        ...repartitioned,
        compilationProofFiles: [repartitioned.carrierRecord],
      }),
    ).rejects.toThrow(/carrier inventory differs/i);
  });

  it("attributes only the recognized css-loader and style-loader virtual modules", async () => {
    const css = "body { color: black; }\n";
    const cssLoaderVirtual = [
      "// Imports",
      'import ___CSS_LOADER_API_SOURCEMAP_IMPORT___ from "../node_modules/css-loader/dist/runtime/sourceMaps.js";',
      'import ___CSS_LOADER_API_IMPORT___ from "../node_modules/css-loader/dist/runtime/api.js";',
      "var ___CSS_LOADER_EXPORT___ = ___CSS_LOADER_API_IMPORT___(___CSS_LOADER_API_SOURCEMAP_IMPORT___);",
      JSON.stringify(css),
      "export default ___CSS_LOADER_EXPORT___;",
    ].join("\n");
    const styleLoaderVirtual = [
      'import API from "!../node_modules/style-loader/dist/runtime/injectStylesIntoStyleTag.js";',
      'import domAPI from "!../node_modules/style-loader/dist/runtime/styleDomAPI.js";',
      'import insertFn from "!../node_modules/style-loader/dist/runtime/insertBySelector.js";',
      'import setAttributes from "!../node_modules/style-loader/dist/runtime/setAttributesWithoutAttributes.js";',
      'import insertStyleElement from "!../node_modules/style-loader/dist/runtime/insertStyleElement.js";',
      'import styleTagTransform from "!../node_modules/style-loader/dist/runtime/styleTagTransform.js";',
      'import content from "!!../node_modules/css-loader/dist/cjs.js!./styles.css";',
      "var update = API(content, options);",
    ].join("\n");
    const fixture = await writeWebpackFixture({
      sources: [
        "webpack://fixture/./src/styles.css",
        "webpack://fixture/./src/styles.css?abcd",
      ],
      sourcesContent: [cssLoaderVirtual, styleLoaderVirtual],
      sourceFiles: { "src/styles.css": css },
      lockPackages: {
        "node_modules/css-loader": {
          version: "7.1.4",
          integrity: "sha512-css",
          dev: true,
          license: "MIT",
        },
        "node_modules/style-loader": {
          version: "4.0.0",
          integrity: "sha512-style",
          dev: true,
          license: "MIT",
        },
      },
      manifestPackages: [
        {
          ...minimalLicensePackage(
            "node_modules/css-loader",
            "css-loader",
            ["webpack-source-map"],
            "sha512-css",
          ),
          version: "7.1.4",
        },
        {
          ...minimalLicensePackage(
            "node_modules/style-loader",
            "style-loader",
            ["webpack-source-map"],
            "sha512-style",
          ),
          version: "4.0.0",
        },
      ],
    });

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).resolves.toMatchObject({
      localSources: ["src/styles.css"],
      packageLockPaths: [
        "node_modules/css-loader",
        "node_modules/style-loader",
      ],
    });
  });

  it("allows only exact empty unmapped Forge placeholders", async () => {
    const fixture = await writeWebpackFixture({
      sources: [],
      includeMap: false,
      javascript: "",
    });

    await expect(verifyWebpackBundleLicenseCoverage(fixture)).resolves.toMatchObject({
      bundles: [
        expect.objectContaining({
          relativePath: "main/index.js",
          sizeBytes: 0,
          sourceMap: null,
        }),
      ],
    });
  });

  it("detects a changed payload-maker input and an unclassified configured maker", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "html-writer-maker-provenance-"));
    temporaryDirectories.push(root);
    const lockPath = "node_modules/fixture-maker-runtime";
    const vendorPath = path.join(
      root,
      "node_modules",
      "fixture-maker-runtime",
      "vendor",
      "runtime.bin",
    );
    await mkdir(path.dirname(vendorPath), { recursive: true });
    await writeFile(vendorPath, "reviewed vendor input");
    await writeFile(
      path.join(root, "package-lock.json"),
      `${JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "fixture" },
          [lockPath]: {
            name: "fixture-maker-runtime",
            version: "1.0.0",
            integrity: "sha512-reviewed",
            dev: true,
            optional: true,
            license: "MIT",
          },
        },
      })}\n`,
    );
    const contract = {
      $schema: "./release-maker-provenance.schema.json",
      schemaVersion: 1,
      makers: [
        {
          id: "fixture-maker",
          platforms: ["win32"],
          classification: "payload-owner",
          payloadOwner: {
            name: "fixture-maker-runtime",
            lockPath,
            version: "1.0.0",
            integrity: "sha512-reviewed",
            licenseSha256: "b".repeat(64),
          },
          vendorInputs: [
            {
              disposition: "redistributed-code-source",
              path: "vendor/runtime.bin",
              role: "payload-runtime-source",
              sha256: digest(Buffer.from("reviewed vendor input")),
            },
          ],
        },
      ],
    };
    const licenseManifest = {
      schemaVersion: 2,
      packages: [
        {
          ...minimalLicensePackage(lockPath, "fixture-maker-runtime", ["maker-payload"]),
          version: "1.0.0",
          integrity: "sha512-reviewed",
          licenseFiles: [
            {
              path: `third_party/licenses/npm/${"b".repeat(64)}.txt`,
              sha256: "b".repeat(64),
              source: { kind: "fixture" },
            },
          ],
        },
      ],
    };

    await expect(
      verifyMakerPayloadInputs({ root, contract, licenseManifest }),
    ).resolves.toMatchObject({ verifiedInputCount: 1 });
    await writeFile(vendorPath, "changed vendor input");
    await expect(
      verifyMakerPayloadInputs({ root, contract, licenseManifest }),
    ).rejects.toThrow(/vendor input.*does not match/i);

    expect(() =>
      assertConfiguredMakerProvenance(
        [
          { name: "fixture-maker", platforms: ["win32"] },
          { name: "unknown", platforms: ["win32"] },
        ],
        contract,
      ),
    ).toThrow(/configured maker unknown is not classified/i);
  });

  it("binds format-only makers to their exact lock entry and real class", () => {
    const contract = loadMakerProvenanceContractSync();
    const makers = (forgeConfig.makers ?? []) as unknown as Array<{
      name: string;
      platforms: string[];
    }>;
    const expectedClasses = { dmg: MakerDMG, zip: MakerZIP };

    expect(() =>
      assertConfiguredMakerProvenance(makers, contract, {
        root: path.resolve("."),
        expectedClasses,
      }),
    ).not.toThrow();

    const spoofedMakers = makers.map((maker) => ({
      name: maker.name,
      platforms: [...maker.platforms],
    }));
    expect(() =>
      assertConfiguredMakerProvenance(spoofedMakers, contract, {
        root: path.resolve("."),
        expectedClasses,
      }),
    ).toThrow(/not an exact Maker(?:DMG|ZIP) instance/i);

    for (const [field, value] of [
      ["name", "@electron-forge/maker-zip"],
      ["lockPath", "node_modules/@electron-forge/maker-zip"],
      ["version", "0.0.0"],
      ["integrity", "sha512-unreviewed"],
    ]) {
      const driftedContract = structuredClone(contract);
      driftedContract.makers[0].implementation[field] = value;
      expect(() =>
        assertConfiguredMakerProvenance(makers, driftedContract, {
          root: path.resolve("."),
          expectedClasses,
        }),
      ).toThrow(/differs from its exact locked provenance/i);
    }

    const wrongClassContract = structuredClone(contract);
    wrongClassContract.makers[0].implementation.className = "MakerZIP";
    expect(() =>
      assertConfiguredMakerProvenance(makers, wrongClassContract, {
        root: path.resolve("."),
        expectedClasses,
      }),
    ).toThrow(/no exact reviewed class binding/i);
  });

  it("fails closed when a payload-owning maker lacks an output verifier", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "html-writer-maker-output-"));
    temporaryDirectories.push(root);
    const lockPath = "node_modules/fixture-maker-runtime";
    const vendorPath = path.join(root, lockPath, "vendor", "runtime.bin");
    await mkdir(path.dirname(vendorPath), { recursive: true });
    await writeFile(vendorPath, "reviewed vendor input");
    await writeFile(
      path.join(root, "package-lock.json"),
      `${JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "fixture" },
          [lockPath]: {
            name: "fixture-maker-runtime",
            version: "1.0.0",
            integrity: "sha512-reviewed",
            dev: true,
            license: "MIT",
          },
        },
      })}\n`,
    );
    const contract = {
      $schema: "./release-maker-provenance.schema.json",
      schemaVersion: 1,
      makers: [
        {
          id: "zip",
          platforms: ["win32"],
          classification: "payload-owner",
          payloadOwner: {
            name: "fixture-maker-runtime",
            lockPath,
            version: "1.0.0",
            integrity: "sha512-reviewed",
            licenseSha256: "b".repeat(64),
          },
          vendorInputs: [
            {
              disposition: "redistributed-code-source",
              path: "vendor/runtime.bin",
              role: "payload-runtime-source",
              sha256: digest(Buffer.from("reviewed vendor input")),
            },
          ],
        },
      ],
    };

    await expect(
      verifyMakerResultProvenance({
        root,
        platform: "win32",
        makeResults: [
          {
            platform: "win32",
            artifacts: [path.resolve("fixture-maker-output.zip")],
          },
        ],
        contract,
        licenseManifest: {
          schemaVersion: 2,
          packages: [
            {
              ...minimalLicensePackage(lockPath, "fixture-maker-runtime", ["maker-payload"]),
              integrity: "sha512-reviewed",
              licenseFiles: [
                {
                  path: `third_party/licenses/npm/${"b".repeat(64)}.txt`,
                  sha256: "b".repeat(64),
                  source: { kind: "fixture" },
                },
              ],
            },
          ],
        },
      }),
    ).rejects.toThrow(/owns executable payloads.*no output provenance verifier/i);
  });
});
