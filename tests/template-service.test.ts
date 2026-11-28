import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  copyValidatedTemplatePack,
  TEMPLATE_PACK_LIMITS,
  TemplateService,
  TemplateValidationError,
  validateTemplatePack,
} from "../src/main/template-service";
import type { TemplateManifest } from "../src/shared/contracts";

const roots: string[] = [];
const onePixelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function fixtureRoot(label = "html-writer-template-"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), label));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

interface PackFixtureOptions {
  manifest?: Record<string, unknown>;
  html?: string;
  css?: Record<string, string>;
  files?: Record<string, string | Buffer>;
}

async function writePack(
  directory: string,
  options: PackFixtureOptions = {},
): Promise<TemplateManifest> {
  const manifest = {
    schemaVersion: 1,
    id: "local.fixture",
    name: "Fixture",
    version: "1.0.0",
    entry: "document.html",
    preview: "preview.png",
    styles: ["styles/document.css"],
    ...options.manifest,
  } as unknown as TemplateManifest & Record<string, unknown>;
  await mkdir(path.join(directory, "styles"), { recursive: true });
  await writeFile(path.join(directory, "html-writer-template.json"), JSON.stringify(manifest));
  const fixtureEntry =
    typeof manifest.entry === "string" &&
    !path.isAbsolute(manifest.entry) &&
    !manifest.entry.startsWith("../")
      ? manifest.entry
      : "document.html";
  await mkdir(path.dirname(path.join(directory, fixtureEntry)), { recursive: true });
  await writeFile(
    path.join(directory, fixtureEntry),
    options.html ??
      `<!doctype html><html><head>
        <link rel="stylesheet" href="styles/document.css">
        <title data-html-writer-field="title"></title>
      </head><body><main data-html-writer-content></main></body></html>`,
  );
  await writeFile(path.join(directory, manifest.preview), onePixelPng);
  for (const [relativePath, content] of Object.entries(
    options.css ?? { "styles/document.css": "body { color: #111; }" },
  )) {
    await mkdir(path.dirname(path.join(directory, relativePath)), { recursive: true });
    await writeFile(path.join(directory, relativePath), content);
  }
  for (const [relativePath, content] of Object.entries(options.files ?? {})) {
    await mkdir(path.dirname(path.join(directory, relativePath)), { recursive: true });
    await writeFile(path.join(directory, relativePath), content);
  }
  return manifest;
}

async function createServiceFixture(): Promise<{
  service: TemplateService;
  builtinsRoot: string;
  userTemplatesRoot: string;
}> {
  const root = await fixtureRoot();
  const builtinsRoot = path.join(root, "builtins");
  const userTemplatesRoot = path.join(root, "user-templates");
  await writePack(path.join(builtinsRoot, "plain"), {
    manifest: { id: "builtin.plain", name: "Plain Document" },
  });
  await writePack(path.join(builtinsRoot, "foundry"), {
    manifest: { id: "builtin.foundry", name: "Foundry Document" },
  });
  return {
    service: new TemplateService({ builtinsRoot, userTemplatesRoot }),
    builtinsRoot,
    userTemplatesRoot,
  };
}

describe("validateTemplatePack", () => {
  it("accepts one declarative content slot, portable metadata fields, and contained assets", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "safe-pack");
    await writePack(pack, {
      html: `<!doctype html><html><head>
        <link rel="stylesheet" href="styles/document.css">
        <meta name="description" data-html-writer-field="description">
      </head><body>
        <header><h1 data-html-writer-field="title"></h1></header>
        <article class="document" data-html-writer-content></article>
        <footer><span data-html-writer-field="author"></span><time data-html-writer-field="date"></time></footer>
      </body></html>`,
      css: {
        "styles/document.css": '@import "./print.css"; .document { background: url("../assets/paper.png"); }',
        "styles/print.css": "@media print { body { color: black; } }",
      },
      files: { "assets/paper.png": onePixelPng },
    });

    const validated = await validateTemplatePack(pack);

    expect(validated.manifest).toMatchObject({ id: "local.fixture", schemaVersion: 1 });
    expect(validated.directory).toBe(await import("node:fs/promises").then(({ realpath }) => realpath(pack)));
    expect(validated.files).toEqual(
      expect.arrayContaining([
        "document.html",
        "preview.png",
        "styles/document.css",
        "styles/print.css",
        "assets/paper.png",
      ]),
    );
  });

  it.each([
    ["unsupported schema", { schemaVersion: 2 }, "manifest-unsupported"],
    ["unsafe id", { id: "../escape" }, "manifest-invalid"],
    ["reserved custom id", { id: "builtin.impostor" }, "template-id-reserved"],
    ["absolute entry", { entry: "/tmp/document.html" }, "unsafe-template-path"],
    ["traversing preview", { preview: "../preview.png" }, "unsafe-template-path"],
    ["non-CSS stylesheet", { styles: ["styles/document.js"] }, "manifest-invalid"],
    ["unknown manifest property", { plugin: "helper.js" }, "manifest-invalid"],
  ])("rejects a manifest with %s", async (_label, manifest, code) => {
    const root = await fixtureRoot();
    const pack = path.join(root, "invalid-pack");
    await writePack(pack, { manifest });

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({ code });
  });

  it.each([
    ["a script", "<script src='helper.js'></script>", "unsafe-template-html"],
    ["an event handler", "<p onclick='run()'>Text</p>", "unsafe-template-html"],
    ["a form", "<form><input></form>", "unsafe-template-html"],
    ["a frame", "<iframe src='https://example.com'></iframe>", "unsafe-template-html"],
    ["an object", "<object data='asset.pdf'></object>", "unsafe-template-html"],
    ["an embed", "<embed src='asset.pdf'>", "unsafe-template-html"],
    ["a base element", "<base href='https://example.com/'>", "unsafe-template-html"],
    [
      "a refresh redirect",
      "<meta http-equiv='refresh' content='0;url=https://example.com'>",
      "unsafe-template-html",
    ],
    ["a template helper element", "<template><p>Hidden</p></template>", "unsafe-template-html"],
    ["template-expression syntax", "<p>{{ runHelper() }}</p>", "unsafe-template-syntax"],
    ["a javascript URL", "<a href='javascript:alert(1)'>Unsafe</a>", "unsafe-template-url"],
    ["an insecure remote asset", "<img src='http://example.com/image.png'>", "unsafe-template-url"],
    [
      "a credential-bearing remote asset",
      "<img src='https://user:secret@example.com/image.png'>",
      "unsafe-template-url",
    ],
  ])("rejects HTML containing %s", async (_label, injected, code) => {
    const root = await fixtureRoot();
    const pack = path.join(root, "invalid-html");
    await writePack(pack, {
      html: `<!doctype html><html><head>${injected}</head><body>
        <main data-html-writer-content></main>
      </body></html>`,
    });

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({ code });
  });

  it("requires exactly one content slot and only known metadata fields", async () => {
    const root = await fixtureRoot();
    const noSlot = path.join(root, "no-slot");
    const twoSlots = path.join(root, "two-slots");
    const unknownField = path.join(root, "unknown-field");
    await writePack(noSlot, { html: "<html><body><main></main></body></html>" });
    await writePack(twoSlots, {
      html: "<html><body><main data-html-writer-content></main><aside data-html-writer-content></aside></body></html>",
    });
    await writePack(unknownField, {
      html: "<html><body><h1 data-html-writer-field='subtitle'></h1><main data-html-writer-content></main></body></html>",
    });

    await expect(validateTemplatePack(noSlot)).rejects.toMatchObject({
      code: "content-slot-invalid",
    });
    await expect(validateTemplatePack(twoSlots)).rejects.toMatchObject({
      code: "content-slot-invalid",
    });
    await expect(validateTemplatePack(unknownField)).rejects.toMatchObject({
      code: "metadata-field-invalid",
    });
  });

  it("detects CSS import cycles, escaping paths, absolute paths, and escaping symlinks", async () => {
    const root = await fixtureRoot();
    const cyclePack = path.join(root, "cycle");
    const traversalPack = path.join(root, "traversal");
    const absolutePack = path.join(root, "absolute");
    const symlinkPack = path.join(root, "symlink");
    await writePack(cyclePack, {
      css: {
        "styles/document.css": '@import "./nested.css";',
        "styles/nested.css": '@import "./document.css";',
      },
    });
    await writePack(traversalPack, {
      css: { "styles/document.css": '.page { background: url("../../outside.png"); }' },
    });
    await writePack(absolutePack, {
      css: { "styles/document.css": '.page { background: url("/tmp/outside.png"); }' },
    });
    await writePack(symlinkPack);
    const outside = path.join(root, "outside.css");
    await writeFile(outside, "body { color: red; }");
    await symlink(outside, path.join(symlinkPack, "styles", "escaped.css"));
    await writeFile(
      path.join(symlinkPack, "styles", "document.css"),
      '@import "./escaped.css";',
    );

    await expect(validateTemplatePack(cyclePack)).rejects.toMatchObject({
      code: "css-import-cycle",
    });
    await expect(validateTemplatePack(traversalPack)).rejects.toMatchObject({
      code: "unsafe-template-path",
    });
    await expect(validateTemplatePack(absolutePack)).rejects.toMatchObject({
      code: "unsafe-template-path",
    });
    await expect(validateTemplatePack(symlinkPack)).rejects.toMatchObject({
      code: "template-symlink",
    });
  });

  it("rejects traversal reached through nested imports", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "nested-traversal");
    await writePack(pack, {
      css: {
        "styles/document.css": '@import /* hop */ url("./nested/level.css");',
        "styles/nested/level.css":
          '.page { background: url("../../../outside.png"); }',
      },
    });

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "unsafe-template-path",
      file: "styles/nested/level.css",
    });
  });

  it("ignores commented references but validates spaced media imports", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "comment-aware");
    await writePack(pack, {
      css: {
        "styles/document.css": `
          /* @import "./missing.css"; url("./also-missing.png") */
          @import /* before */ url( /* inside */ "./nested.css" ) print and (min-width: 40rem);
        `,
        "styles/nested.css": "p { color: navy; }",
      },
    });

    await expect(validateTemplatePack(pack)).resolves.toMatchObject({
      manifest: { id: "local.fixture" },
    });
  });

  it("validates style blocks and every CSS file, including files not named by the manifest", async () => {
    const root = await fixtureRoot();
    const inlinePack = path.join(root, "inline-style");
    const extraCssPack = path.join(root, "extra-css");
    await writePack(inlinePack, {
      html: `<!doctype html><html><head>
        <style>.page { background: url("../../outside.png"); }</style>
      </head><body><main data-html-writer-content></main></body></html>`,
    });
    await writePack(extraCssPack, {
      files: {
        "styles/unlisted.css": '.page { background: url("/tmp/outside.png"); }',
      },
    });

    await expect(validateTemplatePack(inlinePack)).rejects.toMatchObject({
      code: "unsafe-template-path",
    });
    await expect(validateTemplatePack(extraCssPack)).rejects.toMatchObject({
      code: "unsafe-template-path",
    });
  });

  it("rejects CSS that could escape an inlined style element", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "style-breakout");
    await writePack(pack, {
      css: {
        "styles/document.css":
          'body { color: black; } </style><script>alert("unsafe")</script>',
      },
    });

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "unsafe-template-syntax",
    });
  });

  it("fails closed on image-set string references that cannot be portably rewritten", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "image-set");
    await writePack(pack, {
      css: {
        "styles/document.css":
          '.hero { background-image: image-set("../assets/paper.png" 1x, "../assets/paper@2x.png" 2x); }',
      },
    });

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "unsafe-template-syntax",
    });
  });

  it("rejects escaped resource tokens and unsupported import modifiers", async () => {
    const root = await fixtureRoot();
    const escaped = path.join(root, "escaped-url");
    const layered = path.join(root, "layered-import");
    await writePack(escaped, {
      css: {
        "styles/document.css":
          'body { background: u\\72l("javascript:alert(1)"); }',
      },
    });
    await writePack(layered, {
      css: {
        "styles/document.css":
          '@import "./nested.css" layer(theme); body { color: black; }',
        "styles/nested.css": "p { color: blue; }",
      },
    });

    await expect(validateTemplatePack(escaped)).rejects.toMatchObject({
      code: "unsafe-template-syntax",
    });
    await expect(validateTemplatePack(layered)).rejects.toMatchObject({
      code: "unsafe-template-syntax",
    });
  });

  it("rejects executable helper files even when the document does not reference them", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "helper-pack");
    await writePack(pack, { files: { "helpers/render.js": "export default () => 'unsafe'" } });

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "template-executable",
    });
  });

  it("rejects packs that exceed the entry-count limit", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "too-many-files");
    await writePack(pack);
    const bulk = path.join(pack, "bulk");
    await mkdir(bulk);
    for (let index = 0; index < TEMPLATE_PACK_LIMITS.maxEntries; index += 1) {
      await writeFile(path.join(bulk, `${index}.bin`), "");
    }

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "template-pack-limit",
      message: expect.stringMatching(/entries/i),
    });
  });

  it("rejects packs that exceed the nesting-depth limit", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "too-deep");
    await writePack(pack);
    let directory = pack;
    for (let depth = 0; depth <= TEMPLATE_PACK_LIMITS.maxDepth; depth += 1) {
      directory = path.join(directory, `level-${depth}`);
      await mkdir(directory);
    }
    await writeFile(path.join(directory, "asset.bin"), "deep");

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "template-pack-limit",
      message: expect.stringMatching(/depth/i),
    });
  });

  it("rejects an oversized individual pack file", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "oversized-file");
    await writePack(pack);
    const oversized = path.join(pack, "oversized.bin");
    await writeFile(oversized, "");
    await truncate(oversized, TEMPLATE_PACK_LIMITS.maxFileBytes + 1);

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "template-pack-limit",
      file: "oversized.bin",
      message: expect.stringMatching(/file.*size/i),
    });
  });

  it("rejects packs whose aggregate bytes exceed the total limit", async () => {
    const root = await fixtureRoot();
    const pack = path.join(root, "oversized-total");
    await writePack(pack);
    const assets = path.join(pack, "assets");
    await mkdir(assets);
    const assetCount =
      Math.floor(TEMPLATE_PACK_LIMITS.maxTotalBytes / TEMPLATE_PACK_LIMITS.maxFileBytes) + 1;
    for (let index = 0; index < assetCount; index += 1) {
      const asset = path.join(assets, `${index}.bin`);
      await writeFile(asset, "");
      await truncate(asset, TEMPLATE_PACK_LIMITS.maxFileBytes);
    }

    await expect(validateTemplatePack(pack)).rejects.toMatchObject({
      code: "template-pack-limit",
      message: expect.stringMatching(/total.*size/i),
    });
  });
});

describe("copyValidatedTemplatePack", () => {
  it("copies only the file list captured by validation", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source");
    const staging = path.join(root, "staging");
    await writePack(source, { files: { "assets/kept.bin": "kept" } });
    const validated = await validateTemplatePack(source);
    await writeFile(path.join(source, "late.bin"), "not validated");

    await copyValidatedTemplatePack(validated, staging);

    await expect(validateTemplatePack(staging)).resolves.toMatchObject({
      manifest: { id: "local.fixture" },
    });
    await expect(readFile(path.join(staging, "assets", "kept.bin"), "utf8")).resolves.toBe(
      "kept",
    );
    await expect(readFile(path.join(staging, "late.bin"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects a validated leaf replaced by a symlink before copy", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source");
    const staging = path.join(root, "staging");
    const asset = path.join(source, "assets", "paper.bin");
    const outside = path.join(root, "outside.bin");
    await writePack(source, { files: { "assets/paper.bin": "safe" } });
    const validated = await validateTemplatePack(source);
    await writeFile(outside, "outside");
    await rm(asset);
    await symlink(outside, asset);

    await expect(copyValidatedTemplatePack(validated, staging)).rejects.toMatchObject({
      code: "template-symlink",
      file: "assets/paper.bin",
    });
  });

  it("rejects an intermediate directory replaced after validation", async () => {
    const root = await fixtureRoot();
    const source = path.join(root, "source");
    const staging = path.join(root, "staging");
    const originalStyles = path.join(root, "validated-styles");
    const outsideStyles = path.join(root, "outside-styles");
    await writePack(source);
    const validated = await validateTemplatePack(source);
    await rename(path.join(source, "styles"), originalStyles);
    await mkdir(outsideStyles);
    await Promise.all([
      writeFile(path.join(outsideStyles, "document.css"), "body { color: red; }"),
      writeFile(path.join(outsideStyles, "print.css"), "body { display: none; }"),
    ]);
    await symlink(
      outsideStyles,
      path.join(source, "styles"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(copyValidatedTemplatePack(validated, staging)).rejects.toMatchObject({
      code: "source-file-invalid",
      file: "styles/document.css",
    });
    await expect(readFile(path.join(staging, "styles", "document.css"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("TemplateService", () => {
  it("loads the shipped Foundry and Plain packs under strict validation", async () => {
    const root = await fixtureRoot();
    const service = new TemplateService({
      builtinsRoot: path.resolve("src/templates/builtin"),
      userTemplatesRoot: path.join(root, "user-templates"),
    });

    await expect(service.listTemplates()).resolves.toEqual([
      expect.objectContaining({ id: "builtin.foundry", name: "Foundry Document" }),
      expect.objectContaining({ id: "builtin.plain", name: "Plain Document" }),
    ]);
  });

  it("lists immutable built-ins first and returns defensive manifest copies", async () => {
    const { service } = await createServiceFixture();

    const first = await service.listTemplates();
    first[0]!.styles.push("mutated.css");
    const second = await service.listTemplates();

    expect(second.map(({ id }) => id)).toEqual(["builtin.foundry", "builtin.plain"]);
    expect(second[0]!.styles).not.toContain("mutated.css");
    const foundry = await service.getTemplate("builtin.foundry");
    expect(foundry.builtin).toBe(true);
    expect(foundry.manifest.name).toBe("Foundry Document");
  });

  it("installs through staging, rejects replacement, and leaves no partial pack on failure", async () => {
    const { service, userTemplatesRoot } = await createServiceFixture();
    const root = await fixtureRoot();
    const source = path.join(root, "source.htmlwriter-template");
    await writePack(source, {
      manifest: { id: "local.editorial", name: "Editorial" },
    });

    const installed = await service.installTemplatePack(source);

    expect(installed).toMatchObject({ id: "local.editorial", name: "Editorial" });
    expect(await readFile(path.join(userTemplatesRoot, "local.editorial", "document.html"), "utf8"))
      .toContain("data-html-writer-content");
    expect((await readdir(userTemplatesRoot)).filter((name) => name.includes(".staging-"))).toEqual([]);
    await expect(service.installTemplatePack(source)).rejects.toMatchObject({
      code: "template-already-installed",
    });

    const invalid = path.join(root, "invalid.htmlwriter-template");
    await writePack(invalid, {
      manifest: { id: "local.invalid" },
      html: "<html><body><script>alert(1)</script><main data-html-writer-content></main></body></html>",
    });
    await expect(service.installTemplatePack(invalid)).rejects.toBeInstanceOf(
      TemplateValidationError,
    );
    await expect(readdir(path.join(userTemplatesRoot, "local.invalid"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await readdir(userTemplatesRoot)).filter((name) => name.includes(".staging-"))).toEqual([]);
  });

  it("creates and installs a semantic pack from selected CSS and assets", async () => {
    const { service, userTemplatesRoot } = await createServiceFixture();
    const sourceRoot = await fixtureRoot();
    const resetCss = path.join(sourceRoot, "reset.css");
    const documentCss = path.join(sourceRoot, "document.css");
    const texture = path.join(sourceRoot, "paper texture.png");
    await writeFile(resetCss, "* { box-sizing: border-box; }");
    await writeFile(
      documentCss,
      '@import "./reset.css"; .story-shell { background-image: url("./paper texture.png"); }',
    );
    await writeFile(texture, onePixelPng);

    const created = await service.createTemplateFromCss({
      name: "Newsroom Proof",
      wrapperClass: "story-shell",
      cssFiles: [documentCss, resetCss],
      assets: [texture],
    });

    expect(created.id).toBe("local.newsroom-proof");
    expect(created.styles).toEqual(["styles/document.css", "styles/reset.css"]);
    const installedRoot = path.join(userTemplatesRoot, created.id);
    const html = await readFile(path.join(installedRoot, "document.html"), "utf8");
    const copiedCss = await readFile(path.join(installedRoot, "styles", "document.css"), "utf8");
    expect(html).toContain('<main class="story-shell" data-html-writer-content>');
    expect(copiedCss).toContain('@import "./reset.css"');
    expect(copiedCss).toContain('url("../assets/paper texture.png")');
    expect(await service.getTemplate(created.id)).toMatchObject({ builtin: false });
    await expect(validateTemplatePack(installedRoot)).resolves.toMatchObject({
      manifest: { id: "local.newsroom-proof" },
    });
  });

  it("uses the shared comment-aware scanner when creating a pack from CSS", async () => {
    const { service, userTemplatesRoot } = await createServiceFixture();
    const sourceRoot = await fixtureRoot();
    const baseCss = path.join(sourceRoot, "base.css");
    const documentCss = path.join(sourceRoot, "document.css");
    const texture = path.join(sourceRoot, "paper.png");
    await writeFile(baseCss, "p { color: navy; }");
    await writeFile(texture, onePixelPng);
    await writeFile(
      documentCss,
      `/* @import "./not-selected.css"; url("./not-selected.png") */
       @import /* a */ url( /* b */ "./base.css" ) print;
       main { background: url( "./paper.png" ); }`,
    );

    const created = await service.createTemplateFromCss({
      name: "Scanner Parity",
      cssFiles: [documentCss, baseCss],
      assets: [texture],
    });
    const copied = await readFile(
      path.join(userTemplatesRoot, created.id, "styles", "document.css"),
      "utf8",
    );

    expect(copied).toContain('/* @import "./not-selected.css"; url("./not-selected.png") */');
    expect(copied).toContain('@import "./base.css" print;');
    expect(copied).toContain('url("../assets/paper.png")');
    await expect(
      validateTemplatePack(path.join(userTemplatesRoot, created.id)),
    ).resolves.toMatchObject({ manifest: { id: created.id } });
  });

  it("validates the optional content-wrapper class", async () => {
    const { service } = await createServiceFixture();
    const root = await fixtureRoot();
    const css = path.join(root, "document.css");
    await writeFile(css, "body { color: black; }");

    await expect(
      service.createTemplateFromCss({
        name: "Unsafe wrapper",
        wrapperClass: 'page" onclick="alert(1)',
        cssFiles: [css],
      }),
    ).rejects.toMatchObject({ code: "wrapper-class-invalid" });
  });
});
