import { randomUUID } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { parse } from "parse5";

import type { TemplateId, TemplateManifest } from "../shared/contracts";
import { isRealPathContained } from "../shared/security";
import {
  CssScanError,
  applyCssReplacements,
  scanCss,
  type CssScanResult,
} from "./css-references";

const MANIFEST_FILENAME = "html-writer-template.json";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_TEXT_FILE_BYTES = 4 * 1024 * 1024;
export const TEMPLATE_PACK_LIMITS = {
  maxDepth: 16,
  maxEntries: 256,
  maxFileBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
} as const;
const TEMPLATE_FIELDS = new Set(["title", "description", "author", "date"]);
const FORBIDDEN_ELEMENTS = new Set([
  "applet",
  "base",
  "button",
  "embed",
  "fieldset",
  "form",
  "frame",
  "frameset",
  "iframe",
  "input",
  "math",
  "object",
  "option",
  "script",
  "select",
  "svg",
  "template",
  "textarea",
]);
const EXECUTABLE_EXTENSIONS = new Set([
  ".app",
  ".bash",
  ".cjs",
  ".class",
  ".command",
  ".dll",
  ".dylib",
  ".exe",
  ".jar",
  ".js",
  ".jsx",
  ".mjs",
  ".node",
  ".php",
  ".pl",
  ".py",
  ".rb",
  ".sh",
  ".so",
  ".svg",
  ".ts",
  ".tsx",
  ".wasm",
  ".zsh",
]);
const RESOURCE_ATTRIBUTES = new Set([
  "cite",
  "data",
  "href",
  "poster",
  "src",
  "xlink:href",
]);
const TEMPLATE_SYNTAX = /{{|}}|{%|%}|<%|%>|\$\{|<\?|<!--#/;
const SIMPLE_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const TEMPLATE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;
const WRAPPER_CLASS_PATTERN = /^-?(?:[A-Za-z_]|[^\0-\x7F])(?:[A-Za-z0-9_-]|[^\0-\x7F])*$/;

const GENERATED_PREVIEW = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

export type TemplateValidationCode =
  | "content-slot-invalid"
  | "css-import-cycle"
  | "manifest-invalid"
  | "manifest-unsupported"
  | "metadata-field-invalid"
  | "source-file-invalid"
  | "template-already-installed"
  | "template-executable"
  | "template-file-missing"
  | "template-html-invalid"
  | "template-id-reserved"
  | "template-not-found"
  | "template-pack-limit"
  | "template-symlink"
  | "unsafe-template-html"
  | "unsafe-template-path"
  | "unsafe-template-syntax"
  | "unsafe-template-url"
  | "unselected-css-resource"
  | "wrapper-class-invalid";

export class TemplateValidationError extends Error {
  readonly code: TemplateValidationCode;
  readonly file?: string;

  constructor(code: TemplateValidationCode, message: string, file?: string) {
    super(message);
    this.name = "TemplateValidationError";
    this.code = code;
    this.file = file;
  }
}

export interface ValidatedTemplatePack {
  directory: string;
  manifest: TemplateManifest;
  files: string[];
  fileIdentities: ReadonlyMap<string, TemplateFileIdentity>;
}

export interface ResolvedTemplatePack extends ValidatedTemplatePack {
  builtin: boolean;
}

export interface TemplateServiceOptions {
  builtinsRoot: string;
  userTemplatesRoot: string;
}

export interface CreateTemplateFromCssOptions {
  name: string;
  cssFiles: string[];
  assets?: string[];
  wrapperClass?: string;
}

interface ValidateOptions {
  allowBuiltinId?: boolean;
}

interface PackCollectionState {
  entries: number;
  files: string[];
  totalBytes: number;
}

export interface TemplateFileIdentity {
  dev: bigint;
  ino: bigint;
  mode: bigint;
  nlink: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface HtmlNode {
  nodeName: string;
  tagName?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: HtmlNode[];
  content?: HtmlNode;
  value?: string;
}

interface LocalReference {
  kind: "local";
  relativePath: string;
  suffix: string;
}

interface RemoteReference {
  kind: "remote";
  value: string;
}

interface EmptyReference {
  kind: "empty";
  value: string;
}

type ParsedReference = LocalReference | RemoteReference | EmptyReference;

function error(
  code: TemplateValidationCode,
  message: string,
  file?: string,
): TemplateValidationError {
  return new TemplateValidationError(code, message, file);
}

export function cloneTemplateManifest(
  manifest: TemplateManifest,
): TemplateManifest {
  return {
    ...manifest,
    styles: [...manifest.styles],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertManifestPath(value: string, label: string): string {
  if (
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  ) {
    throw error("unsafe-template-path", `${label} must be a pack-relative path.`, value);
  }
  const normalized = path.posix.normalize(value);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized !== value
  ) {
    throw error("unsafe-template-path", `${label} contains an unsafe path.`, value);
  }
  return normalized;
}

function parseManifest(value: unknown, allowBuiltinId: boolean): TemplateManifest {
  if (!isRecord(value)) {
    throw error("manifest-invalid", "The template manifest must be a JSON object.");
  }
  const allowedKeys = new Set([
    "schemaVersion",
    "id",
    "name",
    "version",
    "description",
    "entry",
    "preview",
    "styles",
  ]);
  const unknownKey = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unknownKey) {
    throw error("manifest-invalid", `Unknown template manifest property: ${unknownKey}.`);
  }
  if (value.schemaVersion !== 1) {
    throw error(
      typeof value.schemaVersion === "number" ? "manifest-unsupported" : "manifest-invalid",
      "Only template schema version 1 is supported.",
    );
  }
  if (
    typeof value.id !== "string" ||
    !TEMPLATE_ID_PATTERN.test(value.id) ||
    value.id.length > 128
  ) {
    throw error("manifest-invalid", "The template id is invalid.");
  }
  if (value.id.startsWith("builtin.") && !allowBuiltinId) {
    throw error("template-id-reserved", "Template ids beginning with builtin. are reserved.");
  }
  if (
    typeof value.name !== "string" ||
    value.name.trim() !== value.name ||
    value.name.length < 1 ||
    value.name.length > 120
  ) {
    throw error("manifest-invalid", "The template name is invalid.");
  }
  if (typeof value.version !== "string" || !SIMPLE_SEMVER.test(value.version)) {
    throw error("manifest-invalid", "The template version must be semantic version text.");
  }
  if (
    value.description !== undefined &&
    (typeof value.description !== "string" || value.description.length > 500)
  ) {
    throw error("manifest-invalid", "The template description is invalid.");
  }
  if (
    typeof value.entry !== "string" ||
    !/\.html?$/i.test(value.entry)
  ) {
    throw error("manifest-invalid", "The template entry must be an HTML file.");
  }
  if (
    typeof value.preview !== "string" ||
    !/\.(?:png|jpe?g|webp)$/i.test(value.preview)
  ) {
    throw error("manifest-invalid", "The template preview must be a passive raster image.");
  }
  if (
    !Array.isArray(value.styles) ||
    value.styles.length < 1 ||
    value.styles.some(
      (style) => typeof style !== "string" || !/\.css$/i.test(style),
    ) ||
    new Set(value.styles).size !== value.styles.length
  ) {
    throw error("manifest-invalid", "Template styles must be a non-empty list of unique CSS files.");
  }

  return {
    schemaVersion: 1,
    id: value.id,
    name: value.name,
    version: value.version,
    ...(value.description === undefined ? {} : { description: value.description }),
    entry: assertManifestPath(value.entry, "entry"),
    preview: assertManifestPath(value.preview, "preview"),
    styles: value.styles.map((style) => assertManifestPath(style as string, "style")),
  };
}

async function readBoundedText(filePath: string, maximumBytes = MAX_TEXT_FILE_BYTES): Promise<string> {
  const metadata = await stat(filePath);
  if (!metadata.isFile() || metadata.size > maximumBytes) {
    throw error(
      "source-file-invalid",
      `Template text file must be a regular file no larger than ${maximumBytes} bytes.`,
      filePath,
    );
  }
  return readFile(filePath, "utf8");
}

async function collectPackFiles(
  root: string,
  current = root,
  depth = 0,
  state: PackCollectionState = { entries: 0, files: [], totalBytes: 0 },
): Promise<string[]> {
  const directory = await opendir(current);
  for await (const entry of directory) {
    const absolutePath = path.join(current, entry.name);
    const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
    state.entries += 1;
    if (state.entries > TEMPLATE_PACK_LIMITS.maxEntries) {
      throw error(
        "template-pack-limit",
        `Template packs may contain at most ${TEMPLATE_PACK_LIMITS.maxEntries} entries.`,
        relativePath,
      );
    }
    const metadata = await lstat(absolutePath);
    if (metadata.isSymbolicLink()) {
      throw error(
        "template-symlink",
        "Template packs cannot contain symbolic links.",
        relativePath,
      );
    }
    if (metadata.isDirectory()) {
      const nextDepth = depth + 1;
      if (nextDepth > TEMPLATE_PACK_LIMITS.maxDepth) {
        throw error(
          "template-pack-limit",
          `Template pack depth may not exceed ${TEMPLATE_PACK_LIMITS.maxDepth} directories.`,
          relativePath,
        );
      }
      await collectPackFiles(root, absolutePath, nextDepth, state);
      continue;
    }
    if (!metadata.isFile()) {
      throw error(
        "source-file-invalid",
        "Template packs may contain only directories and regular files.",
        relativePath,
      );
    }
    state.totalBytes = assertPackByteLimits(
      relativePath,
      metadata.size,
      state.totalBytes,
    );
    state.files.push(relativePath);
  }
  return state.files;
}

function fileSizeLimitError(relativePath: string): TemplateValidationError {
  return error(
    "template-pack-limit",
    `Template file size may not exceed ${TEMPLATE_PACK_LIMITS.maxFileBytes} bytes.`,
    relativePath,
  );
}

function totalSizeLimitError(relativePath: string): TemplateValidationError {
  return error(
    "template-pack-limit",
    `Template pack total size may not exceed ${TEMPLATE_PACK_LIMITS.maxTotalBytes} bytes.`,
    relativePath,
  );
}

function assertPackByteLimits(
  relativePath: string,
  fileBytes: number,
  currentTotalBytes: number,
): number {
  if (
    !Number.isSafeInteger(fileBytes) ||
    fileBytes < 0 ||
    fileBytes > TEMPLATE_PACK_LIMITS.maxFileBytes
  ) {
    throw fileSizeLimitError(relativePath);
  }
  const nextTotalBytes = currentTotalBytes + fileBytes;
  if (
    !Number.isSafeInteger(nextTotalBytes) ||
    nextTotalBytes > TEMPLATE_PACK_LIMITS.maxTotalBytes
  ) {
    throw totalSizeLimitError(relativePath);
  }
  return nextTotalBytes;
}

async function assertPackFile(
  rootRealPath: string,
  relativePath: string,
): Promise<string> {
  const normalized = assertManifestPath(relativePath, "template reference");
  const absolutePath = path.resolve(rootRealPath, ...normalized.split("/"));
  if (!isRealPathContained(rootRealPath, absolutePath)) {
    throw error("unsafe-template-path", "Template reference escapes the pack.", relativePath);
  }
  let metadata;
  try {
    metadata = await lstat(absolutePath);
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") {
      throw error("template-file-missing", "A referenced template file is missing.", relativePath);
    }
    throw caught;
  }
  if (metadata.isSymbolicLink()) {
    throw error("template-symlink", "Template references cannot use symbolic links.", relativePath);
  }
  if (!metadata.isFile()) {
    throw error("template-file-missing", "A template reference is not a regular file.", relativePath);
  }
  const resolved = await realpath(absolutePath);
  if (!isRealPathContained(rootRealPath, resolved)) {
    throw error("unsafe-template-path", "Template reference escapes the pack.", relativePath);
  }
  return resolved;
}

function separateReferenceSuffix(value: string): { pathPart: string; suffix: string } {
  const marker = value.search(/[?#]/);
  return marker === -1
    ? { pathPart: value, suffix: "" }
    : { pathPart: value.slice(0, marker), suffix: value.slice(marker) };
}

function assertRemoteReference(value: string, scheme: string, source: string): void {
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol.toLowerCase() !== `${scheme}:` ||
      ((scheme === "http" || scheme === "https") &&
        (parsed.hostname.length === 0 ||
          parsed.username.length > 0 ||
          parsed.password.length > 0))
    ) {
      throw new Error("unsafe remote URL");
    }
  } catch {
    throw error(
      "unsafe-template-url",
      "Remote template URLs must be well-formed and credential-free.",
      source,
    );
  }
}

function parseReference(
  value: string,
  fromRelativePath: string,
  purpose: "link" | "resource",
): ParsedReference {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return { kind: "empty", value: trimmed };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed) || trimmed.startsWith("//")) {
    throw error("unsafe-template-url", "Template URL is unsafe.", fromRelativePath);
  }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme) {
    if (scheme === "https") {
      assertRemoteReference(trimmed, scheme, fromRelativePath);
      return { kind: "remote", value: trimmed };
    }
    if (purpose === "link" && (scheme === "http" || scheme === "mailto" || scheme === "tel")) {
      assertRemoteReference(trimmed, scheme, fromRelativePath);
      return { kind: "remote", value: trimmed };
    }
    throw error("unsafe-template-url", `Template URL scheme ${scheme}: is not allowed.`, fromRelativePath);
  }

  const { pathPart: encodedPath, suffix } = separateReferenceSuffix(trimmed);
  let pathPart: string;
  try {
    pathPart = decodeURIComponent(encodedPath);
  } catch {
    throw error("unsafe-template-url", "Template URL contains invalid escaping.", fromRelativePath);
  }
  if (
    pathPart.length === 0 ||
    pathPart.includes("\0") ||
    pathPart.includes("\\") ||
    path.posix.isAbsolute(pathPart) ||
    path.win32.isAbsolute(pathPart)
  ) {
    throw error("unsafe-template-path", "Template URL must be pack-relative.", fromRelativePath);
  }
  const baseDirectory = path.posix.dirname(fromRelativePath);
  const relativePath = path.posix.normalize(path.posix.join(baseDirectory, pathPart));
  if (relativePath === ".." || relativePath.startsWith("../") || path.posix.isAbsolute(relativePath)) {
    throw error("unsafe-template-path", "Template URL escapes the pack.", fromRelativePath);
  }
  return { kind: "local", relativePath, suffix };
}

function extractSrcsetUrls(value: string): string[] {
  return value
    .split(",")
    .map((candidate) => candidate.trim().split(/\s+/, 1)[0] ?? "")
    .filter(Boolean);
}

function scanTemplateCss(
  css: string,
  source: string,
  allowImports = true,
): CssScanResult {
  try {
    return scanCss(css, { allowImports });
  } catch (caught) {
    if (caught instanceof CssScanError) {
      throw error(
        "unsafe-template-syntax",
        `Template CSS is malformed or unsupported: ${caught.message}`,
        source,
      );
    }
    throw caught;
  }
}

async function validateCssGraph(
  rootRealPath: string,
  roots: Iterable<string>,
): Promise<void> {
  const visiting = new Set<string>();
  const complete = new Set<string>();

  const visit = async (relativePath: string): Promise<void> => {
    if (visiting.has(relativePath)) {
      throw error("css-import-cycle", "Template CSS contains an import cycle.", relativePath);
    }
    if (complete.has(relativePath)) {
      return;
    }
    if (!/\.css$/i.test(relativePath)) {
      throw error("manifest-invalid", "CSS imports must reference CSS files.", relativePath);
    }
    visiting.add(relativePath);
    const absolutePath = await assertPackFile(rootRealPath, relativePath);
    const css = await readBoundedText(absolutePath);
    const scanned = scanTemplateCss(css, relativePath);
    for (const value of [
      ...scanned.imports.map((reference) => reference.value),
      ...scanned.urls.map((reference) => reference.value),
    ]) {
      const reference = parseReference(value, relativePath, "resource");
      if (reference.kind === "local") {
        await assertPackFile(rootRealPath, reference.relativePath);
      }
    }
    for (const { value } of scanned.imports) {
      const reference = parseReference(value, relativePath, "resource");
      if (reference.kind === "local") {
        await visit(reference.relativePath);
      }
    }
    visiting.delete(relativePath);
    complete.add(relativePath);
  };

  for (const root of roots) {
    await visit(root);
  }
}

async function validateHtml(
  rootRealPath: string,
  manifest: TemplateManifest,
): Promise<string[]> {
  const entryPath = await assertPackFile(rootRealPath, manifest.entry);
  const html = await readBoundedText(entryPath);
  if (TEMPLATE_SYNTAX.test(html)) {
    throw error(
      "unsafe-template-syntax",
      "Template HTML contains executable or helper syntax.",
      manifest.entry,
    );
  }
  const parseErrors: Array<{ code: string }> = [];
  const document = parse(html, {
    onParseError(parseError) {
      parseErrors.push(parseError);
    },
  }) as unknown as HtmlNode;
  const significantParseError = parseErrors.find(({ code }) => code !== "missing-doctype");
  if (significantParseError) {
    throw error(
      "template-html-invalid",
      `Template HTML is malformed (${significantParseError.code}).`,
      manifest.entry,
    );
  }

  let contentSlots = 0;
  const stylesheetReferences = new Set<string>();
  const inlineStyles: string[] = [];
  const styleBlocks: string[] = [];

  const walk = async (node: HtmlNode): Promise<void> => {
    const tagName = node.tagName?.toLowerCase();
    if (tagName && FORBIDDEN_ELEMENTS.has(tagName)) {
      throw error(
        "unsafe-template-html",
        `Template element <${tagName}> is not allowed.`,
        manifest.entry,
      );
    }
    const attributes = new Map(
      (node.attrs ?? []).map((attribute) => [attribute.name.toLowerCase(), attribute.value]),
    );
    if (
      tagName === "meta" &&
      attributes.get("http-equiv")?.trim().toLowerCase() === "refresh"
    ) {
      throw error(
        "unsafe-template-html",
        "Template refresh redirects are not allowed.",
        manifest.entry,
      );
    }
    if (tagName === "link") {
      const rel = attributes.get("rel")?.trim().toLowerCase();
      if (rel !== "stylesheet") {
        throw error(
          "unsafe-template-html",
          "Only stylesheet link elements are allowed in templates.",
          manifest.entry,
        );
      }
    }
    if (tagName === "style") {
      styleBlocks.push(
        (node.childNodes ?? [])
          .filter((child) => child.nodeName === "#text")
          .map((child) => child.value ?? "")
          .join(""),
      );
    }

    for (const [name, value] of attributes) {
      if (name.startsWith("on") || name === "srcdoc") {
        throw error(
          "unsafe-template-html",
          `Template attribute ${name} is not allowed.`,
          manifest.entry,
        );
      }
      if (name === "data-html-writer-content") {
        if (value !== "") {
          throw error(
            "content-slot-invalid",
            "The content slot attribute cannot have a value.",
            manifest.entry,
          );
        }
        contentSlots += 1;
      } else if (name === "data-html-writer-field") {
        if (!TEMPLATE_FIELDS.has(value)) {
          throw error(
            "metadata-field-invalid",
            `Unknown template metadata field: ${value || "(empty)"}.`,
            manifest.entry,
          );
        }
      } else if (name.startsWith("data-html-writer-")) {
        throw error(
          "unsafe-template-html",
          `Unknown reserved template attribute: ${name}.`,
          manifest.entry,
        );
      }
      if (name === "style") {
        scanTemplateCss(value, manifest.entry, false);
        inlineStyles.push(value);
      }
      if (name === "srcset") {
        for (const url of extractSrcsetUrls(value)) {
          const reference = parseReference(url, manifest.entry, "resource");
          if (reference.kind === "local") {
            await assertPackFile(rootRealPath, reference.relativePath);
          }
        }
      } else if (RESOURCE_ATTRIBUTES.has(name)) {
        const purpose = tagName === "a" && name === "href" ? "link" : "resource";
        const reference = parseReference(value, manifest.entry, purpose);
        if (reference.kind === "local") {
          await assertPackFile(rootRealPath, reference.relativePath);
          if (tagName === "link" && name === "href") {
            stylesheetReferences.add(reference.relativePath);
          }
        }
      }
    }

    for (const child of node.childNodes ?? []) {
      await walk(child);
    }
    if (node.content) {
      await walk(node.content);
    }
  };

  await walk(document);
  if (contentSlots !== 1) {
    throw error(
      "content-slot-invalid",
      "Template HTML must contain exactly one data-html-writer-content element.",
      manifest.entry,
    );
  }
  for (const style of inlineStyles) {
    for (const { value } of scanTemplateCss(style, manifest.entry, false).urls) {
      const reference = parseReference(value, manifest.entry, "resource");
      if (reference.kind === "local") {
        await assertPackFile(rootRealPath, reference.relativePath);
      }
    }
  }
  for (const style of styleBlocks) {
    const scanned = scanTemplateCss(style, manifest.entry);
    for (const value of [
      ...scanned.imports.map((reference) => reference.value),
      ...scanned.urls.map((reference) => reference.value),
    ]) {
      const reference = parseReference(value, manifest.entry, "resource");
      if (reference.kind === "local") {
        await assertPackFile(rootRealPath, reference.relativePath);
      }
    }
    for (const { value } of scanned.imports) {
      const reference = parseReference(value, manifest.entry, "resource");
      if (reference.kind === "local") {
        stylesheetReferences.add(reference.relativePath);
      }
    }
  }
  return [...stylesheetReferences];
}

export async function validateTemplatePack(
  directory: string,
  options: ValidateOptions = {},
): Promise<ValidatedTemplatePack> {
  let rootRealPath: string;
  try {
    rootRealPath = await realpath(directory);
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") {
      throw error("template-file-missing", "The template pack does not exist.", directory);
    }
    throw caught;
  }
  if (!(await stat(rootRealPath)).isDirectory()) {
    throw error("source-file-invalid", "The template pack must be a directory.", directory);
  }

  const files = (await collectPackFiles(rootRealPath)).sort();
  if (!files.includes(MANIFEST_FILENAME)) {
    throw error("template-file-missing", `Template pack is missing ${MANIFEST_FILENAME}.`);
  }
  for (const relativePath of files) {
    const extension = path.posix.extname(relativePath).toLowerCase();
    if (EXECUTABLE_EXTENSIONS.has(extension)) {
      throw error(
        "template-executable",
        "Template packs cannot contain executable or active files.",
        relativePath,
      );
    }
  }

  const manifestPath = path.join(rootRealPath, MANIFEST_FILENAME);
  const manifestText = await readBoundedText(manifestPath, MAX_MANIFEST_BYTES);
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestText);
  } catch {
    throw error("manifest-invalid", "The template manifest is not valid JSON.");
  }
  const manifest = parseManifest(manifestJson, options.allowBuiltinId === true);
  for (const relativePath of files) {
    const extension = path.posix.extname(relativePath).toLowerCase();
    if ((extension === ".html" || extension === ".htm") && relativePath !== manifest.entry) {
      throw error(
        "template-executable",
        "A template pack may contain only its declared HTML entry.",
        relativePath,
      );
    }
  }
  await Promise.all([
    assertPackFile(rootRealPath, manifest.entry),
    assertPackFile(rootRealPath, manifest.preview),
    ...manifest.styles.map((style) => assertPackFile(rootRealPath, style)),
  ]);
  const linkedStyles = await validateHtml(rootRealPath, manifest);
  await validateCssGraph(
    rootRealPath,
    new Set([
      ...manifest.styles,
      ...linkedStyles,
      ...files.filter((relativePath) => /\.css$/i.test(relativePath)),
    ]),
  );
  const fileIdentities = new Map<string, TemplateFileIdentity>();
  let capturedBytes = 0;
  for (const relativePath of files) {
    const captured = await readValidatedPackFile(
      path.resolve(rootRealPath, ...relativePath.split("/")),
      relativePath,
      capturedBytes,
      undefined,
      rootRealPath,
    );
    capturedBytes = captured.totalBytes;
    fileIdentities.set(relativePath, captured.identity);
  }

  return {
    directory: rootRealPath,
    manifest: cloneTemplateManifest(manifest),
    files,
    fileIdentities,
  };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw caught;
  }
}

function assertDescriptorByteLimits(
  relativePath: string,
  fileBytes: bigint,
  currentTotalBytes: number,
): void {
  if (
    fileBytes < 0n ||
    fileBytes > BigInt(TEMPLATE_PACK_LIMITS.maxFileBytes)
  ) {
    throw fileSizeLimitError(relativePath);
  }
  assertPackByteLimits(relativePath, Number(fileBytes), currentTotalBytes);
}

function templateFileIdentity(metadata: BigIntStats): TemplateFileIdentity {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    mode: metadata.mode,
    nlink: metadata.nlink,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
    ctimeNs: metadata.ctimeNs,
  };
}

function identitiesMatch(
  left: TemplateFileIdentity,
  right: TemplateFileIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function readValidatedPackFile(
  sourcePath: string,
  relativePath: string,
  currentTotalBytes: number,
  expectedIdentity?: TemplateFileIdentity,
  expectedRoot?: string,
): Promise<{
  bytes: Buffer;
  identity: TemplateFileIdentity;
  mode: number;
  totalBytes: number;
}> {
  let sourceHandle;
  try {
    // Windows does not enforce O_NOFOLLOW on open(), so check lstat() first
    // and rely on the post-open identity + lstat() checks below for TOCTOU.
    const preOpenMetadata = await lstat(sourcePath, { bigint: true });
    if (preOpenMetadata.isSymbolicLink()) {
      throw error(
        "template-symlink",
        "A validated template file was replaced by a symbolic link.",
        relativePath,
      );
    }
    const openFlags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    sourceHandle = await open(sourcePath, openFlags);
  } catch (caught) {
    if (caught instanceof TemplateValidationError) {
      throw caught;
    }
    const code = (caught as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") {
      throw error(
        "template-symlink",
        "A validated template file was replaced by a symbolic link.",
        relativePath,
      );
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw error(
        "source-file-invalid",
        "A validated template file changed before installation.",
        relativePath,
      );
    }
    throw caught;
  }

  try {
    const before = await sourceHandle.stat({ bigint: true });
    if (!before.isFile()) {
      throw error(
        "source-file-invalid",
        "Validated template entries must remain regular files during installation.",
        relativePath,
      );
    }
    const beforeIdentity = templateFileIdentity(before);
    if (expectedIdentity && !identitiesMatch(beforeIdentity, expectedIdentity)) {
      throw error(
        "source-file-invalid",
        "A validated template file changed before installation.",
        relativePath,
      );
    }
    if (expectedRoot) {
      const resolvedPath = await realpath(sourcePath);
      if (!isRealPathContained(expectedRoot, resolvedPath)) {
        throw error(
          "unsafe-template-path",
          "A template file resolved outside its validated pack.",
          relativePath,
        );
      }
      const pathMetadata = await lstat(sourcePath, { bigint: true });
      if (
        !pathMetadata.isFile() ||
        !identitiesMatch(beforeIdentity, templateFileIdentity(pathMetadata))
      ) {
        throw error(
          "source-file-invalid",
          "A template path changed while it was being validated.",
          relativePath,
        );
      }
    }
    assertDescriptorByteLimits(relativePath, before.size, currentTotalBytes);
    const expectedBytes = Number(before.size);

    const buffer = Buffer.allocUnsafe(expectedBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.byteLength) {
      const result = await sourceHandle.read(
        buffer,
        bytesRead,
        buffer.byteLength - bytesRead,
        null,
      );
      if (result.bytesRead === 0) {
        break;
      }
      bytesRead += result.bytesRead;
    }

    const after = await sourceHandle.stat({ bigint: true });
    assertDescriptorByteLimits(relativePath, after.size, currentTotalBytes);
    const totalBytes = assertPackByteLimits(
      relativePath,
      bytesRead,
      currentTotalBytes,
    );
    const afterIdentity = templateFileIdentity(after);
    if (
      !identitiesMatch(beforeIdentity, afterIdentity) ||
      BigInt(bytesRead) !== after.size
    ) {
      throw error(
        "source-file-invalid",
        "A validated template file changed during installation.",
        relativePath,
      );
    }

    return {
      bytes: buffer.subarray(0, bytesRead),
      identity: afterIdentity,
      mode: Number(before.mode & 0o666n),
      totalBytes,
    };
  } finally {
    await sourceHandle.close();
  }
}

async function readSelectedTemplateSource(
  sourcePath: string,
  maximumBytes = TEMPLATE_PACK_LIMITS.maxFileBytes,
): Promise<{ bytes: Buffer; mode: number }> {
  const source = await readValidatedPackFile(sourcePath, sourcePath, 0);
  if (source.bytes.byteLength > maximumBytes) {
    throw error(
      "source-file-invalid",
      `Selected template source must be no larger than ${maximumBytes} bytes.`,
      sourcePath,
    );
  }
  return {
    bytes: source.bytes,
    mode: source.mode,
  };
}

export async function copyValidatedTemplatePack(
  source: ValidatedTemplatePack,
  destination: string,
): Promise<void> {
  const files = [...source.files].sort();
  const destinationRoot = path.resolve(destination);
  if (files.length > TEMPLATE_PACK_LIMITS.maxEntries) {
    throw error(
      "template-pack-limit",
      `Template packs may contain at most ${TEMPLATE_PACK_LIMITS.maxEntries} entries.`,
    );
  }

  await mkdir(destinationRoot, { recursive: false });
  let totalBytes = 0;
  for (const listedPath of files) {
    const relativePath = assertManifestPath(listedPath, "validated template file");
    const sourcePath = path.resolve(source.directory, ...relativePath.split("/"));
    if (!isRealPathContained(source.directory, sourcePath)) {
      throw error(
        "unsafe-template-path",
        "A validated template file escapes the pack.",
        relativePath,
      );
    }
    const destinationPath = path.resolve(destinationRoot, ...relativePath.split("/"));
    if (!isRealPathContained(destinationRoot, destinationPath)) {
      throw error(
        "unsafe-template-path",
        "A validated template destination escapes the staging directory.",
        relativePath,
      );
    }

    const expectedIdentity = source.fileIdentities.get(relativePath);
    if (!expectedIdentity) {
      throw error(
        "source-file-invalid",
        "The validated template snapshot is incomplete.",
        relativePath,
      );
    }
    const copied = await readValidatedPackFile(
      sourcePath,
      relativePath,
      totalBytes,
      expectedIdentity,
    );
    totalBytes = copied.totalBytes;
    await mkdir(path.dirname(destinationPath), { recursive: true });
    await writeFile(destinationPath, copied.bytes, {
      flag: "wx",
      mode: copied.mode,
    });
  }
}

function templateIdFromName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replaceAll(/\p{Mark}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 96);
  return `local.${slug || "template"}`;
}

function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function cssEscapeString(value: string): string {
  return value
    .replaceAll("\\", "%5C")
    .replaceAll('"', "%22")
    .replaceAll("\n", "%0A")
    .replaceAll("\r", "%0D")
    .replaceAll("\f", "%0C");
}

function packRelativeFrom(from: string, to: string): string {
  const relative = path.posix.relative(path.posix.dirname(from), to);
  return relative.startsWith(".") ? relative : `./${relative}`;
}

async function selectedRegularFile(sourcePath: string, expectedExtension?: string): Promise<string> {
  let metadata;
  try {
    metadata = await lstat(sourcePath);
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "ENOENT") {
      throw error("source-file-invalid", "A selected source file does not exist.", sourcePath);
    }
    throw caught;
  }
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw error("source-file-invalid", "Selected template sources must be regular files.", sourcePath);
  }
  if (expectedExtension && path.extname(sourcePath).toLowerCase() !== expectedExtension) {
    throw error("source-file-invalid", `Selected source must be a ${expectedExtension} file.`, sourcePath);
  }
  const resolved = await realpath(sourcePath);
  if (EXECUTABLE_EXTENSIONS.has(path.extname(resolved).toLowerCase())) {
    throw error("template-executable", "Executable files cannot be template assets.", sourcePath);
  }
  return resolved;
}

function allocateNames(paths: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const sourcePath of paths) {
    const parsed = path.parse(sourcePath);
    let candidate = parsed.base;
    let sequence = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${parsed.name}-${sequence}${parsed.ext}`;
      sequence += 1;
    }
    used.add(candidate.toLowerCase());
    result.set(sourcePath, candidate);
  }
  return result;
}

function generatedDocumentHtml(styles: string[], wrapperClass?: string): string {
  const links = styles
    .map((style) => `    <link rel="stylesheet" href="${htmlEscape(style)}">`)
    .join("\n");
  const classAttribute = wrapperClass ? ` class="${htmlEscape(wrapperClass)}"` : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title data-html-writer-field="title"></title>
    <meta name="description" data-html-writer-field="description">
    <meta name="author" data-html-writer-field="author">
${links}
  </head>
  <body>
    <header>
      <h1 data-html-writer-field="title"></h1>
      <p data-html-writer-field="description"></p>
      <p>
        <span data-html-writer-field="author"></span>
        <time data-html-writer-field="date"></time>
      </p>
    </header>
    <main${classAttribute} data-html-writer-content></main>
  </body>
</html>
`;
}

export class TemplateService {
  private readonly builtinsRoot: string;
  private readonly userTemplatesRoot: string;

  constructor({ builtinsRoot, userTemplatesRoot }: TemplateServiceOptions) {
    this.builtinsRoot = path.resolve(builtinsRoot);
    this.userTemplatesRoot = path.resolve(userTemplatesRoot);
  }

  private async builtinPacks(): Promise<ResolvedTemplatePack[]> {
    const entries = await readdir(this.builtinsRoot, { withFileTypes: true });
    const packs: ResolvedTemplatePack[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const validated = await validateTemplatePack(path.join(this.builtinsRoot, entry.name), {
        allowBuiltinId: true,
      });
      if (!validated.manifest.id.startsWith("builtin.")) {
        throw error(
          "manifest-invalid",
          "Every pack in the built-in template directory must use a builtin. id.",
          validated.directory,
        );
      }
      packs.push({ ...validated, builtin: true });
    }
    const ids = new Set(packs.map(({ manifest }) => manifest.id));
    if (!ids.has("builtin.foundry") || !ids.has("builtin.plain")) {
      throw error(
        "template-file-missing",
        "The Foundry Document and Plain Document built-in templates are required.",
        this.builtinsRoot,
      );
    }
    return packs.sort((left, right) => left.manifest.id.localeCompare(right.manifest.id));
  }

  private async customPacks(): Promise<ResolvedTemplatePack[]> {
    await mkdir(this.userTemplatesRoot, { recursive: true });
    const entries = await readdir(this.userTemplatesRoot, { withFileTypes: true });
    const packs: ResolvedTemplatePack[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".staging-")) {
        continue;
      }
      try {
        const validated = await validateTemplatePack(
          path.join(this.userTemplatesRoot, entry.name),
        );
        if (validated.manifest.id !== entry.name) {
          continue;
        }
        packs.push({ ...validated, builtin: false });
      } catch (caught) {
        if (!(caught instanceof TemplateValidationError)) {
          throw caught;
        }
        // A pack may have been modified outside HTML Writer after installation.
        // Invalid packs stay quarantined on disk and are not exposed to renderers.
      }
    }
    return packs.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
  }

  async listTemplates(): Promise<TemplateManifest[]> {
    const [builtins, custom] = await Promise.all([
      this.builtinPacks(),
      this.customPacks(),
    ]);
    return [...builtins, ...custom].map(({ manifest }) =>
      cloneTemplateManifest(manifest),
    );
  }

  async getTemplate(id: TemplateId): Promise<ResolvedTemplatePack> {
    const [builtins, custom] = await Promise.all([
      this.builtinPacks(),
      this.customPacks(),
    ]);
    const pack = [...builtins, ...custom].find(({ manifest }) => manifest.id === id);
    if (!pack) {
      throw error("template-not-found", `Template ${id} is not installed.`);
    }
    return {
      ...pack,
      manifest: cloneTemplateManifest(pack.manifest),
      files: [...pack.files],
      fileIdentities: new Map(pack.fileIdentities),
    };
  }

  async installTemplatePack(sourceDirectory: string): Promise<TemplateManifest> {
    const source = await validateTemplatePack(sourceDirectory);
    await mkdir(this.userTemplatesRoot, { recursive: true });
    const destination = path.join(this.userTemplatesRoot, source.manifest.id);
    if (await pathExists(destination)) {
      throw error(
        "template-already-installed",
        `Template ${source.manifest.id} is already installed.`,
        destination,
      );
    }
    const staging = path.join(
      this.userTemplatesRoot,
      `.staging-${source.manifest.id}-${randomUUID()}`,
    );
    try {
      await copyValidatedTemplatePack(source, staging);
      const staged = await validateTemplatePack(staging);
      if (staged.manifest.id !== source.manifest.id) {
        throw error("manifest-invalid", "The staged template id changed during installation.");
      }
      if (await pathExists(destination)) {
        throw error(
          "template-already-installed",
          `Template ${source.manifest.id} is already installed.`,
          destination,
        );
      }
      await rename(staging, destination);
      return cloneTemplateManifest(staged.manifest);
    } catch (caught) {
      await rm(staging, { recursive: true, force: true });
      throw caught;
    }
  }

  async createTemplateFromCss(
    options: CreateTemplateFromCssOptions,
  ): Promise<TemplateManifest> {
    const name = options.name.trim();
    if (name.length < 1 || name.length > 120) {
      throw error("manifest-invalid", "Template name must contain 1–120 characters.");
    }
    if (
      options.wrapperClass !== undefined &&
      !WRAPPER_CLASS_PATTERN.test(options.wrapperClass)
    ) {
      throw error(
        "wrapper-class-invalid",
        "The content-wrapper class must be one valid CSS class name.",
      );
    }
    if (options.cssFiles.length < 1) {
      throw error("source-file-invalid", "Select at least one CSS file.");
    }
    const cssSources: string[] = [];
    for (const cssFile of options.cssFiles) {
      const resolved = await selectedRegularFile(cssFile, ".css");
      if (!cssSources.includes(resolved)) {
        cssSources.push(resolved);
      }
    }
    const assetSources: string[] = [];
    for (const asset of options.assets ?? []) {
      const resolved = await selectedRegularFile(asset);
      if (!assetSources.includes(resolved)) {
        assetSources.push(resolved);
      }
    }
    const cssNames = allocateNames(cssSources);
    const assetNames = allocateNames(assetSources);
    const destinationBySource = new Map<string, string>();
    for (const [source, filename] of cssNames) {
      destinationBySource.set(source, `styles/${filename}`);
    }
    for (const [source, filename] of assetNames) {
      destinationBySource.set(source, `assets/${filename}`);
    }

    await mkdir(this.userTemplatesRoot, { recursive: true });
    const baseId = templateIdFromName(name);
    let id = baseId;
    let sequence = 2;
    while (await pathExists(path.join(this.userTemplatesRoot, id))) {
      id = `${baseId}-${sequence}`;
      sequence += 1;
    }
    const destination = path.join(this.userTemplatesRoot, id);
    const staging = path.join(this.userTemplatesRoot, `.staging-create-${randomUUID()}`);

    try {
      await Promise.all([
        mkdir(path.join(staging, "styles"), { recursive: true }),
        mkdir(path.join(staging, "assets"), { recursive: true }),
      ]);
      const stylePaths: string[] = [];
      for (const cssSource of cssSources) {
        const destinationPath = destinationBySource.get(cssSource)!;
        stylePaths.push(destinationPath);
        const selectedCss = await readSelectedTemplateSource(
          cssSource,
          MAX_TEXT_FILE_BYTES,
        );
        let css = selectedCss.bytes.toString("utf8");
        const scanned = scanTemplateCss(css, cssSource);
        const rewriteUrl = async (url: string): Promise<string> => {
          const trimmed = url.trim();
          if (trimmed.length === 0 || trimmed.startsWith("#")) {
            return trimmed;
          }
          const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed)?.[1]?.toLowerCase();
          if (scheme) {
            if (scheme === "https") {
              assertRemoteReference(trimmed, scheme, cssSource);
              return trimmed;
            }
            throw error("unsafe-template-url", "Selected CSS contains an unsafe URL.", cssSource);
          }
          if (trimmed.startsWith("//")) {
            throw error("unsafe-template-url", "Selected CSS contains an unsafe URL.", cssSource);
          }
          const { pathPart, suffix } = separateReferenceSuffix(trimmed);
          let decodedPath: string;
          try {
            decodedPath = decodeURIComponent(pathPart);
          } catch {
            throw error("unsafe-template-url", "Selected CSS contains invalid URL escaping.", cssSource);
          }
          const selectedPath = await realpath(path.resolve(path.dirname(cssSource), decodedPath)).catch(
            () => undefined,
          );
          const selectedDestination = selectedPath
            ? destinationBySource.get(selectedPath)
            : undefined;
          if (!selectedDestination) {
            throw error(
              "unselected-css-resource",
              `Select the local CSS resource referenced by ${path.basename(cssSource)}: ${pathPart}.`,
              cssSource,
            );
          }
          return `${packRelativeFrom(destinationPath, selectedDestination)}${suffix}`;
        };
        const replacements = [];
        for (const reference of scanned.imports) {
          const rewritten = await rewriteUrl(reference.value);
          const media = reference.mediaRaw ? ` ${reference.mediaRaw}` : "";
          replacements.push({
            start: reference.start,
            end: reference.end,
            value: `@import "${cssEscapeString(rewritten)}"${media};`,
          });
        }
        for (const reference of scanned.urls) {
          const rewritten = await rewriteUrl(reference.value);
          replacements.push({
            start: reference.start,
            end: reference.end,
            value: `url("${cssEscapeString(rewritten)}")`,
          });
        }
        css = applyCssReplacements(css, replacements);
        await writeFile(path.join(staging, destinationPath), css, {
          flag: "wx",
          mode: selectedCss.mode,
        });
      }
      for (const assetSource of assetSources) {
        const selectedAsset = await readSelectedTemplateSource(assetSource);
        await writeFile(
          path.join(staging, destinationBySource.get(assetSource)!),
          selectedAsset.bytes,
          {
            flag: "wx",
            mode: selectedAsset.mode,
          },
        );
      }

      const manifest: TemplateManifest = {
        schemaVersion: 1,
        id,
        name,
        version: "1.0.0",
        description: "Created from CSS in HTML Writer.",
        entry: "document.html",
        preview: "preview.png",
        styles: stylePaths,
      };
      await Promise.all([
        writeFile(
          path.join(staging, MANIFEST_FILENAME),
          `${JSON.stringify(manifest, null, 2)}\n`,
        ),
        writeFile(
          path.join(staging, manifest.entry),
          generatedDocumentHtml(stylePaths, options.wrapperClass),
        ),
        writeFile(path.join(staging, manifest.preview), GENERATED_PREVIEW),
      ]);
      const validated = await validateTemplatePack(staging);
      if (await pathExists(destination)) {
        throw error("template-already-installed", `Template ${id} is already installed.`);
      }
      await rename(staging, destination);
      return cloneTemplateManifest(validated.manifest);
    } catch (caught) {
      await rm(staging, { recursive: true, force: true });
      throw caught;
    }
  }
}
