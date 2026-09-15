import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

import {
  parse,
  parseFragment,
  serialize,
} from "parse5";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type {
  AnalysisId,
  ConversionAsset,
  ConversionFinding,
  ConversionId,
  ConversionOutcome,
  ConversionPreview,
  DestinationChoice,
  DestinationHandle,
  DocumentId,
  FileRevision,
  MarkdownExportOptions,
  MarkdownImportChoice,
  SourceHandle,
  TemplateId,
  TemplateManifest,
} from "../shared/contracts";
import {
  isRealPathContained,
  isSafeImageSource,
  isSafeLinkHref,
  isSafePassiveRemoteAssetUrl,
} from "../shared/security";
import {
  analyzeHtmlToMarkdown,
  analyzeMarkdownToHtml,
  type HtmlToMarkdownOptions,
  type HtmlToMarkdownResult,
  type MarkdownToHtmlOptions,
  type MarkdownToHtmlResult,
  type PortableMetadata,
  stringifyMarkdown,
} from "./conversion-engine";
import {
  applyCssReplacements,
  scanCss,
  type CssReplacement,
} from "./css-references";
import {
  applyIslandPatches,
  buildDocumentModel,
} from "./document-model";
import type { DocumentSessionSnapshot } from "./document-session";
import {
  FileConflictError,
  UnsafePathError,
  atomicWriteFile,
  fileRevision,
  isMissingFileError,
  revisionsMatch,
  saveWithBackup,
  type SaveWithBackupOptions,
} from "./file-system";
import {
  cloneTemplateManifest,
  TemplateService,
  type ResolvedTemplatePack,
} from "./template-service";
import { WorkspaceService } from "./workspace";

const MARKDOWN_EXTENSION = /\.(?:md|markdown)$/i;
const HTML_EXTENSION = /\.html?$/i;
const BACKUP_DIRECTORY = ".html-writer-backups";
const MANIFEST_FILENAME = "html-writer-template.json";
const MAX_INLINE_PREVIEW_ASSET_BYTES = 12 * 1024 * 1024;
const PREVIEW_ASSET_MIME_TYPES = new Map<string, string>([
  [".aac", "audio/aac"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".eot", "application/vnd.ms-fontobject"],
  [".flac", "audio/flac"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".m4a", "audio/mp4"],
  [".m4v", "video/mp4"],
  [".mov", "video/quicktime"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".oga", "audio/ogg"],
  [".ogg", "audio/ogg"],
  [".ogv", "video/ogg"],
  [".otf", "font/otf"],
  [".png", "image/png"],
  [".ttf", "font/ttf"],
  [".wav", "audio/wav"],
  [".webm", "video/webm"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);
const STYLE_LINK_REL = /\bstylesheet\b/i;
const ACTIVE_CONTENT_EXTENSIONS = new Set([
  ".app",
  ".bash",
  ".cjs",
  ".command",
  ".exe",
  ".htm",
  ".html",
  ".jar",
  ".js",
  ".mjs",
  ".node",
  ".php",
  ".pl",
  ".py",
  ".rb",
  ".sh",
  ".svg",
  ".svgz",
  ".ts",
  ".wasm",
  ".xhtml",
  ".xml",
  ".zsh",
]);

interface ConversionNode {
  nodeName: string;
  tagName?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: ConversionNode[];
  parentNode?: ConversionNode;
  value?: string;
  data?: string;
  namespaceURI?: string;
}

interface MarkdownNode {
  type: string;
  url?: string;
  alt?: string;
  value?: string;
  identifier?: string;
  children?: MarkdownNode[];
  [key: string]: unknown;
}

interface SourceRegistration {
  handle: SourceHandle;
  path: string;
}

interface DestinationRegistration {
  handle?: DestinationHandle;
  path: string;
  overwrite: boolean;
}

interface DestinationBinding {
  exists: boolean;
  revision?: FileRevision;
}

interface DocumentSourceBinding {
  kind: "document";
  documentId: DocumentId;
  signature: string;
}

interface MarkdownSourceBinding {
  kind: "markdown";
  handle: SourceHandle;
  path: string;
  signature: string;
}

type SourceBinding = DocumentSourceBinding | MarkdownSourceBinding;

interface TemplateBinding {
  id: TemplateId;
  fingerprint: string;
}

interface PlannedCopy {
  kind: "content" | "template";
  sourcePath: string;
  sourceHash: string;
  bytes: number;
  destinationRelativeToAssetRoot: string;
}

interface AssetRewrite {
  destination?: string;
  status: "copy" | "reference" | "missing" | "blocked";
}

type StoredRequest =
  | {
      direction: "html-to-markdown";
      documentId: DocumentId;
      contentRootId?: string;
      options: MarkdownExportOptions;
    }
  | {
      direction: "markdown-to-html";
      sourceHandle: SourceHandle;
      templateId: TemplateId;
    };

interface ConversionRecord {
  preview: ConversionPreview;
  request: StoredRequest;
  workspaceRoot: string;
  sourceBinding: SourceBinding;
  templateBinding?: TemplateBinding;
  destination: DestinationRegistration;
  destinationBinding: DestinationBinding;
  assetRoot?: string;
  output: string;
  copies: PlannedCopy[];
}

interface StableFile {
  bytes: Buffer;
  revision: FileRevision;
  signature: string;
}

interface DocumentMaterial {
  filePath: string;
  source: string;
  signature: string;
}

interface PackReference {
  kind: "empty" | "local" | "remote";
  value: string;
  relativePath?: string;
  suffix?: string;
}

class ConversionCancelledError extends Error {
  constructor() {
    super("The conversion was cancelled.");
    this.name = "ConversionCancelledError";
  }
}

export interface ConversionFileSystem {
  readBytes(filePath: string): Promise<Buffer>;
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<Awaited<ReturnType<typeof lstat>>>;
  stat(filePath: string): Promise<Awaited<ReturnType<typeof stat>>>;
  mkdir(
    directoryPath: string,
    options?: { recursive?: boolean },
  ): Promise<string | undefined>;
  rename(sourcePath: string, destinationPath: string): Promise<void>;
  rm(
    targetPath: string,
    options: { recursive: boolean; force: boolean },
  ): Promise<void>;
  atomicWriteFile(
    filePath: string,
    data: string | Uint8Array,
  ): Promise<void>;
  saveWithBackup(options: SaveWithBackupOptions): Promise<FileRevision>;
  fileRevision(filePath: string): Promise<FileRevision>;
  publishNewOutput(
    stagedOutputPath: string,
    destinationPath: string,
  ): Promise<void>;
}

export interface ConversionServiceOptions {
  workspace: WorkspaceService;
  templates: TemplateService;
  getDocumentSnapshot(
    documentId: DocumentId,
  ):
    | DocumentSessionSnapshot
    | undefined
    | Promise<DocumentSessionSnapshot | undefined>;
  engineRunner?: ConversionEngineRunner;
  fileSystem?: Partial<ConversionFileSystem>;
  createId?: () => string;
}

export interface ConversionAnalysisContext {
  analysisId: AnalysisId;
  signal: AbortSignal;
}

export interface ConversionEngineRunner {
  analyzeHtmlToMarkdown(
    source: string,
    options: HtmlToMarkdownOptions,
    context?: ConversionAnalysisContext,
  ): HtmlToMarkdownResult | Promise<HtmlToMarkdownResult>;
  analyzeMarkdownToHtml(
    source: string,
    options: MarkdownToHtmlOptions,
    context?: ConversionAnalysisContext,
  ): MarkdownToHtmlResult | Promise<MarkdownToHtmlResult>;
}

export type SuggestedDestinationRequest =
  | {
      direction: "html-to-markdown";
      documentId: DocumentId;
    }
  | {
      direction: "markdown-to-html";
      sourceHandle: SourceHandle;
    };

const DEFAULT_FILE_SYSTEM: ConversionFileSystem = {
  readBytes: async (filePath) => readFile(filePath),
  realpath,
  lstat,
  stat,
  mkdir: async (directoryPath, options) =>
    mkdir(directoryPath, options as { recursive?: boolean }),
  rename,
  rm,
  atomicWriteFile,
  saveWithBackup,
  fileRevision,
  publishNewOutput: async (stagedOutputPath, destinationPath) => {
    await link(stagedOutputPath, destinationPath);
  },
};

const DEFAULT_ENGINE_RUNNER: ConversionEngineRunner = {
  analyzeHtmlToMarkdown,
  analyzeMarkdownToHtml,
};

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function revisionSignature(revision: FileRevision): string {
  return sha256(
    `${revision.hash}\0${revision.mtimeMs.toString()}\0${revision.size.toString()}`,
  );
}

function isCollisionError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST";
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : String(error);
}

interface ConversionCleanupFailure {
  path: string;
  error: unknown;
}

function appendCleanupFailureMessage(
  outcome: ConversionOutcome,
  failures: readonly ConversionCleanupFailure[],
): ConversionOutcome {
  if (failures.length === 0) {
    return outcome;
  }
  const cleanupDetails = failures
    .map(
      (failure) =>
        `Cleanup failed at ${JSON.stringify(failure.path)}: ${errorMessage(failure.error)}`,
    )
    .join(" ");
  const originalMessage = outcome.message
    ? `${outcome.message} `
    : outcome.status === "committed"
      ? "The conversion output was created. "
      : "The conversion did not complete. ";
  return {
    ...outcome,
    status: outcome.status === "committed" ? "committed" : "failed",
    message:
      `${originalMessage}HTML Writer could not remove every temporary or partially published file. ` +
      `${cleanupDetails} Move or delete the listed path before retrying.`,
  };
}

function throwIfAnalysisCancelled(
  context?: ConversionAnalysisContext,
): void {
  if (context?.signal.aborted) {
    throw new ConversionCancelledError();
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function immutablePreview(preview: ConversionPreview): ConversionPreview {
  return deepFreeze({
    ...preview,
    ...(preview.template
      ? { template: cloneTemplateManifest(preview.template) }
      : {}),
    ...(preview.contentRoots
      ? { contentRoots: preview.contentRoots.map((root) => ({ ...root })) }
      : {}),
    files: [...preview.files],
    assets: preview.assets.map((asset) => ({ ...asset })),
    findings: preview.findings.map((finding) => ({ ...finding })),
  });
}

function appendFinding(
  findings: ConversionFinding[],
  severity: ConversionFinding["severity"],
  code: string,
  message: string,
  source?: string,
): void {
  if (
    findings.some(
      (finding) => finding.code === code && finding.source === source,
    )
  ) {
    return;
  }
  findings.push({
    id: `coordinator-${code}-${findings.length + 1}`,
    severity,
    code,
    message,
    ...(source === undefined ? {} : { source }),
  });
}

function containsBlocker(findings: readonly ConversionFinding[]): boolean {
  return findings.some((finding) => finding.severity === "blocker");
}

function pathExists(
  fileSystem: ConversionFileSystem,
  candidate: string,
): Promise<boolean> {
  return fileSystem
    .lstat(candidate)
    .then(() => true)
    .catch((error: unknown) => {
      if (isMissingFileError(error)) {
        return false;
      }
      throw error;
    });
}

function replaceExtension(filePath: string, extension: ".md" | ".html"): string {
  const parsed = path.parse(filePath);
  return path.join(parsed.dir, `${parsed.name}${extension}`);
}

function assetDirectoryFor(destinationPath: string): string {
  const parsed = path.parse(destinationPath);
  return path.join(parsed.dir, `${parsed.name}.assets`);
}

function previewAssetMimeType(filePath: string): string | undefined {
  return PREVIEW_ASSET_MIME_TYPES.get(path.extname(filePath).toLowerCase());
}

function splitReference(value: string): {
  encodedPath: string;
  decodedPath?: string;
  suffix: string;
} {
  const marker = value.search(/[?#]/);
  const encodedPath = marker === -1 ? value : value.slice(0, marker);
  const suffix = marker === -1 ? "" : value.slice(marker);
  try {
    return {
      encodedPath,
      decodedPath: decodeURIComponent(encodedPath),
      suffix,
    };
  } catch {
    return { encodedPath, suffix };
  }
}

function safeFilename(source: string, fallback: string): string {
  const { decodedPath } = splitReference(source);
  const basename = path.posix.basename(
    (decodedPath ?? source).replaceAll("\\", "/"),
  );
  const parsed = path.parse(basename);
  const stem = parsed.name
    .normalize("NFKC")
    .replaceAll(/[^\p{L}\p{N}._-]+/gu, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 100);
  const extension = parsed.ext
    .normalize("NFKC")
    .replaceAll(/[^\p{L}\p{N}.]+/gu, "")
    .slice(0, 20);
  return `${stem || fallback}${extension}`;
}

function styleElementText(css: string): string {
  // A validated CSS file is still inserted into an HTML raw-text element.
  // CSS escapes preserve literal less-than characters without leaving an HTML
  // parser token that could terminate <style> and activate trailing markup.
  return css.replaceAll("<", "\\3c ");
}

function allocateFilename(
  preferred: string,
  hash: string,
  used: Map<string, string>,
): string {
  const key = preferred.toLocaleLowerCase();
  const existingHash = used.get(key);
  if (existingHash === undefined || existingHash === hash) {
    used.set(key, hash);
    return preferred;
  }
  const parsed = path.parse(preferred);
  let sequence = 0;
  while (true) {
    const suffix = sequence === 0 ? hash.slice(0, 8) : `${hash.slice(0, 8)}-${sequence + 1}`;
    const candidate = `${parsed.name}-${suffix}${parsed.ext}`;
    const candidateKey = candidate.toLocaleLowerCase();
    if (!used.has(candidateKey)) {
      used.set(candidateKey, hash);
      return candidate;
    }
    sequence += 1;
  }
}

function attr(node: ConversionNode, name: string): string | undefined {
  return node.attrs?.find((item) => item.name.toLowerCase() === name)?.value;
}

function setAttr(node: ConversionNode, name: string, value: string): void {
  node.attrs ??= [];
  const existing = node.attrs.find(
    (item) => item.name.toLowerCase() === name.toLowerCase(),
  );
  if (existing) {
    existing.value = value;
  } else {
    node.attrs.push({ name, value });
  }
}

function removeAttr(node: ConversionNode, name: string): void {
  if (!node.attrs) {
    return;
  }
  node.attrs = node.attrs.filter(
    (item) => item.name.toLowerCase() !== name.toLowerCase(),
  );
}

function walkNodes(
  node: ConversionNode,
  visitor: (node: ConversionNode) => void,
): void {
  visitor(node);
  for (const child of [...(node.childNodes ?? [])]) {
    walkNodes(child, visitor);
  }
}

function removeNode(node: ConversionNode): void {
  const siblings = node.parentNode?.childNodes;
  if (!siblings) {
    return;
  }
  const index = siblings.indexOf(node);
  if (index !== -1) {
    siblings.splice(index, 1);
  }
}

function setText(node: ConversionNode, value: string): void {
  const text: ConversionNode = {
    nodeName: "#text",
    value,
    parentNode: node,
  };
  node.childNodes = [text];
}

function createElement(
  tagName: string,
  attributes: Array<{ name: string; value: string }> = [],
): ConversionNode {
  return {
    nodeName: tagName,
    tagName,
    attrs: attributes,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
  };
}

function appendChild(parent: ConversionNode, child: ConversionNode): void {
  parent.childNodes ??= [];
  child.parentNode = parent;
  parent.childNodes.push(child);
}

function firstNode(
  root: ConversionNode,
  predicate: (node: ConversionNode) => boolean,
): ConversionNode | undefined {
  let result: ConversionNode | undefined;
  walkNodes(root, (node) => {
    if (!result && predicate(node)) {
      result = node;
    }
  });
  return result;
}

function generatedHtmlInvariantError(html: string): string | undefined {
  const document = parse(html) as unknown as ConversionNode;
  const forbidden = new Set([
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
    "script",
    "select",
    "svg",
    "template",
    "textarea",
  ]);
  let violation: string | undefined;
  walkNodes(document, (node) => {
    if (violation || !node.tagName) {
      return;
    }
    const tagName = node.tagName.toLowerCase();
    if (forbidden.has(tagName)) {
      violation = `Generated HTML contains forbidden <${tagName}> content.`;
      return;
    }
    for (const attribute of node.attrs ?? []) {
      const name = attribute.name.toLowerCase();
      if (
        name.startsWith("on") ||
        name === "data-html-writer-content" ||
        name === "data-html-writer-field"
      ) {
        violation = `Generated HTML contains forbidden attribute ${name}.`;
        return;
      }
      if (
        tagName === "meta" &&
        name === "http-equiv" &&
        attribute.value.trim().toLowerCase() === "refresh"
      ) {
        violation = "Generated HTML contains a refresh redirect.";
        return;
      }
      if (
        name === "href" &&
        tagName === "a" &&
        !isSafeLinkHref(attribute.value)
      ) {
        violation = "Generated HTML contains an unsafe link.";
        return;
      }
      if (
        ["src", "poster"].includes(name) &&
        !isSafeImageSource(attribute.value)
      ) {
        violation = `Generated HTML contains an unsafe ${name} resource.`;
        return;
      }
    }
  });
  return violation;
}

function parsePackReference(value: string, fromRelativePath: string): PackReference {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("#")) {
    return { kind: "empty", value: trimmed };
  }
  if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    return { kind: "remote", value: trimmed };
  }
  const { decodedPath, suffix } = splitReference(trimmed);
  if (!decodedPath) {
    return { kind: "empty", value: trimmed };
  }
  const relativePath = path.posix.normalize(
    path.posix.join(path.posix.dirname(fromRelativePath), decodedPath),
  );
  return {
    kind: "local",
    value: trimmed,
    relativePath,
    suffix,
  };
}

function rewriteMarkdownAssets(
  markdown: string,
  rewrites: ReadonlyMap<string, AssetRewrite>,
): string {
  const root = unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ["yaml"])
    .use(remarkGfm)
    .parse(markdown) as unknown as MarkdownNode;
  const blockedDefinitions = new Set<string>();

  const collectBlockedDefinitions = (node: MarkdownNode): void => {
    if (
      node.type === "definition" &&
      typeof node.url === "string" &&
      typeof node.identifier === "string"
    ) {
      const rewrite = rewrites.get(node.url);
      if (
        rewrite?.status === "missing" ||
        rewrite?.status === "blocked"
      ) {
        blockedDefinitions.add(node.identifier.toLowerCase());
      }
    }
    for (const child of node.children ?? []) {
      collectBlockedDefinitions(child);
    }
  };
  collectBlockedDefinitions(root);

  const transform = (parent: MarkdownNode): void => {
    const children = parent.children;
    if (!children) {
      return;
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (!child) {
        continue;
      }
      if (
        (child.type === "imageReference" ||
          child.type === "linkReference") &&
        typeof child.identifier === "string" &&
        blockedDefinitions.has(child.identifier.toLowerCase())
      ) {
        if (child.type === "imageReference") {
          children.splice(
            index,
            1,
            ...(child.alt
              ? [{ type: "text", value: child.alt } satisfies MarkdownNode]
              : []),
          );
        } else {
          children.splice(index, 1, ...(child.children ?? []));
        }
        continue;
      }
      if (
        (child.type === "image" || child.type === "link") &&
        typeof child.url === "string"
      ) {
        const rewrite = rewrites.get(child.url);
        if (rewrite?.status === "copy" && rewrite.destination) {
          child.url = rewrite.destination;
        } else if (
          rewrite?.status === "missing" ||
          rewrite?.status === "blocked"
        ) {
          if (child.type === "image") {
            children.splice(
              index,
              1,
              ...(child.alt
                ? [{ type: "text", value: child.alt } satisfies MarkdownNode]
                : []),
            );
          } else {
            children.splice(index, 1, ...(child.children ?? []));
          }
          continue;
        }
      } else if (
        child.type === "definition" &&
        typeof child.url === "string"
      ) {
        const rewrite = rewrites.get(child.url);
        if (rewrite?.status === "copy" && rewrite.destination) {
          child.url = rewrite.destination;
        } else if (
          rewrite?.status === "missing" ||
          rewrite?.status === "blocked"
        ) {
          children.splice(index, 1);
          continue;
        }
      }
      transform(child);
    }
  };
  transform(root);
  return stringifyMarkdown(root);
}

function rewriteSemanticHtmlAssets(
  html: string,
  rewrites: ReadonlyMap<string, AssetRewrite>,
): string {
  const fragment = parseFragment(html) as unknown as ConversionNode;
  walkNodes(fragment, (node) => {
    if (node.tagName?.toLowerCase() !== "img") {
      return;
    }
    const source = attr(node, "src");
    const rewrite = source ? rewrites.get(source) : undefined;
    if (rewrite?.status === "copy" && rewrite.destination) {
      setAttr(node, "src", rewrite.destination);
    } else if (
      rewrite?.status === "missing" ||
      rewrite?.status === "blocked"
    ) {
      removeNode(node);
    }
  });
  return serialize(fragment as never);
}

/**
 * Coordinates immutable, revision-bound conversion previews and their
 * transactional publication. Native dialogs register trusted paths here and
 * renderers receive only opaque handles.
 */
export class ConversionService {
  private readonly workspace: WorkspaceService;
  private readonly templates: TemplateService;
  private readonly getDocumentSnapshot: ConversionServiceOptions["getDocumentSnapshot"];
  private readonly engineRunner: ConversionEngineRunner;
  private readonly fileSystem: ConversionFileSystem;
  private readonly createId: () => string;
  private readonly markdownSources = new Map<SourceHandle, SourceRegistration>();
  private readonly destinations = new Map<DestinationHandle, DestinationRegistration>();
  private readonly conversions = new Map<ConversionId, ConversionRecord>();
  private readonly cancelledConversions = new Set<ConversionId>();
  private readonly activeCommits = new Set<ConversionId>();

  constructor(options: ConversionServiceOptions) {
    this.workspace = options.workspace;
    this.templates = options.templates;
    this.getDocumentSnapshot = options.getDocumentSnapshot;
    this.engineRunner = options.engineRunner ?? DEFAULT_ENGINE_RUNNER;
    this.fileSystem = {
      ...DEFAULT_FILE_SYSTEM,
      ...options.fileSystem,
    };
    this.createId = options.createId ?? randomUUID;
  }

  async registerMarkdownSource(filePath: string): Promise<MarkdownImportChoice> {
    const canonicalPath = await this.fileSystem.realpath(filePath);
    const metadata = await this.fileSystem.stat(canonicalPath);
    if (!metadata.isFile() || !MARKDOWN_EXTENSION.test(canonicalPath)) {
      throw new Error("Select a regular .md or .markdown file.");
    }
    const handle = this.createId();
    this.markdownSources.set(handle, { handle, path: canonicalPath });
    return {
      sourceHandle: handle,
      displayPath: canonicalPath,
      suggestedDestinationName: path.basename(
        replaceExtension(canonicalPath, ".html"),
      ),
    };
  }

  async registerDestination(
    filePath: string,
    options: { overwrite?: boolean } = {},
  ): Promise<DestinationChoice> {
    const workspaceRoot = await this.canonicalWorkspaceRoot();
    const resolved = path.resolve(filePath);
    const parent = await this.fileSystem.realpath(path.dirname(resolved));
    if (!isRealPathContained(workspaceRoot, parent)) {
      throw new UnsafePathError(
        "Conversion destinations must be inside the active workspace.",
      );
    }
    const trustedPath = path.join(parent, path.basename(resolved));
    if (
      path
        .relative(workspaceRoot, trustedPath)
        .split(path.sep)
        .includes(BACKUP_DIRECTORY)
    ) {
      throw new UnsafePathError(
        "Conversion destinations cannot be inside HTML Writer’s backup directory.",
      );
    }
    try {
      const metadata = await this.fileSystem.lstat(trustedPath);
      if (metadata.isSymbolicLink() || !metadata.isFile()) {
        throw new UnsafePathError(
          "A conversion destination must be a regular file or a new file path.",
        );
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    const handle = this.createId();
    this.destinations.set(handle, {
      handle,
      path: trustedPath,
      overwrite: options.overwrite === true,
    });
    return { destinationHandle: handle, displayPath: trustedPath };
  }

  async getSuggestedDestination(
    request: SuggestedDestinationRequest,
  ): Promise<string> {
    const workspaceRoot = await this.canonicalWorkspaceRoot();
    if (request.direction === "html-to-markdown") {
      const sourcePath = this.workspace.resolveDocumentPath(request.documentId);
      return replaceExtension(sourcePath, ".md");
    }

    const source = this.requireSource(request.sourceHandle);
    const sourceParent = await this.fileSystem.realpath(path.dirname(source.path));
    const destinationParent = isRealPathContained(workspaceRoot, sourceParent)
      ? sourceParent
      : workspaceRoot;
    return path.join(
      destinationParent,
      path.basename(replaceExtension(source.path, ".html")),
    );
  }

  async analyzeMarkdownExport(
    documentId: DocumentId,
    contentRootId: string | undefined,
    destinationHandle: DestinationHandle | undefined,
    options: MarkdownExportOptions,
    context?: ConversionAnalysisContext,
  ): Promise<ConversionPreview> {
    const request: StoredRequest = {
      direction: "html-to-markdown",
      documentId,
      ...(contentRootId === undefined ? {} : { contentRootId }),
      options: { includeFrontMatter: options.includeFrontMatter },
    };
    return this.analyzeExportRequest(request, destinationHandle, context);
  }

  async analyzeMarkdownImport(
    sourceHandle: SourceHandle,
    templateId: TemplateId,
    destinationHandle?: DestinationHandle,
    context?: ConversionAnalysisContext,
  ): Promise<ConversionPreview> {
    const request: StoredRequest = {
      direction: "markdown-to-html",
      sourceHandle,
      templateId,
    };
    return this.analyzeImportRequest(request, destinationHandle, context);
  }

  async reanalyzeConversion(
    conversionId: ConversionId,
    destinationHandle: DestinationHandle,
  ): Promise<ConversionPreview> {
    const previous = this.conversions.get(conversionId);
    if (!previous) {
      throw new Error("The conversion preview is no longer available.");
    }
    this.conversions.delete(conversionId);
    const next = await (previous.request.direction === "html-to-markdown"
      ? this.analyzeExportRequest(previous.request, destinationHandle)
      : this.analyzeImportRequest(previous.request, destinationHandle));
    if (
      previous.destination.handle &&
      previous.destination.handle !== destinationHandle
    ) {
      this.destinations.delete(previous.destination.handle);
    }
    return next;
  }

  async cancelConversion(conversionId: ConversionId): Promise<void> {
    const record = this.conversions.get(conversionId);
    if (!record) {
      return;
    }
    this.conversions.delete(conversionId);
    this.releaseRecordHandles(record);
    if (this.activeCommits.has(conversionId)) {
      this.cancelledConversions.add(conversionId);
    }
  }

  async commitConversion(conversionId: ConversionId): Promise<ConversionOutcome> {
    const record = this.conversions.get(conversionId);
    if (!record) {
      const wasCancelled = this.cancelledConversions.delete(conversionId);
      return {
        status: wasCancelled ? "cancelled" : "invalidated",
        conversionId,
        message: "The conversion preview is no longer available.",
      };
    }
    if (!record.preview.canCommit) {
      return {
        status: "failed",
        conversionId,
        message: "Resolve every conversion blocker before committing.",
      };
    }

    this.activeCommits.add(conversionId);
    try {
      const valid = await this.validateRecord(record);
      if (!valid) {
        this.conversions.delete(conversionId);
        this.activeCommits.delete(conversionId);
        this.cancelledConversions.delete(conversionId);
        return {
          status: "invalidated",
          conversionId,
          message:
            "A source, template, destination, or asset changed. Analyze the conversion again.",
        };
      }
    } catch {
      this.conversions.delete(conversionId);
      this.activeCommits.delete(conversionId);
      this.cancelledConversions.delete(conversionId);
      return {
        status: "invalidated",
        conversionId,
        message:
          "A source, template, destination, or asset could not be revalidated.",
      };
    }

    const destinationDirectory = path.dirname(record.destination.path);
    const stagingRoot = path.join(
      destinationDirectory,
      `.html-writer-conversion-${conversionId}`,
    );
    const stagedOutput = path.join(stagingRoot, "output");
    const stagedAssets = path.join(stagingRoot, "assets");
    let publishedAssets = false;
    const cleanupFailures: ConversionCleanupFailure[] = [];
    let outcome: ConversionOutcome;

    try {
      this.assertNotCancelled(conversionId);
      await this.fileSystem.mkdir(stagingRoot, { recursive: false });
      await this.fileSystem.atomicWriteFile(stagedOutput, record.output);
      this.assertNotCancelled(conversionId);

      const uniqueCopies = new Map<string, PlannedCopy>();
      for (const copy of record.copies) {
        uniqueCopies.set(copy.destinationRelativeToAssetRoot, copy);
      }
      if (record.assetRoot && uniqueCopies.size > 0) {
        for (const copy of uniqueCopies.values()) {
          const bytes = await this.fileSystem.readBytes(copy.sourcePath);
          if (bytes.byteLength !== copy.bytes || sha256(bytes) !== copy.sourceHash) {
            throw new FileConflictError("A conversion asset changed before commit.");
          }
          const stagedPath = path.join(
            stagedAssets,
            ...copy.destinationRelativeToAssetRoot.split("/"),
          );
          await this.fileSystem.atomicWriteFile(stagedPath, bytes);
          this.assertNotCancelled(conversionId);
        }
        // Reserve the final root with an exclusive mkdir so a directory that
        // appears after validation can never be replaced by rename(2).
        await this.fileSystem.mkdir(record.assetRoot, { recursive: false });
        publishedAssets = true;
        const topLevelEntries = new Set(
          [...uniqueCopies.keys()].map(
            (relativePath) => relativePath.split("/")[0]!,
          ),
        );
        for (const entry of topLevelEntries) {
          await this.fileSystem.rename(
            path.join(stagedAssets, entry),
            path.join(record.assetRoot, entry),
          );
          this.assertNotCancelled(conversionId);
        }
      }

      this.assertNotCancelled(conversionId);
      if (record.destinationBinding.exists) {
        await this.fileSystem.saveWithBackup({
          workspaceRoot: record.workspaceRoot,
          filePath: record.destination.path,
          data: await this.fileSystem.readBytes(stagedOutput),
          expectedRevision: record.destinationBinding.revision,
        });
      } else {
        await this.fileSystem.publishNewOutput(
          stagedOutput,
          record.destination.path,
        );
      }

      this.conversions.delete(conversionId);
      this.releaseRecordHandles(record);
      let openedDocumentId: DocumentId | undefined;
      if (record.preview.direction === "markdown-to-html") {
        try {
          const workspace = await this.workspace.refresh();
          const relativePath = path.relative(
            await this.workspace.rootPath(),
            record.destination.path,
          );
          openedDocumentId = workspace.documents.find(
            (document) => document.relativePath === relativePath,
          )?.id;
          if (openedDocumentId) {
            this.workspace.selectDocument(openedDocumentId);
          }
        } catch {
          // The conversion is already durable. A caller may refresh the rail.
        }
      }
      outcome = {
        status: "committed",
        conversionId,
        files: [...record.preview.files],
        ...(openedDocumentId === undefined ? {} : { openedDocumentId }),
      };
    } catch (error) {
      if (publishedAssets && record.assetRoot) {
        try {
          await this.fileSystem.rm(record.assetRoot, {
            recursive: true,
            force: true,
          });
        } catch (cleanupError) {
          cleanupFailures.push({ path: record.assetRoot, error: cleanupError });
        }
      }
      this.conversions.delete(conversionId);
      if (error instanceof ConversionCancelledError) {
        this.releaseRecordHandles(record);
      }
      const invalidated =
        error instanceof FileConflictError || isCollisionError(error);
      outcome = {
        status:
          error instanceof ConversionCancelledError
            ? "cancelled"
            : invalidated
              ? "invalidated"
              : "failed",
        conversionId,
        message: errorMessage(error),
      };
    } finally {
      this.activeCommits.delete(conversionId);
      this.cancelledConversions.delete(conversionId);
      try {
        await this.fileSystem.rm(stagingRoot, {
          recursive: true,
          force: true,
        });
      } catch (cleanupError) {
        cleanupFailures.push({ path: stagingRoot, error: cleanupError });
      }
    }
    return appendCleanupFailureMessage(outcome, cleanupFailures);
  }

  private releaseRecordHandles(record: ConversionRecord): void {
    if (record.destination.handle) {
      this.destinations.delete(record.destination.handle);
    }
    if (record.sourceBinding.kind === "markdown") {
      this.markdownSources.delete(record.sourceBinding.handle);
    }
  }

  private async analyzeExportRequest(
    request: Extract<StoredRequest, { direction: "html-to-markdown" }>,
    destinationHandle?: DestinationHandle,
    context?: ConversionAnalysisContext,
  ): Promise<ConversionPreview> {
    throwIfAnalysisCancelled(context);
    const material = await this.documentMaterial(request.documentId);
    throwIfAnalysisCancelled(context);
    const suggested = await this.getSuggestedDestination({
      direction: "html-to-markdown",
      documentId: request.documentId,
    });
    const destination = await this.resolveDestination(
      destinationHandle,
      suggested,
    );
    throwIfAnalysisCancelled(context);
    const findings: ConversionFinding[] = [];
    const workspaceRoot = await this.canonicalWorkspaceRoot();
    if (!MARKDOWN_EXTENSION.test(destination.path)) {
      appendFinding(
        findings,
        "blocker",
        "destination-extension-invalid",
        "HTML export destinations must end in .md or .markdown.",
        destination.path,
      );
    }

    const engine = await this.engineRunner.analyzeHtmlToMarkdown(
      material.source,
      {
        ...(request.contentRootId === undefined
          ? {}
          : { contentRootId: request.contentRootId }),
        includeFrontMatter: request.options.includeFrontMatter,
      },
      context,
    );
    throwIfAnalysisCancelled(context);
    findings.push(...engine.findings.map((finding) => ({ ...finding })));
    const assetRoot = assetDirectoryFor(destination.path);
    const plan = await this.planContentAssets({
      engineAssets: engine.assets,
      sourceBase: path.dirname(material.filePath),
      containmentRoot: workspaceRoot,
      rootRelativeBase: workspaceRoot,
      assetRoot,
      subdirectory: "",
      findings,
      context,
    });
    throwIfAnalysisCancelled(context);
    const output = rewriteMarkdownAssets(engine.content, plan.rewrites);
    const destinationBinding = await this.inspectDestination(
      destination,
      findings,
    );
    await this.inspectAssetRoot(assetRoot, plan.copies.length, findings);
    throwIfAnalysisCancelled(context);
    const files = [
      destination.path,
      ...new Set(
        plan.copies.map((copy) =>
          path.join(
            assetRoot,
            ...copy.destinationRelativeToAssetRoot.split("/"),
          ),
        ),
      ),
    ];
    const id = this.createId();
    const preview = immutablePreview({
      id,
      direction: "html-to-markdown",
      sourceLabel: material.filePath,
      destinationLabel: destination.path,
      sourceRevision: material.signature,
      ...(destinationBinding.revision
        ? { destinationRevision: revisionSignature(destinationBinding.revision) }
        : {}),
      ...(engine.selectedRoot
        ? { contentRootId: engine.selectedRoot.id }
        : {}),
      contentRoots: engine.rootCandidates.map((root) => ({
        id: root.id,
        tagName: root.tagName,
        label: root.label,
        textPreview: root.textPreview,
      })),
      previewKind: "markdown",
      preview: output,
      files,
      assets: plan.assets,
      findings,
      canCommit: !containsBlocker(findings),
    });
    this.conversions.set(id, {
      preview,
      request,
      workspaceRoot,
      sourceBinding: {
        kind: "document",
        documentId: request.documentId,
        signature: material.signature,
      },
      destination,
      destinationBinding,
      ...(plan.copies.length === 0 ? {} : { assetRoot }),
      output,
      copies: plan.copies,
    });
    return preview;
  }

  private async analyzeImportRequest(
    request: Extract<StoredRequest, { direction: "markdown-to-html" }>,
    destinationHandle?: DestinationHandle,
    context?: ConversionAnalysisContext,
  ): Promise<ConversionPreview> {
    throwIfAnalysisCancelled(context);
    const source = this.requireSource(request.sourceHandle);
    const sourceFile = await this.readStableFile(source.path);
    throwIfAnalysisCancelled(context);
    const suggested = await this.getSuggestedDestination({
      direction: "markdown-to-html",
      sourceHandle: request.sourceHandle,
    });
    const destination = await this.resolveDestination(
      destinationHandle,
      suggested,
    );
    throwIfAnalysisCancelled(context);
    const findings: ConversionFinding[] = [];
    const workspaceRoot = await this.canonicalWorkspaceRoot();
    if (!HTML_EXTENSION.test(destination.path)) {
      appendFinding(
        findings,
        "blocker",
        "destination-extension-invalid",
        "Markdown import destinations must end in .html or .htm.",
        destination.path,
      );
    }

    let engine: MarkdownToHtmlResult;
    let markdown: string | undefined;
    try {
      markdown = new TextDecoder("utf-8", { fatal: true }).decode(
        sourceFile.bytes,
      );
    } catch (error) {
      appendFinding(
        findings,
        "blocker",
        "source-invalid-utf8",
        `The Markdown source is not valid UTF-8: ${(error as Error).message}`,
        source.path,
      );
    }
    if (markdown === undefined) {
      engine = {
        content: "",
        metadata: {},
        title: path.basename(source.path, path.extname(source.path)),
        titleHeadingId: "hw-document",
        findings: [],
        assets: [],
      };
    } else {
      engine = await this.engineRunner.analyzeMarkdownToHtml(
        markdown,
        {
          filename: path.basename(source.path),
        },
        context,
      );
    }
    throwIfAnalysisCancelled(context);
    findings.push(...engine.findings.map((finding) => ({ ...finding })));
    const assetRoot = assetDirectoryFor(destination.path);
    const sourceParent = await this.fileSystem.realpath(path.dirname(source.path));
    const contentContainmentRoot = isRealPathContained(
      workspaceRoot,
      sourceParent,
    )
      ? workspaceRoot
      : sourceParent;
    const contentPlan = await this.planContentAssets({
      engineAssets: engine.assets,
      sourceBase: sourceParent,
      containmentRoot: contentContainmentRoot,
      assetRoot,
      subdirectory: "content",
      findings,
      context,
    });
    throwIfAnalysisCancelled(context);
    const semanticHtml = rewriteSemanticHtmlAssets(
      engine.content,
      contentPlan.rewrites,
    );

    let pack: ResolvedTemplatePack | undefined;
    let templateBinding: TemplateBinding | undefined;
    let templateAssets: ConversionAsset[] = [];
    let templateCopies: PlannedCopy[] = [];
    let output = semanticHtml;
    try {
      pack = await this.templates.getTemplate(request.templateId);
      throwIfAnalysisCancelled(context);
      const fingerprint = await this.templateFingerprint(pack, context);
      templateBinding = { id: request.templateId, fingerprint };
      const plannedTemplate = await this.planTemplateAssets(
        pack,
        assetRoot,
        context,
      );
      templateAssets = plannedTemplate.assets;
      templateCopies = plannedTemplate.copies;
      output = await this.renderTemplate(
        pack,
        semanticHtml,
        engine.metadata,
        engine.titleHeadingId,
        plannedTemplate.destinations,
        findings,
        context,
      );
      const invariantError = generatedHtmlInvariantError(output);
      if (invariantError) {
        appendFinding(
          findings,
          "blocker",
          "generated-html-invariant",
          invariantError,
          request.templateId,
        );
      }
    } catch (error) {
      if (error instanceof ConversionCancelledError) {
        throw error;
      }
      appendFinding(
        findings,
        "blocker",
        "template-invalid",
        `The selected template could not be validated: ${(error as Error).message}`,
        request.templateId,
      );
    }

    const copies = [...contentPlan.copies, ...templateCopies];
    const displayPreview = await this.buildDisplayPreview(
      output,
      assetRoot,
      copies,
      findings,
      context,
    );
    const destinationBinding = await this.inspectDestination(
      destination,
      findings,
    );
    await this.inspectAssetRoot(assetRoot, copies.length, findings);
    throwIfAnalysisCancelled(context);
    const files = [
      destination.path,
      ...new Set(
        copies.map((copy) =>
          path.join(
            assetRoot,
            ...copy.destinationRelativeToAssetRoot.split("/"),
          ),
        ),
      ),
    ];
    const id = this.createId();
    const preview = immutablePreview({
      id,
      direction: "markdown-to-html",
      sourceLabel: source.path,
      destinationLabel: destination.path,
      sourceRevision: sourceFile.signature,
      ...(destinationBinding.revision
        ? { destinationRevision: revisionSignature(destinationBinding.revision) }
        : {}),
      ...(pack ? { template: cloneTemplateManifest(pack.manifest) } : {}),
      previewKind: "html",
      preview: output,
      displayPreview,
      files,
      assets: [...contentPlan.assets, ...templateAssets],
      findings,
      canCommit: !containsBlocker(findings),
    });
    this.conversions.set(id, {
      preview,
      request,
      workspaceRoot,
      sourceBinding: {
        kind: "markdown",
        handle: request.sourceHandle,
        path: source.path,
        signature: sourceFile.signature,
      },
      ...(templateBinding ? { templateBinding } : {}),
      destination,
      destinationBinding,
      ...(copies.length === 0 ? {} : { assetRoot }),
      output,
      copies,
    });
    return preview;
  }

  private async canonicalWorkspaceRoot(): Promise<string> {
    return this.fileSystem.realpath(await this.workspace.rootPath());
  }

  private requireSource(handle: SourceHandle): SourceRegistration {
    const source = this.markdownSources.get(handle);
    if (!source) {
      throw new Error("Unknown Markdown source handle.");
    }
    return source;
  }

  private async resolveDestination(
    handle: DestinationHandle | undefined,
    suggestedPath: string,
  ): Promise<DestinationRegistration> {
    if (handle) {
      const destination = this.destinations.get(handle);
      if (!destination) {
        throw new Error("Unknown destination handle.");
      }
      const [workspaceRoot, destinationParent] = await Promise.all([
        this.canonicalWorkspaceRoot(),
        this.fileSystem.realpath(path.dirname(destination.path)),
      ]);
      if (!isRealPathContained(workspaceRoot, destinationParent)) {
        throw new UnsafePathError(
          "The destination handle does not belong to the active workspace.",
        );
      }
      return { ...destination };
    }
    const root = await this.canonicalWorkspaceRoot();
    const parent = await this.fileSystem.realpath(path.dirname(suggestedPath));
    if (!isRealPathContained(root, parent)) {
      throw new UnsafePathError();
    }
    return {
      path: path.join(parent, path.basename(suggestedPath)),
      overwrite: false,
    };
  }

  private async readStableFile(filePath: string): Promise<StableFile> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await this.fileSystem.fileRevision(filePath);
      const bytes = await this.fileSystem.readBytes(filePath);
      const after = await this.fileSystem.fileRevision(filePath);
      if (revisionsMatch(before, after) && sha256(bytes) === after.hash) {
        return {
          bytes,
          revision: after,
          signature: revisionSignature(after),
        };
      }
    }
    throw new FileConflictError(
      "The source kept changing while HTML Writer analyzed it.",
    );
  }

  private async buildDisplayPreview(
    output: string,
    assetRoot: string,
    copies: readonly PlannedCopy[],
    findings: ConversionFinding[],
    context?: ConversionAnalysisContext,
  ): Promise<string> {
    throwIfAnalysisCancelled(context);
    let display = output;
    let inlinedBytes = 0;
    const publicRoot = path.basename(assetRoot);
    for (const copy of copies) {
      throwIfAnalysisCancelled(context);
      const destination = `${publicRoot}/${copy.destinationRelativeToAssetRoot}`;
      if (!display.includes(destination)) {
        continue;
      }
      const mimeType = previewAssetMimeType(copy.sourcePath);
      if (!mimeType) {
        appendFinding(
          findings,
          "info",
          "preview-asset-unsupported",
          "A local asset uses a format the isolated preview cannot display.",
          copy.sourcePath,
        );
        continue;
      }
      if (
        copy.bytes > MAX_INLINE_PREVIEW_ASSET_BYTES ||
        inlinedBytes + copy.bytes > MAX_INLINE_PREVIEW_ASSET_BYTES
      ) {
        appendFinding(
          findings,
          "info",
          "preview-asset-budget",
          "Some local assets were omitted from the isolated preview because they exceed its 12 MB safety budget.",
        );
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await this.fileSystem.readBytes(copy.sourcePath);
      } catch {
        appendFinding(
          findings,
          "blocker",
          "preview-asset-changed",
          "A local asset became unavailable during conversion analysis.",
          copy.sourcePath,
        );
        continue;
      }
      throwIfAnalysisCancelled(context);
      if (
        bytes.byteLength !== copy.bytes ||
        sha256(bytes) !== copy.sourceHash
      ) {
        appendFinding(
          findings,
          "blocker",
          "preview-asset-changed",
          "A local asset changed during conversion analysis. Run the analysis again.",
          copy.sourcePath,
        );
        continue;
      }
      const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
      display = display.replaceAll(destination, dataUrl);
      inlinedBytes += bytes.byteLength;
    }
    return display;
  }

  private async documentMaterial(documentId: DocumentId): Promise<DocumentMaterial> {
    const snapshot = await this.getDocumentSnapshot(documentId);
    if (snapshot?.documentId === documentId) {
      const diskRevision = await this.fileSystem.fileRevision(snapshot.filePath);
      if (!revisionsMatch(diskRevision, snapshot.originalRevision)) {
        throw new FileConflictError(
          "The HTML document changed outside the active editor session.",
        );
      }
      let source = snapshot.source;
      if (snapshot.pendingPatches.length > 0) {
        source = applyIslandPatches(
          buildDocumentModel(Buffer.from(snapshot.source, "utf8")),
          snapshot.pendingPatches,
        );
      }
      return {
        filePath: snapshot.filePath,
        source,
        signature: sha256(
          `${snapshot.originalRevision.hash}\0${snapshot.originalRevision.mtimeMs.toString()}\0${snapshot.originalRevision.size.toString()}\0${source}`,
        ),
      };
    }

    const filePath = this.workspace.resolveDocumentPath(documentId);
    const stable = await this.readStableFile(filePath);
    return {
      filePath,
      source: stable.bytes.toString("utf8"),
      signature: stable.signature,
    };
  }

  private async inspectDestination(
    destination: DestinationRegistration,
    findings: ConversionFinding[],
  ): Promise<DestinationBinding> {
    try {
      const metadata = await this.fileSystem.lstat(destination.path);
      if (metadata.isSymbolicLink() || !metadata.isFile()) {
        appendFinding(
          findings,
          "blocker",
          "destination-invalid",
          "The destination is not a regular file.",
          destination.path,
        );
        return { exists: true };
      }
      const revision = await this.fileSystem.fileRevision(destination.path);
      if (!destination.overwrite) {
        appendFinding(
          findings,
          "blocker",
          "destination-exists",
          "Confirm replacement of the existing destination before committing.",
          destination.path,
        );
      }
      return { exists: true, revision };
    } catch (error) {
      if (isMissingFileError(error)) {
        return { exists: false };
      }
      throw error;
    }
  }

  private async inspectAssetRoot(
    assetRoot: string,
    copyCount: number,
    findings: ConversionFinding[],
  ): Promise<void> {
    if (copyCount === 0 || !(await pathExists(this.fileSystem, assetRoot))) {
      return;
    }
    appendFinding(
      findings,
      "blocker",
      "asset-directory-collision",
      "The conversion asset directory already exists. Choose another destination or move that directory.",
      assetRoot,
    );
  }

  private async planContentAssets(options: {
    engineAssets: readonly ConversionAsset[];
    sourceBase: string;
    containmentRoot: string;
    rootRelativeBase?: string;
    assetRoot: string;
    subdirectory: "" | "content";
    findings: ConversionFinding[];
    context?: ConversionAnalysisContext;
  }): Promise<{
    assets: ConversionAsset[];
    copies: PlannedCopy[];
    rewrites: Map<string, AssetRewrite>;
  }> {
    const assets: ConversionAsset[] = [];
    const copies: PlannedCopy[] = [];
    const rewrites = new Map<string, AssetRewrite>();
    const byHash = new Map<string, string>();
    const usedNames = new Map<string, string>();
    const publicRoot = path.basename(options.assetRoot);
    for (const engineAsset of options.engineAssets) {
      throwIfAnalysisCancelled(options.context);
      if (
        engineAsset.kind === "remote" ||
        isSafePassiveRemoteAssetUrl(engineAsset.source)
      ) {
        const remote: ConversionAsset = {
          kind: "remote",
          source: engineAsset.source,
          status: "reference",
        };
        assets.push(remote);
        rewrites.set(engineAsset.source, { status: "reference" });
        appendFinding(
          options.findings,
          "info",
          "remote-asset-reference",
          "A remote HTTPS asset remains an external reference.",
          engineAsset.source,
        );
        continue;
      }

      const split = splitReference(engineAsset.source);
      let sourcePath: string | undefined;
      let status: "missing" | "blocked" | undefined;
      if (!split.decodedPath) {
        status = "blocked";
      } else if (
        ACTIVE_CONTENT_EXTENSIONS.has(
          path.extname(split.decodedPath).toLowerCase(),
        )
      ) {
        status = "blocked";
      } else {
        const candidate =
          options.rootRelativeBase &&
          split.decodedPath.startsWith(path.posix.sep)
            ? path.resolve(
                options.rootRelativeBase,
                split.decodedPath.slice(1),
              )
            : path.resolve(options.sourceBase, split.decodedPath);
        try {
          const canonical = await this.fileSystem.realpath(candidate);
          const metadata = await this.fileSystem.stat(canonical);
          if (
            !metadata.isFile() ||
            !isRealPathContained(options.containmentRoot, canonical)
          ) {
            status = "blocked";
          } else {
            sourcePath = canonical;
          }
        } catch (error) {
          status = isMissingFileError(error) ? "missing" : "blocked";
        }
      }

      if (!sourcePath || status) {
        const publicAsset: ConversionAsset = {
          kind: "content",
          source: engineAsset.source,
          status: status ?? "blocked",
        };
        assets.push(publicAsset);
        rewrites.set(engineAsset.source, { status: publicAsset.status });
        appendFinding(
          options.findings,
          "warning",
          publicAsset.status === "missing" ? "asset-missing" : "asset-blocked",
          publicAsset.status === "missing"
            ? "A referenced local asset is missing and will be omitted."
            : "A local asset outside its trusted source root was blocked.",
          engineAsset.source,
        );
        continue;
      }

      const stable = await this.readStableFile(sourcePath);
      throwIfAnalysisCancelled(options.context);
      let destinationRelative = byHash.get(stable.revision.hash);
      if (!destinationRelative) {
        const filename = allocateFilename(
          safeFilename(engineAsset.source, "asset"),
          stable.revision.hash,
          usedNames,
        );
        destinationRelative = options.subdirectory
          ? `${options.subdirectory}/${filename}`
          : filename;
        byHash.set(stable.revision.hash, destinationRelative);
        copies.push({
          kind: "content",
          sourcePath,
          sourceHash: stable.revision.hash,
          bytes: stable.bytes.byteLength,
          destinationRelativeToAssetRoot: destinationRelative,
        });
      }
      const destination = `${publicRoot}/${destinationRelative}${split.suffix}`;
      const publicAsset: ConversionAsset = {
        kind: "content",
        source: engineAsset.source,
        destination,
        bytes: stable.bytes.byteLength,
        hash: stable.revision.hash,
        status: "copy",
      };
      assets.push(publicAsset);
      rewrites.set(engineAsset.source, { destination, status: "copy" });
    }
    return { assets, copies, rewrites };
  }

  private async templateFingerprint(
    pack: ResolvedTemplatePack,
    context?: ConversionAnalysisContext,
  ): Promise<string> {
    const hash = createHash("sha256");
    hash.update(JSON.stringify(pack.manifest));
    const files = [...pack.files].sort();
    for (const relativePath of files) {
      throwIfAnalysisCancelled(context);
      const contents = await this.fileSystem.readBytes(
        path.join(pack.directory, ...relativePath.split("/")),
      );
      throwIfAnalysisCancelled(context);
      hash.update("\0");
      hash.update(relativePath);
      hash.update("\0");
      hash.update(contents);
    }
    return hash.digest("hex");
  }

  private async planTemplateAssets(
    pack: ResolvedTemplatePack,
    assetRoot: string,
    context?: ConversionAnalysisContext,
  ): Promise<{
    assets: ConversionAsset[];
    copies: PlannedCopy[];
    destinations: Map<string, string>;
  }> {
    const assets: ConversionAsset[] = [];
    const copies: PlannedCopy[] = [];
    const destinations = new Map<string, string>();
    const publicRoot = path.basename(assetRoot);
    const planned = await Promise.all(
      pack.files.map(async (relativePath) => {
        throwIfAnalysisCancelled(context);
        if (
          relativePath === pack.manifest.entry ||
          relativePath === MANIFEST_FILENAME ||
          /\.css$/i.test(relativePath)
        ) {
          return undefined;
        }
        const sourcePath = path.join(
          pack.directory,
          ...relativePath.split("/"),
        );
        const stable = await this.readStableFile(sourcePath);
        throwIfAnalysisCancelled(context);
        return {
          relativePath,
          sourcePath,
          stable,
        };
      }),
    );
    throwIfAnalysisCancelled(context);
    for (const item of planned) {
      if (!item) {
        continue;
      }
      const { relativePath, sourcePath, stable } = item;
      const destinationRelative = `template/${relativePath}`;
      const destination = `${publicRoot}/${destinationRelative}`;
      destinations.set(relativePath, destination);
      assets.push({
        kind: "template",
        source: relativePath,
        destination,
        bytes: stable.bytes.byteLength,
        hash: stable.revision.hash,
        status: "copy",
      });
      copies.push({
        kind: "template",
        sourcePath,
        sourceHash: stable.revision.hash,
        bytes: stable.bytes.byteLength,
        destinationRelativeToAssetRoot: destinationRelative,
      });
    }
    return { assets, copies, destinations };
  }

  private async renderTemplate(
    pack: ResolvedTemplatePack,
    semanticHtml: string,
    metadata: PortableMetadata,
    titleHeadingId: string,
    templateDestinations: ReadonlyMap<string, string>,
    findings: ConversionFinding[],
    context?: ConversionAnalysisContext,
  ): Promise<string> {
    throwIfAnalysisCancelled(context);
    const entryPath = path.join(
      pack.directory,
      ...pack.manifest.entry.split("/"),
    );
    const source = (await this.fileSystem.readBytes(entryPath)).toString("utf8");
    throwIfAnalysisCancelled(context);
    const document = parse(source) as unknown as ConversionNode;
    const linkedStyles = new Set<string>();
    const styleReplacements = new Map<ConversionNode, ConversionNode>();
    const rawCssCache = new Map<string, Promise<string>>();
    const readCss = (relativePath: string): Promise<string> => {
      const existing = rawCssCache.get(relativePath);
      if (existing) {
        return existing;
      }
      const pending = this.fileSystem
        .readBytes(path.join(pack.directory, ...relativePath.split("/")))
        .then((bytes) => {
          throwIfAnalysisCancelled(context);
          return bytes.toString("utf8");
        });
      rawCssCache.set(relativePath, pending);
      return pending;
    };

    let inlineCssFile: (
      relativePath: string,
      stack?: Set<string>,
    ) => Promise<string>;
    const inlineCssText = async (
      sourceCss: string,
      relativePath: string,
      stack = new Set<string>(),
      allowImports = true,
    ): Promise<string> => {
      if (stack.has(relativePath)) {
        throw new Error(`Template CSS import cycle at ${relativePath}.`);
      }
      const nextStack = new Set(stack);
      nextStack.add(relativePath);
      const scanned = scanCss(sourceCss, { allowImports });
      const replacements: CssReplacement[] = [];
      for (const reference of scanned.imports) {
        throwIfAnalysisCancelled(context);
        const parsed = parsePackReference(reference.value, relativePath);
        if (parsed.kind !== "local" || !parsed.relativePath) {
          continue;
        }
        const imported = await inlineCssFile(parsed.relativePath, nextStack);
        const replacement = reference.media
          ? `@media ${reference.media} {\n${imported}\n}`
          : imported;
        replacements.push({
          start: reference.start,
          end: reference.end,
          value: replacement,
        });
      }
      for (const reference of scanned.urls) {
        const parsed = parsePackReference(reference.value, relativePath);
        if (parsed.kind !== "local" || !parsed.relativePath) {
          continue;
        }
        const destination = templateDestinations.get(parsed.relativePath);
        if (!destination) {
          continue;
        }
        replacements.push({
          start: reference.start,
          end: reference.end,
          value: `url("${destination}${parsed.suffix ?? ""}")`,
        });
      }
      return applyCssReplacements(sourceCss, replacements);
    };
    inlineCssFile = async (
      relativePath: string,
      stack = new Set<string>(),
    ): Promise<string> =>
      inlineCssText(
        await readCss(relativePath),
        relativePath,
        stack,
      );

    const nodes: ConversionNode[] = [];
    walkNodes(document, (node) => nodes.push(node));
    for (const node of nodes) {
      throwIfAnalysisCancelled(context);
      if (node.tagName?.toLowerCase() !== "link") {
        continue;
      }
      if (!STYLE_LINK_REL.test(attr(node, "rel") ?? "")) {
        continue;
      }
      const href = attr(node, "href") ?? "";
      const reference = parsePackReference(href, pack.manifest.entry);
      if (reference.kind !== "local" || !reference.relativePath) {
        appendFinding(
          findings,
          "info",
          "remote-template-style",
          "A remote template stylesheet remains an external reference.",
          href,
        );
        continue;
      }
      linkedStyles.add(reference.relativePath);
      let css = await inlineCssFile(reference.relativePath);
      throwIfAnalysisCancelled(context);
      const media = attr(node, "media")?.trim();
      if (media) {
        css = `@media ${media} {\n${css}\n}`;
      }
      const style = createElement("style");
      appendChild(style, {
        nodeName: "#text",
        value: styleElementText(css),
      });
      styleReplacements.set(node, style);
    }
    for (const [linkNode, styleNode] of styleReplacements) {
      const siblings = linkNode.parentNode?.childNodes;
      const index = siblings?.indexOf(linkNode) ?? -1;
      if (siblings && index !== -1) {
        styleNode.parentNode = linkNode.parentNode;
        siblings.splice(index, 1, styleNode);
      }
    }

    // Template validation permits declarative inline CSS. Resolve its local
    // imports and assets with the same pack-relative policy as linked styles.
    for (const node of nodes) {
      if (node.tagName?.toLowerCase() === "style") {
        const css = (node.childNodes ?? [])
          .filter((child) => child.nodeName === "#text")
          .map((child) => child.value ?? "")
          .join("");
        setText(
          node,
          styleElementText(
            await inlineCssText(css, pack.manifest.entry),
          ),
        );
      }
      const inlineStyle = attr(node, "style");
      if (inlineStyle !== undefined) {
        setAttr(
          node,
          "style",
          await inlineCssText(
            inlineStyle,
            pack.manifest.entry,
            new Set<string>(),
            false,
          ),
        );
      }
    }

    const head =
      firstNode(document, (node) => node.tagName?.toLowerCase() === "head") ??
      document;
    for (const stylePath of pack.manifest.styles) {
      if (linkedStyles.has(stylePath)) {
        continue;
      }
      const style = createElement("style");
      appendChild(style, {
        nodeName: "#text",
        value: styleElementText(await inlineCssFile(stylePath)),
      });
      appendChild(head, style);
    }

    const contentSlot = firstNode(
      document,
      (node) => attr(node, "data-html-writer-content") !== undefined,
    );
    if (!contentSlot) {
      throw new Error("The validated template content slot disappeared.");
    }
    const fragment = parseFragment(semanticHtml) as unknown as ConversionNode;
    const semanticNodes = new WeakSet<object>();
    walkNodes(fragment, (node) => semanticNodes.add(node));
    contentSlot.childNodes = [];
    for (const child of fragment.childNodes ?? []) {
      appendChild(contentSlot, child);
    }
    removeAttr(contentSlot, "data-html-writer-content");

    const metadataValues: Record<string, string | undefined> = {
      title: metadata.title,
      description: metadata.description,
      author: metadata.author,
      date: metadata.date,
    };
    const metadataNodes: ConversionNode[] = [];
    walkNodes(document, (node) => {
      if (attr(node, "data-html-writer-field") !== undefined) {
        metadataNodes.push(node);
      }
    });
    let titleTargetAssigned = false;
    for (const node of metadataNodes) {
      const field = attr(node, "data-html-writer-field") ?? "";
      const value = metadataValues[field];
      if (!value) {
        removeNode(node);
        continue;
      }
      removeAttr(node, "data-html-writer-field");
      if (node.tagName?.toLowerCase() === "meta") {
        setAttr(node, "content", value);
      } else {
        setText(node, value);
        const tagName = node.tagName?.toLowerCase();
        if (
          field === "title" &&
          tagName !== "title" &&
          !titleTargetAssigned
        ) {
          setAttr(node, "id", titleHeadingId);
          titleTargetAssigned = true;
        }
        if (node.tagName?.toLowerCase() === "time" && field === "date") {
          setAttr(node, "datetime", value);
        }
      }
    }
    if (metadata.title && !titleTargetAssigned) {
      const visibleTitle = createElement("h1", [
        { name: "id", value: titleHeadingId },
      ]);
      setText(visibleTitle, metadata.title);
      contentSlot.childNodes ??= [];
      visibleTitle.parentNode = contentSlot;
      contentSlot.childNodes.unshift(visibleTitle);
    }

    const html = firstNode(
      document,
      (node) => node.tagName?.toLowerCase() === "html",
    );
    if (html) {
      setAttr(html, "lang", metadata.lang ?? "en");
    }
    let title = firstNode(
      document,
      (node) => node.tagName?.toLowerCase() === "title",
    );
    if (!title) {
      title = createElement("title");
      appendChild(head, title);
    }
    setText(title, metadata.title ?? "Untitled Document");

    for (const field of ["description", "author", "date"] as const) {
      const value = metadata[field];
      const existing = firstNode(
        document,
        (node) =>
          node.tagName?.toLowerCase() === "meta" &&
          attr(node, "name")?.toLowerCase() === field,
      );
      if (!value) {
        if (existing) {
          removeNode(existing);
        }
        continue;
      }
      const meta =
        existing ??
        createElement("meta", [
          { name: "name", value: field },
        ]);
      setAttr(meta, "content", value);
      if (!existing) {
        appendChild(head, meta);
      }
    }

    walkNodes(document, (node) => {
      if (!node.tagName || semanticNodes.has(node)) {
        return;
      }
      const fromPath = pack.manifest.entry;
      for (const attribute of node.attrs ?? []) {
        const name = attribute.name.toLowerCase();
        if (
          !["cite", "data", "href", "poster", "src", "xlink:href"].includes(name) ||
          (node.tagName.toLowerCase() === "link" &&
            STYLE_LINK_REL.test(attr(node, "rel") ?? ""))
        ) {
          continue;
        }
        const reference = parsePackReference(attribute.value, fromPath);
        if (reference.kind === "local" && reference.relativePath) {
          const destination = templateDestinations.get(reference.relativePath);
          if (destination) {
            attribute.value = `${destination}${reference.suffix ?? ""}`;
          }
        }
      }
      const srcset = attr(node, "srcset");
      if (srcset !== undefined) {
        const rewritten = srcset
          .split(",")
          .map((candidate) => {
            const trimmed = candidate.trim();
            const separator = trimmed.search(/\s/);
            const url = separator === -1 ? trimmed : trimmed.slice(0, separator);
            const descriptor = separator === -1 ? "" : trimmed.slice(separator);
            const reference = parsePackReference(url, fromPath);
            if (reference.kind !== "local" || !reference.relativePath) {
              return candidate;
            }
            const destination = templateDestinations.get(reference.relativePath);
            return destination
              ? `${destination}${reference.suffix ?? ""}${descriptor}`
              : candidate;
          })
          .join(", ");
        setAttr(node, "srcset", rewritten);
      }
    });

    throwIfAnalysisCancelled(context);
    return serialize(document as never);
  }

  private assertNotCancelled(conversionId: ConversionId): void {
    if (this.cancelledConversions.has(conversionId)) {
      throw new ConversionCancelledError();
    }
  }

  private async validateRecord(record: ConversionRecord): Promise<boolean> {
    if ((await this.canonicalWorkspaceRoot()) !== record.workspaceRoot) {
      return false;
    }
    if (record.sourceBinding.kind === "document") {
      const material = await this.documentMaterial(
        record.sourceBinding.documentId,
      );
      if (material.signature !== record.sourceBinding.signature) {
        return false;
      }
    } else {
      const source = this.requireSource(record.sourceBinding.handle);
      if (source.path !== record.sourceBinding.path) {
        return false;
      }
      const current = await this.readStableFile(source.path);
      if (current.signature !== record.sourceBinding.signature) {
        return false;
      }
    }

    if (record.templateBinding) {
      const pack = await this.templates.getTemplate(record.templateBinding.id);
      if (
        (await this.templateFingerprint(pack)) !==
        record.templateBinding.fingerprint
      ) {
        return false;
      }
    }

    for (const copy of record.copies) {
      const bytes = await this.fileSystem.readBytes(copy.sourcePath);
      if (bytes.byteLength !== copy.bytes || sha256(bytes) !== copy.sourceHash) {
        return false;
      }
    }

    if (record.destinationBinding.exists) {
      if (!record.destinationBinding.revision) {
        return false;
      }
      try {
        const current = await this.fileSystem.fileRevision(
          record.destination.path,
        );
        if (!revisionsMatch(current, record.destinationBinding.revision)) {
          return false;
        }
      } catch {
        return false;
      }
    } else if (await pathExists(this.fileSystem, record.destination.path)) {
      return false;
    }

    if (
      record.assetRoot &&
      record.copies.length > 0 &&
      (await pathExists(this.fileSystem, record.assetRoot))
    ) {
      return false;
    }
    return true;
  }
}
