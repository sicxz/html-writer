import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";

// These release helpers are ordinary Node ESM so CI, Forge, and tests execute
// the same code instead of maintaining a TypeScript-only copy.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releaseManifestModule from "../scripts/lib/release-manifest.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as artifactFinalizerModule from "../scripts/lib/artifact-finalizer.mjs";
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import * as releasePreflightModule from "../scripts/release-preflight.mjs";
import { createStoredZip } from "./zip-fixture";

const {
  canonicalArtifactName,
  loadReleaseManifest,
  validateReleaseManifest,
  verifyRequiredResources,
} = releaseManifestModule;
const {
  classifyMakerArtifact,
  containsForbiddenArchivePath,
  finalizeReleaseArtifacts,
  verifyReleaseZip,
} = artifactFinalizerModule;
const {
  getInstalledElectronForgeVersion,
  runReleasePreflight,
  validateChangelogVersion,
} = releasePreflightModule;

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "html-writer-release-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

describe("release manifest", () => {
  it("defines each supported native target and canonical public artifact", async () => {
    const manifest = await loadReleaseManifest();

    expect(manifest.product.applicationId).toBe("io.github.sicxz.htmlwriter");
    expect(manifest.product.version).toBe("0.2.0-beta.1");
    expect(manifest.targets.map((target: { id: string }) => target.id)).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "win32-x64",
    ]);
    expect(
      manifest.targets.flatMap(
        (target: { artifacts: Array<{ fileName: string }> }) =>
          target.artifacts.map((artifact) => artifact.fileName),
      ),
    ).toEqual([
      "HTML-Writer-0.2.0-beta.1-macOS-arm64.dmg",
      "HTML-Writer-0.2.0-beta.1-macOS-arm64.zip",
      "HTML-Writer-0.2.0-beta.1-macOS-x64.dmg",
      "HTML-Writer-0.2.0-beta.1-macOS-x64.zip",
      "HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip",
    ]);
    expect(manifest.targets[2].artifacts).toEqual([
      {
        kind: "zip",
        fileName: "HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip",
      },
    ]);
  });

  it("derives an artifact name only from validated release metadata", async () => {
    const manifest = await loadReleaseManifest();

    expect(canonicalArtifactName(manifest, "win32-x64", "zip")).toBe(
      "HTML-Writer-0.2.0-beta.1-Windows-x64-portable.zip",
    );
    expect(() =>
      canonicalArtifactName(manifest, "win32-x64", "squirrel"),
    ).toThrow(/does not define artifact kind squirrel/i);
    expect(() =>
      canonicalArtifactName(manifest, "win32-x64", "dmg"),
    ).toThrow(/does not define artifact kind dmg/i);
  });

  it("rejects the legacy Windows installer in both validation contracts", async () => {
    const manifest = await loadReleaseManifest();
    const legacyManifest = structuredClone(manifest);
    legacyManifest.targets[2].artifacts.unshift({
      kind: "squirrel",
      fileName: "HTML-Writer-0.2.0-beta.1-Windows-x64-Setup.exe",
    });

    expect(() => validateReleaseManifest(legacyManifest)).toThrow(
      /win32-x64 must define exactly zip/i,
    );

    const schema = JSON.parse(
      await readFile(path.resolve("config/release-manifest.schema.json"), "utf8"),
    );
    const validateSchema = new Ajv2020({ allErrors: true, strict: false }).compile(
      schema,
    );
    expect(validateSchema(manifest), JSON.stringify(validateSchema.errors)).toBe(
      true,
    );
    expect(validateSchema(legacyManifest)).toBe(false);
  });

  it("binds the versioned schema to its canonical product version and artifact base", async () => {
    const manifest = await loadReleaseManifest();
    const schema = JSON.parse(
      await readFile(path.resolve("config/release-manifest.schema.json"), "utf8"),
    );
    const validateSchema = new Ajv2020({ allErrors: true, strict: false }).compile(
      schema,
    );

    for (const [field, original, value] of [
      ["version", manifest.product.version, "9.9.9-beta.9"],
      [
        "artifactBaseName",
        manifest.product.artifactBaseName,
        "Other-Writer",
      ],
    ] as const) {
      const changed = structuredClone(manifest);
      changed.product[field] = value;
      for (const target of changed.targets) {
        for (const artifact of target.artifacts) {
          artifact.fileName = artifact.fileName.replace(original, value);
        }
      }

      expect(validateSchema(changed), `${field} must be immutable`).toBe(false);
      expect(() => validateReleaseManifest(changed)).toThrow(
        new RegExp(`product\\.${field} must be`, "i"),
      );
    }
  });

  it("enforces the same canonical macOS artifact order as the schema", async () => {
    const manifest = structuredClone(await loadReleaseManifest());
    const schema = JSON.parse(
      await readFile(path.resolve("config/release-manifest.schema.json"), "utf8"),
    );
    const validateSchema = new Ajv2020({ allErrors: true, strict: false }).compile(
      schema,
    );
    manifest.targets[0].artifacts.reverse();

    expect(validateSchema(manifest)).toBe(false);
    expect(() => validateReleaseManifest(manifest)).toThrow(
      /canonical order dmg, zip/i,
    );
  });

  it("rejects noncanonical artifact filenames in the public JSON schema", async () => {
    const manifest = structuredClone(await loadReleaseManifest());
    const schema = JSON.parse(
      await readFile(path.resolve("config/release-manifest.schema.json"), "utf8"),
    );
    const validateSchema = new Ajv2020({ allErrors: true, strict: false }).compile(
      schema,
    );
    manifest.targets[0].artifacts[0].fileName =
      "HTML-Writer-0.2.0-beta.1-macOS-arm64-unreviewed.dmg";

    expect(validateSchema(manifest)).toBe(false);
    expect(() => validateReleaseManifest(manifest)).toThrow(/canonical name/i);
  });

  it("rejects duplicate public artifact names", async () => {
    const duplicateManifest = structuredClone(await loadReleaseManifest());
    duplicateManifest.targets[1].artifacts[0].fileName =
      duplicateManifest.targets[0].artifacts[0].fileName;
    expect(() => validateReleaseManifest(duplicateManifest)).toThrow(
      /canonical name|duplicated/i,
    );
  });

  it.each([
    ["an empty root path", ""],
    ["the repository root", "."],
    ["a nested dot segment", "src/./templates"],
    ["a trailing parent segment", "src/.."],
    ["a leading parent segment", "../LICENSE"],
    ["a POSIX absolute path", "/tmp/LICENSE"],
    ["a Windows drive path with backslashes", "C:\\repo\\LICENSE"],
    ["a Windows drive path with slashes", "C:/repo/LICENSE"],
    ["a Windows drive-relative path", "C:LICENSE"],
    ["a UNC path", "\\\\server\\share\\LICENSE"],
    ["a Windows device path", "\\\\?\\C:\\repo\\LICENSE"],
    ["a Windows local-device path", "\\\\.\\PhysicalDrive0"],
  ])("rejects %s as a required resource path", async (_label, unsafePath) => {
    const manifest = structuredClone(await loadReleaseManifest());
    manifest.requiredResources[0].path = unsafePath;

    expect(() => validateReleaseManifest(manifest)).toThrow(/relative path/i);
  });
});

describe("required packaged resources", () => {
  it("accepts regular files and directories at valid nested relative paths", async () => {
    const temporaryRoot = await makeTemporaryDirectory();
    const repository = path.join(temporaryRoot, "repository");
    await mkdir(path.join(repository, "nested", "templates"), {
      recursive: true,
    });
    await writeFile(
      path.join(repository, "nested", "templates", "document.html"),
      "document",
    );

    await expect(
      verifyRequiredResources(
        {
          requiredResources: [
            { path: "nested/templates", kind: "directory" },
            { path: "nested/templates/document.html", kind: "file" },
          ],
        },
        repository,
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects a required resource that is itself a symbolic link", async () => {
    const temporaryRoot = await makeTemporaryDirectory();
    const repository = path.join(temporaryRoot, "repository");
    const realDirectory = path.join(repository, "real-templates");
    const linkedDirectory = path.join(repository, "linked-templates");
    await mkdir(realDirectory, { recursive: true });
    await symlink(
      realDirectory,
      linkedDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(
      verifyRequiredResources(
        {
          requiredResources: [
            { path: "linked-templates", kind: "directory" },
          ],
        },
        repository,
      ),
    ).rejects.toThrow(/symbolic link/i);
  });

  it("rejects a resource that escapes through a symbolic-link parent", async () => {
    const temporaryRoot = await makeTemporaryDirectory();
    const repository = path.join(temporaryRoot, "repository");
    const outside = path.join(temporaryRoot, "outside");
    await Promise.all([
      mkdir(repository, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ]);
    await writeFile(path.join(outside, "NOTICE.md"), "outside");
    await symlink(
      outside,
      path.join(repository, "linked-outside"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(
      verifyRequiredResources(
        {
          requiredResources: [
            { path: "linked-outside/NOTICE.md", kind: "file" },
          ],
        },
        repository,
      ),
    ).rejects.toThrow(/outside.*repository|repository.*root/i);
  });
});

describe("release artifact finalizer", () => {
  it("does not classify legacy Windows installers as public artifacts", () => {
    expect(
      classifyMakerArtifact("HTML-Writer-Windows-x64-Setup.exe"),
    ).toBeUndefined();
    expect(classifyMakerArtifact("HTML-Writer-Windows-x64-portable.zip")).toBe(
      "zip",
    );
  });

  it.each([
    "__MACOSX/._HTML Writer.app",
    "HTML Writer.app/Contents/Resources/._app.asar",
    "HTML Writer.app/Contents/.DS_Store",
  ])("recognizes forbidden archive path %s", (entry) => {
    expect(containsForbiddenArchivePath(entry)).toBe(true);
  });

  it("validates local metadata without rejecting a large ordinary file payload", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "large-prefix.zip");
    const fileName = "HTML Writer.app/Contents/Resources/app.asar";
    const localPayload = Buffer.alloc(2 * 1024 * 1024, 0x61);
    await writeFile(archive, createStoredZip([
      { centralName: fileName, data: localPayload },
    ]));

    await expect(verifyReleaseZip(archive)).resolves.toEqual([fileName]);
    expect((await stat(archive)).size).toBeGreaterThan(localPayload.length);
  });

  it("accepts Windows-maker separators only after applying ZIP-slip checks", async () => {
    const root = await makeTemporaryDirectory();
    const validArchive = path.join(root, "windows-separators.zip");
    const validEntries = [
      "locales\\",
      "locales\\af.pak",
      "resources\\app.asar",
    ];
    await writeFile(
      validArchive,
      createStoredZip(validEntries.map((centralName) => ({ centralName }))),
    );

    await expect(
      verifyReleaseZip(validArchive, { platform: "win32" }),
    ).resolves.toEqual(validEntries);

    const collisionArchive = path.join(root, "windows-separator-collision.zip");
    await writeFile(
      collisionArchive,
      createStoredZip([
        { centralName: "resources/app.asar" },
        { centralName: "resources\\app.asar" },
      ]),
    );
    await expect(
      verifyReleaseZip(collisionArchive, { platform: "win32" }),
    ).rejects.toThrow(/duplicate archive entry/i);

    for (const [index, centralName] of [
      "..\\outside.txt",
      "safe\\..\\outside.txt",
      "C:\\Windows\\System32\\file",
      "C:relative.txt",
      "\\\\server\\share\\file",
      "\\rooted.txt",
      "safe\\\\repeated.txt",
      ".\\dot.txt",
      "safe\\.\\dot.txt",
      "safe/dir\\mixed.txt",
      "safe\\bad\0name.txt",
      "safe\\CON.txt",
      "safe\\file.txt:stream",
    ].entries()) {
      const archive = path.join(root, `unsafe-windows-separator-${index}.zip`);
      await writeFile(archive, createStoredZip([{ centralName }]));
      await expect(
        verifyReleaseZip(archive, { platform: "win32" }),
      ).rejects.toThrow(/unsafe/i);
    }
  });

  it("rejects duplicate ZIP central-directory entry names", async () => {
    const root = await makeTemporaryDirectory();
    const archive = path.join(root, "duplicate-entry.zip");
    const fileName = "HTML Writer.exe";
    const entry = Buffer.alloc(46 + Buffer.byteLength(fileName));
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(Buffer.byteLength(fileName), 28);
    entry.write(fileName, 46, "utf8");
    const centralDirectory = Buffer.concat([entry, entry]);
    const endOfCentralDirectory = Buffer.alloc(22);
    endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
    endOfCentralDirectory.writeUInt16LE(2, 8);
    endOfCentralDirectory.writeUInt16LE(2, 10);
    endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
    await writeFile(
      archive,
      Buffer.concat([centralDirectory, endOfCentralDirectory]),
    );

    await expect(verifyReleaseZip(archive)).rejects.toThrow(
      /duplicate archive entry.*HTML Writer\.exe/i,
    );
  });

  it("rejects portable case-fold collisions and unsafe ZIP paths", async () => {
    const root = await makeTemporaryDirectory();
    async function writeCentralDirectoryArchive(
      fileName: string,
      entryNames: string[],
    ) {
      const archive = path.join(root, fileName);
      const centralDirectory = Buffer.concat(
        entryNames.map((entryName) => {
          const entry = Buffer.alloc(46 + Buffer.byteLength(entryName));
          entry.writeUInt32LE(0x02014b50, 0);
          entry.writeUInt16LE(Buffer.byteLength(entryName), 28);
          entry.write(entryName, 46, "utf8");
          return entry;
        }),
      );
      const endOfCentralDirectory = Buffer.alloc(22);
      endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
      endOfCentralDirectory.writeUInt16LE(entryNames.length, 8);
      endOfCentralDirectory.writeUInt16LE(entryNames.length, 10);
      endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
      await writeFile(
        archive,
        Buffer.concat([centralDirectory, endOfCentralDirectory]),
      );
      return archive;
    }

    const collision = await writeCentralDirectoryArchive("collision.zip", [
      "resources/app.asar",
      "Resources/app.asar",
    ]);
    await expect(verifyReleaseZip(collision)).rejects.toThrow(
      /duplicate archive entry.*Resources\/app\.asar/i,
    );

    for (const [index, unsafePath] of [
      "../outside.txt",
      "/absolute.txt",
      "C:/absolute.txt",
      "nested\\windows-path.txt",
    ].entries()) {
      const archive = await writeCentralDirectoryArchive(
        `unsafe-${index}.zip`,
        [unsafePath],
      );
      await expect(verifyReleaseZip(archive)).rejects.toThrow(/unsafe ZIP path/i);
    }
  });

  it("rejects Windows extraction aliases without rejecting valid macOS names", async () => {
    const root = await makeTemporaryDirectory();
    async function writeCentralDirectoryArchive(
      fileName: string,
      entryNames: string[],
    ) {
      const archive = path.join(root, fileName);
      const centralDirectory = Buffer.concat(
        entryNames.map((entryName) => {
          const entry = Buffer.alloc(46 + Buffer.byteLength(entryName));
          entry.writeUInt32LE(0x02014b50, 0);
          entry.writeUInt16LE(Buffer.byteLength(entryName), 28);
          entry.write(entryName, 46, "utf8");
          return entry;
        }),
      );
      const endOfCentralDirectory = Buffer.alloc(22);
      endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
      endOfCentralDirectory.writeUInt16LE(entryNames.length, 8);
      endOfCentralDirectory.writeUInt16LE(entryNames.length, 10);
      endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
      await writeFile(
        archive,
        Buffer.concat([centralDirectory, endOfCentralDirectory]),
      );
      return archive;
    }

    const aliases = await writeCentralDirectoryArchive("aliases.zip", [
      "HTML Writer.exe",
      "HTML Writer.exe. ",
    ]);
    await expect(
      verifyReleaseZip(aliases, { platform: "win32" }),
    ).rejects.toThrow(/duplicate archive entry/i);

    for (const [index, entryName] of [
      "nested/notice.txt:replacement",
      "nested/quo<te.txt",
      "nested/CON.txt",
      "nested/trailing. ",
      "nested/COM¹.txt",
      "nested/LPT².txt",
      "nested/CONIN$.txt",
      "nested/CONOUT$.txt",
      "nested/CLOCK$.txt",
    ].entries()) {
      const archive = await writeCentralDirectoryArchive(
        `windows-illegal-${index}.zip`,
        [entryName],
      );
      await expect(
        verifyReleaseZip(archive, { platform: "win32" }),
      ).rejects.toThrow(/unsafe Windows ZIP path/i);
    }

    const macosArchive = path.join(root, "macos-names.zip");
    await writeFile(macosArchive, createStoredZip([
      { centralName: "nested/notice.txt:replacement" },
      { centralName: "nested/CON.txt." },
    ]));
    await expect(
      verifyReleaseZip(macosArchive, { platform: "darwin" }),
    ).resolves.toEqual([
      "nested/notice.txt:replacement",
      "nested/CON.txt.",
    ]);
  });

  it("replaces only the current target output and never carries a stale artifact", async () => {
    const manifest = await loadReleaseManifest();
    const root = await makeTemporaryDirectory();
    const source = path.join(root, "maker-output");
    const destination = path.join(root, "release");
    const fileName = "HTML Writer/resources/app.asar";
    const archive = createStoredZip([{ centralName: fileName }]);
    await writeFile(source, archive);
    await writeFile(path.join(root, "unrelated-output"), "keep me");

    const first = await finalizeReleaseArtifacts({
      manifest,
      targetId: "win32-x64",
      artifacts: [{ kind: "zip", path: source }],
      destinationRoot: destination,
      allowIncomplete: true,
    });
    await writeFile(path.join(destination, "win32-x64", "stale.exe"), "stale");
    const second = await finalizeReleaseArtifacts({
      manifest,
      targetId: "win32-x64",
      artifacts: [{ kind: "zip", path: source }],
      destinationRoot: destination,
      allowIncomplete: true,
    });

    expect(first).toEqual(second);
    await expect(
      readFile(path.join(destination, "win32-x64", "stale.exe")),
    ).rejects.toThrow();
    await expect(readFile(path.join(root, "unrelated-output"), "utf8")).resolves.toBe(
      "keep me",
    );
    await expect(readFile(second[0])).resolves.toEqual(archive);
  });
});

describe("release preflight", () => {
  it("uses only an exact installed Electron Forge version", () => {
    const lockDocument = {
      packages: {
        "node_modules/@electron-forge/cli": { version: "1.2.3" },
      },
    };
    expect(getInstalledElectronForgeVersion(lockDocument)).toBe("1.2.3");

    for (const version of [undefined, "", "^1.2.3", "1.2", "01.2.3"]) {
      lockDocument.packages["node_modules/@electron-forge/cli"].version =
        version as string;
      expect(() => getInstalledElectronForgeVersion(lockDocument)).toThrow(
        /exact installed @electron-forge\/cli version/i,
      );
    }
  });

  it("requires one exact release-version changelog heading", () => {
    expect(
      validateChangelogVersion(
        "# Changes\n\n## 0.2.0-beta.1 — 2026-09-12\n\nReady.\n",
        "0.2.0-beta.1",
      ),
    ).toEqual({ version: "0.2.0-beta.1", line: 3 });
    expect(() =>
      validateChangelogVersion(
        "## 0.2.0-beta.10\n\n## v0.2.0-beta.1\n",
        "0.2.0-beta.1",
      ),
    ).toThrow(/Found 0/i);
    expect(() =>
      validateChangelogVersion(
        "## 0.2.0-beta.1\n\n## 0.2.0-beta.1 — 2026-09-12\n",
        "0.2.0-beta.1",
      ),
    ).toThrow(/Found 2/i);
  });

  it("ignores changelog-looking text inside fenced examples", () => {
    expect(
      validateChangelogVersion(
        "```md\n## 0.2.0-beta.1\n```\n\n## 0.2.0-beta.1\n",
        "0.2.0-beta.1",
      ),
    ).toEqual({ version: "0.2.0-beta.1", line: 5 });
  });

  it("passes the repository changelog through full preflight", async () => {
    await expect(runReleasePreflight()).resolves.toMatchObject({
      version: "0.2.0-beta.1",
      electronForge: "8.0.1",
      changelogLine: expect.any(Number),
    });
  });
});
