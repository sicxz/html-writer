import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

// Packaged-smoke helpers are plain Node ESM so CI runs the tested code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageModule from "../scripts/lib/smoke-package.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as smokePackageResourcesModule from "../scripts/lib/smoke-package-resources.mjs";

const {
  assertPackagedPackageMetadata,
  assertPackagedWebpackArchiveAssets,
  assertPackagedWebpackAssetBytes,
} = smokePackageModule;
const { normalizeListedAsarEntries } = smokePackageResourcesModule;

function runtimeAsset(relativePath: string, contents: string) {
  const bytes = Buffer.from(contents, "utf8");
  return {
    relativePath,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
  };
}

const compilationAssets = [
  {
    relativePath: "main/index.cjs",
    sha256: "a".repeat(64),
    sizeBytes: 1,
  },
  {
    relativePath: "main/index.cjs.map",
    sha256: "b".repeat(64),
    sizeBytes: 2,
  },
  {
    relativePath: "renderer/main_window/index.html",
    sha256: "c".repeat(64),
    sizeBytes: 3,
  },
];

const allowedArchiveEntries = [
  "/.webpack",
  "/.webpack/main",
  "/.webpack/main/index.cjs",
  "/.webpack/renderer/main_window/index.html",
  `/.webpack/main/html-writer-compilation-proof-${"a".repeat(64)}.json`,
  "/package.json",
];

describe("packaged ASAR path normalization", () => {
  it("preserves canonical POSIX listings and their relative lookup paths", () => {
    expect(
      normalizeListedAsarEntries(
        ["/.webpack", "/.webpack/main", "/.webpack/main/index.cjs"],
        "darwin",
      ),
    ).toEqual([
      { canonicalPath: "/.webpack", lookupPath: ".webpack" },
      { canonicalPath: "/.webpack/main", lookupPath: ".webpack/main" },
      {
        canonicalPath: "/.webpack/main/index.cjs",
        lookupPath: ".webpack/main/index.cjs",
      },
    ]);
  });

  it("keeps canonical paths and native lookup paths distinct on Windows", () => {
    expect(
      normalizeListedAsarEntries(
        [
          "\\.webpack",
          "\\.webpack\\main",
          "\\.webpack\\main\\index.cjs",
          "\\package.json",
        ],
        "win32",
      ),
    ).toEqual([
      { canonicalPath: "/.webpack", lookupPath: ".webpack" },
      { canonicalPath: "/.webpack/main", lookupPath: ".webpack\\main" },
      {
        canonicalPath: "/.webpack/main/index.cjs",
        lookupPath: ".webpack\\main\\index.cjs",
      },
      { canonicalPath: "/package.json", lookupPath: "package.json" },
    ]);
  });

  it.each([
    ["mixed separators", ["\\.webpack/main\\index.cjs"]],
    ["a double root", ["\\\\server\\payload.cjs"]],
    ["a drive-absolute prefix", ["\\C:\\payload.cjs"]],
    ["a drive-relative prefix", ["\\C:payload.cjs"]],
    ["traversal", ["\\.webpack\\..\\payload.cjs"]],
    ["a dot segment", ["\\.webpack\\.\\payload.cjs"]],
    ["repeated separators", ["\\.webpack\\\\payload.cjs"]],
    ["a trailing separator", ["\\.webpack\\main\\"]],
    ["a NUL byte", ["\\.webpack\\payload\0.cjs"]],
    ["a control character", ["\\.webpack\\payload\u001f.cjs"]],
    ["an alternate data stream", ["\\.webpack\\payload.cjs:stream"]],
    ["a forbidden character", ["\\.webpack\\payload?.cjs"]],
    ["a reserved device basename", ["\\.webpack\\NUL.txt"]],
    ["a trailing dot", ["\\.webpack\\payload.cjs."]],
    ["a trailing space", ["\\.webpack\\payload.cjs "]],
  ])("rejects %s in a Windows ASAR listing", (_label, entries) => {
    expect(() => normalizeListedAsarEntries(entries, "win32")).toThrow(
      /unsafe ASAR path/i,
    );
  });

  it("rejects canonical Windows aliases instead of collapsing them", () => {
    expect(() =>
      normalizeListedAsarEntries(
        ["\\.webpack\\main\\index.cjs", "\\.WEBPACK\\main\\index.cjs"],
        "win32",
      ),
    ).toThrow(/alias|duplicate/i);
  });

  it("rejects duplicate Windows entries before constructing an inventory set", () => {
    expect(() =>
      normalizeListedAsarEntries(
        ["\\.webpack\\main\\index.cjs", "\\.webpack\\main\\index.cjs"],
        "win32",
      ),
    ).toThrow(/alias|duplicate/i);
  });

  it.each([
    ["mixed separators", ["/.webpack\\main/index.cjs"]],
    ["a double root", ["//server/payload.cjs"]],
    ["an unrooted path", [".webpack/main/index.cjs"]],
    ["traversal", ["/.webpack/../payload.cjs"]],
    ["a dot segment", ["/.webpack/./payload.cjs"]],
    ["repeated separators", ["/.webpack//payload.cjs"]],
    ["a trailing separator", ["/.webpack/main/"]],
    ["a NUL byte", ["/.webpack/payload\0.cjs"]],
  ])("rejects %s in a POSIX ASAR listing", (_label, entries) => {
    expect(() => normalizeListedAsarEntries(entries, "darwin")).toThrow(
      /unsafe ASAR path/i,
    );
  });

  it.each([
    ["an empty entry", [""]],
    ["a root-only entry", ["/"]],
    ["a non-string entry", [42]],
  ])("rejects %s", (_label, entries) => {
    expect(() => normalizeListedAsarEntries(entries, "darwin")).toThrow(
      /unsafe ASAR path/i,
    );
  });
});

describe("packaged ASAR compiler-proved runtime inventory", () => {
  it("accepts exactly the non-map compiler-proof-bound Webpack runtime assets", () => {
    expect(
      assertPackagedWebpackArchiveAssets(
        allowedArchiveEntries,
        compilationAssets,
      ),
    ).toEqual([compilationAssets[0], compilationAssets[2]]);
  });

  it.each([
    "/.webpack/main/rogue.mjs",
    "/.webpack/main/rogue.cjs",
    "/bootstrap.js",
    "/bootstrap.mjs",
    "/bootstrap.cjs",
    "/node_modules/dependency/index.js",
    "/assets/worker.mjs",
  ])(
    "rejects executable JavaScript outside the audited bundle: %s",
    (entry) => {
      expect(() =>
        assertPackagedWebpackArchiveAssets(
          [...allowedArchiveEntries, entry],
          compilationAssets,
        ),
      ).toThrow(/active runtime asset|runtime asset inventory/i);
    },
  );

  it.each([
    "/.webpack/main/rogue.JS",
    "/.webpack/main/rogue.MjS",
    "/.WEBPACK/main/rogue.js",
    "/.Webpack/main/rogue.cjs",
    "/.webpack\\main\\rogue.js",
    "//.webpack/main/rogue.js",
    "/.webpack/main//rogue.js",
    "/.webpack/main/../rogue.js",
  ])("rejects non-canonical executable archive paths: %s", (entry) => {
    expect(() =>
      assertPackagedWebpackArchiveAssets(
        [...allowedArchiveEntries, entry],
        compilationAssets,
      ),
    ).toThrow(/active runtime asset|runtime asset inventory/i);
  });

  it.each([
    "/.webpack/main/index.cjs.map",
    "/bootstrap.js.map",
    "/.webpack/main/rogue.cjs.map",
    "/.WEBPACK/main/rogue.MJS.MAP",
  ])(
    "rejects packaged JavaScript source maps anywhere in the ASAR: %s",
    (entry) => {
      expect(() =>
        assertPackagedWebpackArchiveAssets(
          [...allowedArchiveEntries, entry],
          compilationAssets,
        ),
      ).toThrow(/must omit compiler source maps/i);
    },
  );

  it("rejects canonical Webpack JavaScript that is absent from compiler proof", () => {
    expect(() =>
      assertPackagedWebpackArchiveAssets(
        [...allowedArchiveEntries, "/.webpack/main/rogue.js"],
        compilationAssets,
      ),
    ).toThrow(
      /runtime asset inventory differs from the compiler-audited build/i,
    );
  });

  it.each([
    "/.webpack/renderer/main_window/rogue.html",
    "/.webpack/main/native.node",
    "/.webpack/main/runtime.wasm",
    "/.webpack/main/extensionless-runtime",
  ])(
    "rejects an unproved Webpack runtime asset regardless of format: %s",
    (entry) => {
      expect(() =>
        assertPackagedWebpackArchiveAssets(
          [...allowedArchiveEntries, entry],
          compilationAssets,
        ),
      ).toThrow(
        /runtime asset inventory differs from the compiler-audited build/i,
      );
    },
  );

  it.each(["/bootstrap", "/payload.bin", "/assets/extensionless-runtime"])(
    "rejects an unproved file outside the Webpack runtime: %s",
    (entry) => {
      expect(() =>
        assertPackagedWebpackArchiveAssets(
          [...allowedArchiveEntries, entry],
          compilationAssets,
        ),
      ).toThrow(/outside.*webpack.*package\.json|unexpected.*ASAR file/i);
    },
  );
});

const trustedRendererHtml = [
  "<!doctype html>",
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self'\">",
  "<main>HTML Writer</main>",
].join("\n");

describe("packaged ASAR compiler-proof byte binding", () => {
  it("rejects renderer HTML whose CSP bytes changed after compilation", () => {
    const trustedAsset = runtimeAsset(
      "renderer/main_window/index.html",
      trustedRendererHtml,
    );
    const tamperedHtml = trustedRendererHtml.replace(
      "script-src 'self'",
      "script-src * 'unsafe-inline'",
    );

    expect(() =>
      assertPackagedWebpackAssetBytes(
        () => Buffer.from(tamperedHtml, "utf8"),
        [trustedAsset],
      ),
    ).toThrow(/renderer\/main_window\/index\.html.*compiler-audited build/i);
  });

  it("rejects package metadata redirected to an extensionless main payload", () => {
    const reviewedMetadata = Buffer.from(
      `${JSON.stringify({
        name: "html-writer",
        productName: "HTML Writer",
        version: "0.2.0-beta.1",
        main: ".webpack/main/index.cjs",
      })}\n`,
      "utf8",
    );
    const redirectedMetadata = Buffer.from(
      `${JSON.stringify({
        name: "html-writer",
        productName: "HTML Writer",
        version: "0.2.0-beta.1",
        main: "bootstrap",
      })}\n`,
      "utf8",
    );

    expect(() =>
      assertPackagedPackageMetadata(redirectedMetadata, reviewedMetadata, {
        productName: "HTML Writer",
        version: "0.2.0-beta.1",
      }),
    ).toThrow(/main.*\.webpack\/main\/index\.cjs/i);
  });
});
