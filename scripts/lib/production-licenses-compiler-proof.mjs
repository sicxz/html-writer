import { builtinModules } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { isSafeRelativePath } from "./release-manifest.mjs";
import {
  GENERATED_MANIFEST,
  SHA256_PATTERN,
  assert,
  assertExactKeys,
  compareCodeUnits,
  isRecord,
  packageManifestEntriesByLockPath,
  packageNameFromLockPath,
  readContainedRegularSource,
  repositoryRoot,
  sha256,
} from "./production-licenses-shared.mjs";

const WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION = 1;
const WEBPACK_COMPILATION_PROOF_FILE_PATTERN =
  /^html-writer-compilation-proof-[0-9a-f]{64}\.json$/;
const WEBPACK_JAVASCRIPT_FILE_PATTERN = /\.[cm]?js$/;

function isWebpackJavaScriptFile(filePath) {
  return WEBPACK_JAVASCRIPT_FILE_PATTERN.test(filePath);
}

function isWebpackJavaScriptSourceMap(filePath) {
  return (
    filePath.endsWith(".map") &&
    isWebpackJavaScriptFile(filePath.slice(0, -".map".length))
  );
}

const nodeBuiltinNames = new Set(
  builtinModules.flatMap((name) => {
    const bare = name.startsWith("node:") ? name.slice(5) : name;
    return [bare, `node:${bare}`];
  }),
);

function compilationAssetRecord(relativePath, contents) {
  return {
    relativePath,
    sha256: sha256(contents),
    sizeBytes: contents.length,
  };
}
function validateWebpackCompilationProof(value, label) {
  assertExactKeys(value, ["assets", "schemaVersion"], label);
  assert(
    value.schemaVersion === WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION,
    `${label}.schemaVersion must be ${WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION}.`,
  );
  assert(Array.isArray(value.assets), `${label}.assets must be an array.`);
  const seen = new Set();
  let previous;
  for (const [index, asset] of value.assets.entries()) {
    const assetLabel = `${label}.assets[${index}]`;
    assertExactKeys(
      asset,
      ["relativePath", "sha256", "sizeBytes"],
      assetLabel,
    );
    assert(
      typeof asset.relativePath === "string" &&
        isSafeRelativePath(asset.relativePath) &&
        !isWebpackCompilationProofPath(asset.relativePath),
      `${assetLabel}.relativePath must name a safe compiler-emitted asset.`,
    );
    assert(
      SHA256_PATTERN.test(asset.sha256),
      `${assetLabel}.sha256 must be a lowercase SHA-256 digest.`,
    );
    assert(
      Number.isSafeInteger(asset.sizeBytes) && asset.sizeBytes >= 0,
      `${assetLabel}.sizeBytes must be a non-negative safe integer.`,
    );
    assert(
      !seen.has(asset.relativePath),
      `${label} contains duplicate asset ${asset.relativePath}.`,
    );
    assert(
      previous === undefined || compareCodeUnits(previous, asset.relativePath) < 0,
      `${label}.assets must be sorted by relativePath.`,
    );
    seen.add(asset.relativePath);
    previous = asset.relativePath;
  }
  assert(value.assets.length > 0, `${label}.assets cannot be empty.`);
  return value;
}

function normalizedCompilationProof(assets) {
  return {
    schemaVersion: WEBPACK_COMPILATION_PROOF_SCHEMA_VERSION,
    assets: [...assets].sort((left, right) =>
      compareCodeUnits(left.relativePath, right.relativePath),
    ),
  };
}

export function isWebpackCompilationProofPath(filePath) {
  const name = path.posix.basename(filePath);
  return WEBPACK_COMPILATION_PROOF_FILE_PATTERN.test(name);
}

export function serializeWebpackCompilationProof(proof) {
  validateWebpackCompilationProof(proof, "webpack compilation proof");
  return Buffer.from(`${JSON.stringify(proof, null, 2)}\n`, "utf8");
}

export function webpackCompilationProofFileName(proof) {
  const proofBytes = serializeWebpackCompilationProof(proof);
  return `html-writer-compilation-proof-${sha256(proofBytes)}.json`;
}

export function createWebpackCompilationProofCollector() {
  const compilerOutputs = new Map();
  const plugin = {
    apply(compiler) {
      compiler.hooks.thisCompilation.tap(
        "HtmlWriterCompilationProof",
        (compilation) => {
          compilation.hooks.processAssets.tap(
            {
              name: "HtmlWriterCompilationProof",
              stage:
                compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
            },
            () => {
              const outputPath = path.resolve(compilation.outputOptions.path);
              const assets = compilation
                .getAssets()
                .map(({ name, source }) => {
                  assert(
                    isSafeRelativePath(name),
                    `webpack emitted an unsafe asset path: ${name}.`,
                  );
                  const contents = source.buffer();
                  return compilationAssetRecord(name, contents);
                })
                .sort((left, right) =>
                  compareCodeUnits(left.relativePath, right.relativePath),
                );
              assert(
                assets.length > 0,
                `webpack compilation at ${outputPath} emitted no assets.`,
              );
              const proof = normalizedCompilationProof(assets);
              const proofFileName = webpackCompilationProofFileName(proof);
              assert(
                !compilation.getAsset(proofFileName),
                `webpack output already contains ${proofFileName}.`,
              );
              compilerOutputs.set(compiler, { outputPath, proof });
              compilation.emitAsset(
                proofFileName,
                new compiler.webpack.sources.RawSource(
                  serializeWebpackCompilationProof(proof),
                ),
              );
            },
          );
        },
      );
    },
  };

  return {
    plugin,
    proofForBundleRoot(bundleRoot) {
      assert(
        typeof bundleRoot === "string" && path.isAbsolute(bundleRoot),
        "webpack bundle root must be an absolute path.",
      );
      const assets = [];
      for (const { outputPath, proof } of compilerOutputs.values()) {
        for (const record of proof.assets) {
          const assetPath = path.resolve(
            outputPath,
            ...record.relativePath.split("/"),
          );
          const relativePath = path
            .relative(bundleRoot, assetPath)
            .split(path.sep)
            .join("/");
          if (
            relativePath.length === 0 ||
            relativePath.startsWith("../") ||
            path.isAbsolute(relativePath)
          ) {
            continue;
          }
          assets.push({ ...record, relativePath });
        }
      }
      return validateWebpackCompilationProof(
        normalizedCompilationProof(assets),
        "in-memory webpack compilation proof",
      );
    },
  };
}
async function listWebpackBuildFiles(root, relativeDirectory = "") {
  const result = [];
  const directory = path.join(
    root,
    ...relativeDirectory.split("/").filter(Boolean),
  );
  const entries = (await readdir(directory, { withFileTypes: true })).sort(
    (left, right) => compareCodeUnits(left.name, right.name),
  );
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    assert(
      !entry.isSymbolicLink(),
      `webpack build output cannot contain a symbolic link: ${relativePath}.`,
    );
    if (entry.isDirectory()) {
      result.push(...(await listWebpackBuildFiles(root, relativePath)));
      continue;
    }
    assert(
      entry.isFile(),
      `webpack build output must be a regular file: ${relativePath}.`,
    );
    result.push(relativePath);
  }
  return result;
}

async function loadWebpackCompilationProof({
  bundleRoot,
  files,
  compilationProof,
  compilationProofFiles: expectedCompilationProofFiles,
}) {
  const proofPaths = files.filter(
    (filePath) => isWebpackCompilationProofPath(filePath),
  );
  assert(proofPaths.length > 0, "webpack build has no compilation proof.");

  const assetsByPath = new Map();
  const compilationProofFiles = [];
  for (const proofPath of proofPaths) {
    const proofBytes = await readContainedRegularSource(
      bundleRoot,
      proofPath,
      `webpack compilation proof ${proofPath}`,
    );
    let proof;
    try {
      proof = JSON.parse(proofBytes.toString("utf8"));
    } catch (error) {
      throw new Error(
        `Invalid production license input: webpack compilation proof ${proofPath} is not valid JSON.`,
        { cause: error },
      );
    }
    validateWebpackCompilationProof(
      proof,
      `webpack compilation proof ${proofPath}`,
    );
    const canonicalProofBytes = serializeWebpackCompilationProof(proof);
    assert(
      proofBytes.equals(canonicalProofBytes),
      `webpack compilation proof ${proofPath} does not use canonical serialized bytes.`,
    );
    assert(
      path.posix.basename(proofPath) === webpackCompilationProofFileName(proof),
      `webpack compilation proof ${proofPath} does not use its canonical compiler-proof filename.`,
    );
    compilationProofFiles.push(
      compilationAssetRecord(proofPath, proofBytes),
    );
    const proofDirectory = path.posix.dirname(proofPath);
    for (const asset of proof.assets) {
      const relativePath =
        proofDirectory === "."
          ? asset.relativePath
          : path.posix.join(proofDirectory, asset.relativePath);
      assert(
        isSafeRelativePath(relativePath),
        `webpack compilation proof ${proofPath} contains an escaping asset path.`,
      );
      assert(
        !assetsByPath.has(relativePath),
        `webpack compilation proofs contain duplicate asset ${relativePath}.`,
      );
      assetsByPath.set(relativePath, { ...asset, relativePath });
    }
  }

  const actualAssetPaths = files
    .filter((filePath) => !isWebpackCompilationProofPath(filePath))
    .sort(compareCodeUnits);
  const provenAssetPaths = [...assetsByPath.keys()].sort(compareCodeUnits);
  assert(
    JSON.stringify(actualAssetPaths) === JSON.stringify(provenAssetPaths),
    `webpack compilation proof inventory differs from build output (actual: ${actualAssetPaths.join(", ")}; proven: ${provenAssetPaths.join(", ")}).`,
  );

  const assets = [];
  const bytesByPath = new Map();
  for (const relativePath of actualAssetPaths) {
    const bytes = await readContainedRegularSource(
      bundleRoot,
      relativePath,
      `webpack compilation asset ${relativePath}`,
    );
    const actual = compilationAssetRecord(relativePath, bytes);
    const expected = assetsByPath.get(relativePath);
    assert(
      expected.sha256 === actual.sha256 &&
        expected.sizeBytes === actual.sizeBytes,
      `${isWebpackJavaScriptFile(relativePath) ? "bundle" : "asset"} ${relativePath} differs from its webpack compilation proof.`,
    );
    assets.push(actual);
    bytesByPath.set(relativePath, bytes);
  }

  const carrierProof = normalizedCompilationProof(assets);
  if (compilationProof !== undefined) {
    validateWebpackCompilationProof(
      compilationProof,
      "in-memory webpack compilation proof",
    );
    assert(
      JSON.stringify(compilationProof) === JSON.stringify(carrierProof),
      "webpack build proof differs from the compiler-emitted in-memory proof.",
    );
  }
  const sortedProofFiles = compilationProofFiles.sort((left, right) =>
    compareCodeUnits(left.relativePath, right.relativePath),
  );
  if (expectedCompilationProofFiles !== undefined) {
    const expectedProofFiles = expectedCompilationProofFiles;
    assert(
      Array.isArray(expectedProofFiles),
      "compiler-proof carrier inventory must be an array.",
    );
    for (const [index, record] of expectedProofFiles.entries()) {
      const label = `compiler-proof carrier inventory[${index}]`;
      assertExactKeys(record, ["relativePath", "sha256", "sizeBytes"], label);
      assert(
        isSafeRelativePath(record.relativePath) &&
          isWebpackCompilationProofPath(record.relativePath),
        `${label}.relativePath must name a canonical compiler-proof carrier.`,
      );
      assert(
        SHA256_PATTERN.test(record.sha256) &&
          Number.isSafeInteger(record.sizeBytes) &&
          record.sizeBytes >= 0,
        `${label} has invalid file identity.`,
      );
      assert(
        path.posix.basename(record.relativePath) ===
          `html-writer-compilation-proof-${record.sha256}.json`,
        `${label} does not use its canonical compiler-proof filename.`,
      );
      if (index > 0) {
        assert(
          compareCodeUnits(
            expectedProofFiles[index - 1].relativePath,
            record.relativePath,
          ) < 0,
          "compiler-proof carrier inventory must be uniquely sorted.",
        );
      }
    }
    assert(
      JSON.stringify(expectedProofFiles) === JSON.stringify(sortedProofFiles),
      "webpack compiler-proof carrier inventory differs from the parent-only build proof.",
    );
  }
  return {
    assets,
    bytesByPath,
    proofFiles: sortedProofFiles,
  };
}

function safeWebpackSourcePath(source) {
  assert(
    typeof source === "string" &&
      source.length > 0 &&
      !source.includes("\\") &&
      !source.includes("\0"),
    `invalid webpack source identifier ${String(source)}.`,
  );
  const match = /^webpack:\/\/[^/]+\/(.+)$/.exec(source);
  assert(match, `unknown webpack source: ${source}.`);
  return match[1];
}

function longestLockPathForSource(sourcePath, lockPaths) {
  return lockPaths.find(
    (lockPath) =>
      sourcePath === lockPath || sourcePath.startsWith(`${lockPath}/`),
  );
}

function assertLicenseManifestOwnsPackage({
  lockPath,
  expectedReason,
  licensePackages,
  packageLock,
}) {
  const packageEntry = licensePackages.get(lockPath);
  const locked = packageLock.packages?.[lockPath];
  assert(
    isRecord(locked),
    `webpack source resolves to an unknown lockfile path ${lockPath}.`,
  );
  const packageName = packageNameFromLockPath(lockPath, locked);
  assert(
    packageEntry,
    `${packageName} at ${lockPath} is absent from the production license manifest.`,
  );
  assert(
    packageEntry.name === packageName &&
      packageEntry.version === locked.version &&
      packageEntry.integrity === (locked.integrity ?? null),
    `${packageName} at ${lockPath} does not match its exact lockfile entry.`,
  );
  assert(
    packageEntry.scopeReasons.includes(expectedReason),
    `${packageName} at ${lockPath} lacks the required ${expectedReason} scope reason.`,
  );
  return packageName;
}

function expectedSourceMapFile(relativeJavaScriptPath) {
  if (relativeJavaScriptPath.startsWith("main/")) {
    return relativeJavaScriptPath.slice("main/".length);
  }
  if (relativeJavaScriptPath.startsWith("renderer/")) {
    return relativeJavaScriptPath.slice("renderer/".length);
  }
  throw new Error(
    `Invalid production license input: webpack JavaScript output is outside main/ or renderer/: ${relativeJavaScriptPath}.`,
  );
}
function virtualCssPackageNames(contents) {
  return [
    ...new Set(
      [
        ...contents.matchAll(/node_modules\/((?:@[^/"'!\\]+\/)?[^/"'!\\]+)/g),
      ].map((match) => match[1]),
    ),
  ].sort(compareCodeUnits);
}

function assertExactVirtualCssOwners(actual, expected, sourceIdentifier) {
  assert(
    JSON.stringify(actual) ===
      JSON.stringify([...expected].sort(compareCodeUnits)),
    `webpack CSS virtual source has unexpected package owners: ${sourceIdentifier}.`,
  );
}

function classifyVirtualCssSource({
  sourceIdentifier,
  sourcePath,
  sourceContent,
  localContent,
  allSourceIdentifiers,
}) {
  const queryIndex = sourcePath.indexOf("?");
  const withoutQuery =
    queryIndex < 0 ? sourcePath : sourcePath.slice(0, queryIndex);
  if (!withoutQuery.endsWith(".css") || sourceContent === localContent) {
    return null;
  }

  const packageNames = virtualCssPackageNames(sourceContent);
  if (queryIndex < 0) {
    const requiredFragments = [
      "import ___CSS_LOADER_API_SOURCEMAP_IMPORT___",
      "css-loader/dist/runtime/sourceMaps.js",
      "import ___CSS_LOADER_API_IMPORT___",
      "css-loader/dist/runtime/api.js",
      "var ___CSS_LOADER_EXPORT___ =",
      "export default ___CSS_LOADER_EXPORT___;",
    ];
    assert(
      requiredFragments.every((fragment) => sourceContent.includes(fragment)) &&
        sourceContent.includes(JSON.stringify(localContent)),
      `webpack CSS source is neither byte-identical nor a recognized css-loader virtual module: ${sourceIdentifier}.`,
    );
    assertExactVirtualCssOwners(packageNames, ["css-loader"], sourceIdentifier);
    return ["node_modules/css-loader"];
  }

  const query = sourcePath.slice(queryIndex);
  const requiredFragments = [
    "style-loader/dist/runtime/injectStylesIntoStyleTag.js",
    "style-loader/dist/runtime/styleDomAPI.js",
    "style-loader/dist/runtime/insertBySelector.js",
    "style-loader/dist/runtime/setAttributesWithoutAttributes.js",
    "style-loader/dist/runtime/insertStyleElement.js",
    "style-loader/dist/runtime/styleTagTransform.js",
    "css-loader/dist/cjs.js",
    "var update = API(content, options);",
  ];
  assert(
    /^\?[0-9a-f]+$/.test(query) &&
      allSourceIdentifiers.has(sourceIdentifier.slice(0, -query.length)) &&
      requiredFragments.every((fragment) => sourceContent.includes(fragment)),
    `webpack CSS source is neither byte-identical nor a recognized style-loader virtual module: ${sourceIdentifier}.`,
  );
  assertExactVirtualCssOwners(
    packageNames,
    ["css-loader", "style-loader"],
    sourceIdentifier,
  );
  return ["node_modules/css-loader", "node_modules/style-loader"];
}

async function assertLocalWebpackSource({
  root,
  sourceIdentifier,
  sourcePath,
  sourceContent,
  allSourceIdentifiers,
}) {
  assert(
    sourcePath.startsWith("./") && !sourcePath.startsWith("./node_modules/"),
    `unknown webpack source: ${sourceIdentifier}.`,
  );
  const withoutQuery = sourcePath.slice(2).split("?", 1)[0];
  assert(
    isSafeRelativePath(withoutQuery),
    `webpack local source path is unsafe: ${sourceIdentifier}.`,
  );
  const localBytes = await readContainedRegularSource(
    root,
    withoutQuery,
    `webpack local source ${sourceIdentifier}`,
  );
  const sourceBytes = Buffer.from(sourceContent, "utf8");
  if (sourceBytes.equals(localBytes)) {
    return { relativePath: withoutQuery, virtualOwnerLockPaths: [] };
  }
  const localContent = localBytes.toString("utf8");
  assert(
    Buffer.from(localContent, "utf8").equals(localBytes),
    `webpack local source is not exact UTF-8 text: ${sourceIdentifier}.`,
  );
  const virtualOwnerLockPaths = classifyVirtualCssSource({
    sourceIdentifier,
    sourcePath: sourcePath.slice(2),
    sourceContent,
    localContent,
    allSourceIdentifiers,
  });
  assert(
    virtualOwnerLockPaths,
    `webpack local source content differs from its repository file: ${sourceIdentifier}.`,
  );
  return { relativePath: withoutQuery, virtualOwnerLockPaths };
}

export async function verifyWebpackBundleLicenseCoverage({
  root = repositoryRoot,
  bundleRoot,
  licenseManifest,
  compilationProof,
  compilationProofFiles,
} = {}) {
  assert(
    typeof bundleRoot === "string" && path.isAbsolute(bundleRoot),
    "webpack bundle root must be an absolute path.",
  );
  const packageLock = JSON.parse(
    await readFile(path.join(root, "package-lock.json"), "utf8"),
  );
  assert(
    packageLock.lockfileVersion === 3,
    "package-lock.json must use lockfileVersion 3.",
  );
  const manifest =
    licenseManifest ??
    JSON.parse(
      await readFile(
        path.join(root, "third_party", "licenses", GENERATED_MANIFEST),
        "utf8",
      ),
    );
  const licensePackages = packageManifestEntriesByLockPath(manifest);
  const lockPaths = Object.keys(packageLock.packages ?? {})
    .filter((lockPath) => lockPath.startsWith("node_modules/"))
    .sort(
      (left, right) =>
        right.length - left.length || compareCodeUnits(left, right),
    );
  const files = await listWebpackBuildFiles(bundleRoot);
  const verifiedCompilation = await loadWebpackCompilationProof({
    bundleRoot,
    files,
    compilationProof,
    compilationProofFiles,
  });
  const javaScriptFiles = files.filter(isWebpackJavaScriptFile);
  const sourceMapFiles = new Set(
    files.filter(isWebpackJavaScriptSourceMap),
  );
  assert(
    javaScriptFiles.length > 0,
    "webpack build contains no JavaScript output.",
  );

  const packageLockPaths = new Set();
  const externals = new Set();
  const localSources = new Set();
  const bundles = [];
  for (const relativePath of javaScriptFiles) {
    const javaScript = verifiedCompilation.bytesByPath.get(relativePath);
    assert(
      Buffer.isBuffer(javaScript),
      `webpack compilation proof omitted ${relativePath}.`,
    );
    const relativeMapPath = `${relativePath}.map`;
    if (!sourceMapFiles.has(relativeMapPath)) {
      assert(
        javaScript.length === 0,
        `non-empty webpack bundle ${relativePath} has no source map.`,
      );
      bundles.push({
        relativePath,
        sha256: sha256(javaScript),
        sizeBytes: 0,
        sourceMap: null,
      });
      continue;
    }

    const sourceMappingUrl = /\/\/# sourceMappingURL=([^\r\n]+)\s*$/.exec(
      javaScript.toString("utf8"),
    );
    assert(
      sourceMappingUrl?.[1] === path.posix.basename(relativeMapPath),
      `webpack bundle ${relativePath} does not bind its adjacent source map.`,
    );
    const sourceMapBytes =
      verifiedCompilation.bytesByPath.get(relativeMapPath);
    assert(
      Buffer.isBuffer(sourceMapBytes),
      `webpack compilation proof omitted ${relativeMapPath}.`,
    );
    let sourceMap;
    try {
      sourceMap = JSON.parse(sourceMapBytes.toString("utf8"));
    } catch (error) {
      throw new Error(
        `Invalid production license input: webpack source map ${relativeMapPath} is not valid JSON.`,
        { cause: error },
      );
    }
    assert(
      isRecord(sourceMap),
      `webpack source map ${relativeMapPath} must be an object.`,
    );
    assert(
      sourceMap.version === 3,
      `webpack source map ${relativeMapPath} must use version 3.`,
    );
    assert(
      sourceMap.file === expectedSourceMapFile(relativePath),
      `webpack source map ${relativeMapPath} names the wrong JavaScript output.`,
    );
    assert(
      sourceMap.sourceRoot === "",
      `webpack source map ${relativeMapPath} must have an empty sourceRoot.`,
    );
    assert(
      Array.isArray(sourceMap.sources) && sourceMap.sources.length > 0,
      `webpack source map ${relativeMapPath} has no sources.`,
    );
    assert(
      Array.isArray(sourceMap.sourcesContent) &&
        sourceMap.sourcesContent.length === sourceMap.sources.length &&
        sourceMap.sourcesContent.every(
          (contents) => typeof contents === "string",
        ),
      `webpack source map ${relativeMapPath} has incomplete sourcesContent.`,
    );
    assert(
      Array.isArray(sourceMap.names) &&
        typeof sourceMap.mappings === "string" &&
        sourceMap.mappings.length > 0,
      `webpack source map ${relativeMapPath} is incomplete.`,
    );

    const allSourceIdentifiers = new Set(sourceMap.sources);
    for (const [sourceIndex, sourceIdentifier] of sourceMap.sources.entries()) {
      const sourceContent = sourceMap.sourcesContent[sourceIndex];
      const sourcePath = safeWebpackSourcePath(sourceIdentifier);
      if (sourcePath.startsWith("./node_modules/")) {
        const packageSource = sourcePath.slice(2).split("?", 1)[0];
        assert(
          isSafeRelativePath(packageSource),
          `webpack package source path is unsafe: ${sourceIdentifier}.`,
        );
        const ownerLockPath = longestLockPathForSource(
          packageSource,
          lockPaths,
        );
        assert(
          ownerLockPath,
          `webpack package source has no exact lockfile owner: ${sourceIdentifier}.`,
        );
        const locked = packageLock.packages[ownerLockPath];
        assertLicenseManifestOwnsPackage({
          lockPath: ownerLockPath,
          expectedReason:
            locked.dev === true
              ? "webpack-source-map"
              : "npm-production-closure",
          licensePackages,
          packageLock,
        });
        const installedBytes = await readContainedRegularSource(
          root,
          packageSource,
          `webpack package source ${sourceIdentifier}`,
        );
        assert(
          Buffer.from(sourceContent, "utf8").equals(installedBytes),
          `webpack package source content differs from its installed locked file: ${sourceIdentifier}.`,
        );
        packageLockPaths.add(ownerLockPath);
        continue;
      }
      if (
        sourcePath === "webpack/bootstrap" ||
        sourcePath === "webpack/startup" ||
        sourcePath.startsWith("webpack/runtime/")
      ) {
        const webpackLockPath = "node_modules/webpack";
        assertLicenseManifestOwnsPackage({
          lockPath: webpackLockPath,
          expectedReason: "webpack-runtime",
          licensePackages,
          packageLock,
        });
        packageLockPaths.add(webpackLockPath);
        continue;
      }
      const external = /^external (?:node-commonjs|commonjs2) "([^"]+)"$/.exec(
        sourcePath,
      );
      if (external) {
        const moduleName = external[1];
        if (moduleName === "electron") {
          const electronLockPath = "node_modules/electron";
          assertLicenseManifestOwnsPackage({
            lockPath: electronLockPath,
            expectedReason: "electron-runtime",
            licensePackages,
            packageLock,
          });
          packageLockPaths.add(electronLockPath);
        } else {
          assert(
            nodeBuiltinNames.has(moduleName),
            `webpack source map contains an unknown external module: ${moduleName}.`,
          );
        }
        externals.add(moduleName);
        continue;
      }
      const localSource = await assertLocalWebpackSource({
        root,
        sourceIdentifier,
        sourcePath,
        sourceContent,
        allSourceIdentifiers,
      });
      localSources.add(localSource.relativePath);
      for (const ownerLockPath of localSource.virtualOwnerLockPaths) {
        assertLicenseManifestOwnsPackage({
          lockPath: ownerLockPath,
          expectedReason: "webpack-source-map",
          licensePackages,
          packageLock,
        });
        packageLockPaths.add(ownerLockPath);
      }
    }
    bundles.push({
      relativePath,
      sha256: sha256(javaScript),
      sizeBytes: javaScript.length,
      sourceMap: relativeMapPath,
    });
    sourceMapFiles.delete(relativeMapPath);
  }
  assert(
    sourceMapFiles.size === 0,
    `webpack build contains source maps without JavaScript outputs: ${[
      ...sourceMapFiles,
    ]
      .sort(compareCodeUnits)
      .join(", ")}.`,
  );
  return {
    bundles,
    compilationAssets: verifiedCompilation.assets,
    compilationProofFiles: verifiedCompilation.proofFiles,
    packageLockPaths: [...packageLockPaths].sort(compareCodeUnits),
    externals: [...externals].sort(compareCodeUnits),
    localSources: [...localSources].sort(compareCodeUnits),
  };
}
