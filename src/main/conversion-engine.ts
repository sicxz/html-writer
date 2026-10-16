import type {
  Element as HastElement,
  Root as HastRoot,
  RootContent as HastContent,
  Text as HastText,
} from "hast";
import type { Schema as SanitizeSchema } from "hast-util-sanitize";
import type { Root as MdastRoot } from "mdast";
import rehypeParse from "rehype-parse";
import rehypeSanitize from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import { parseDocument } from "yaml";

import type {
  ConversionAsset,
  ConversionFinding,
  ConversionSeverity,
} from "../shared/contracts";
import {
  isSafeImageSource,
  isSafeLinkHref,
  isSafePassiveRemoteAssetUrl,
} from "../shared/security";

const PORTABLE_METADATA_KEYS = ["title", "description", "author", "date", "lang"] as const;
const PORTABLE_METADATA_SET = new Set<string>(PORTABLE_METADATA_KEYS);
const MAX_FRONT_MATTER_BYTES = 64 * 1024;
const MAX_METADATA_VALUE_LENGTH = 8 * 1024;

const HTML_DROP_TAGS = new Set([
  "base",
  "button",
  "canvas",
  "embed",
  "form",
  "iframe",
  "input",
  "math",
  "nav",
  "noscript",
  "object",
  "script",
  "select",
  "style",
  "svg",
  "template",
  "textarea",
]);

const HTML_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "ul",
]);

const CONTENT_ROOT_TAGS = new Set([
  "body",
  "main",
  "article",
  "section",
  "aside",
  "div",
  "header",
  "footer",
]);

const SIMPLE_TABLE_BLOCKS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "div",
  "dl",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

export interface PortableMetadata {
  title?: string;
  description?: string;
  author?: string;
  date?: string;
  lang?: string;
}

export interface HtmlContentRoot {
  id: string;
  tagName: string;
  selector: string;
  label: string;
  textPreview: string;
  startOffset?: number;
  endOffset?: number;
}

export interface HtmlToMarkdownOptions {
  contentRootId?: string;
  contentRootSelector?: string;
  includeFrontMatter?: boolean;
}

export interface MarkdownToHtmlOptions {
  filename?: string;
}

export interface HtmlToMarkdownResult {
  content: string;
  metadata: PortableMetadata;
  findings: ConversionFinding[];
  assets: ConversionAsset[];
  rootCandidates: HtmlContentRoot[];
  selectedRoot?: HtmlContentRoot;
}

export interface MarkdownToHtmlResult {
  content: string;
  metadata: PortableMetadata;
  title: string;
  titleHeadingId: string;
  findings: ConversionFinding[];
  assets: ConversionAsset[];
}

interface MdNode {
  type: string;
  children?: MdNode[];
  value?: string;
  depth?: number;
  url?: string;
  title?: string | null;
  alt?: string;
  ordered?: boolean;
  start?: number | null;
  spread?: boolean;
  checked?: boolean | null;
  align?: Array<"left" | "right" | "center" | null>;
  identifier?: string;
  label?: string;
  lang?: string | null;
  meta?: string | null;
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

interface InternalRootCandidate {
  summary: HtmlContentRoot;
  element: HastElement;
  domId?: string;
}

interface HtmlConversionContext {
  findings: FindingCollector;
  assets: AssetCollector;
}

class FindingCollector {
  readonly findings: ConversionFinding[] = [];
  private readonly dedupe = new Set<string>();

  add(
    severity: ConversionSeverity,
    code: string,
    message: string,
    source?: string,
    dedupeKey = `${code}:${source ?? ""}`,
  ): void {
    if (this.dedupe.has(dedupeKey)) {
      return;
    }

    this.dedupe.add(dedupeKey);
    const finding: ConversionFinding = {
      id: `${code}-${this.findings.length + 1}`,
      severity,
      code,
      message,
    };
    if (source !== undefined) {
      finding.source = source;
    }
    this.findings.push(finding);
  }
}

class AssetCollector {
  readonly assets: ConversionAsset[] = [];
  private readonly seen = new Set<string>();

  add(source: string): void {
    const remote = isSafePassiveRemoteAssetUrl(source);
    const key = `${remote ? "remote" : "content"}:${source}`;
    if (this.seen.has(key)) {
      return;
    }
    this.seen.add(key);
    this.assets.push({
      kind: remote ? "remote" : "content",
      source,
      status: remote ? "reference" : "copy",
    });
  }
}

function isHastElement(node: HastContent | HastRoot): node is HastElement {
  return node.type === "element";
}

function isHastText(node: HastContent | HastRoot): node is HastText {
  return node.type === "text";
}

function propertyValue(element: HastElement, name: string): unknown {
  return element.properties[name];
}

function propertyString(element: HastElement, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = propertyValue(element, name);
    if (typeof value === "string") {
      return value;
    }
    if (typeof value === "number") {
      return String(value);
    }
    if (Array.isArray(value)) {
      return value.map(String).join(" ");
    }
  }
  return undefined;
}

function propertyBoolean(element: HastElement, ...names: string[]): boolean {
  for (const name of names) {
    const value = propertyValue(element, name);
    if (value === true || value === "" || value === name) {
      return true;
    }
    if (typeof value === "string" && value.toLowerCase() === "true") {
      return true;
    }
  }
  return false;
}

function classNames(element: HastElement): string[] {
  const value = propertyValue(element, "className");
  if (Array.isArray(value)) {
    return value.map(String);
  }
  if (typeof value === "string") {
    return value.split(/\s+/).filter(Boolean);
  }
  return [];
}

function normalizedText(value: string): string {
  return value.replaceAll("\u00a0", " ").replace(/\s+/g, " ");
}

function textContent(node: HastContent | HastRoot): string {
  if (isHastText(node)) {
    return node.value;
  }
  if ("children" in node) {
    return node.children.map((child) => textContent(child)).join("");
  }
  return "";
}

function readableText(node: HastContent | HastRoot): string {
  return normalizedText(textContent(node)).trim();
}

function walkHast(
  node: HastRoot | HastContent,
  visitor: (node: HastRoot | HastContent, parent?: HastRoot | HastElement) => void,
  parent?: HastRoot | HastElement,
): void {
  visitor(node, parent);
  if ("children" in node) {
    for (const child of node.children) {
      walkHast(child, visitor, node);
    }
  }
}

function findElements(
  root: HastRoot | HastElement,
  predicate: (element: HastElement) => boolean,
): HastElement[] {
  const matches: HastElement[] = [];
  walkHast(root, (node) => {
    if (isHastElement(node) && predicate(node)) {
      matches.push(node);
    }
  });
  return matches;
}

function firstElement(
  root: HastRoot | HastElement,
  predicate: (element: HastElement) => boolean,
): HastElement | undefined {
  return findElements(root, predicate)[0];
}

function extractHtmlMetadata(root: HastRoot): PortableMetadata {
  const metadata: PortableMetadata = {};
  const html = firstElement(root, (element) => element.tagName === "html");
  const title = firstElement(root, (element) => element.tagName === "title");
  const titleText = title ? readableText(title) : "";
  if (titleText) {
    metadata.title = titleText.slice(0, MAX_METADATA_VALUE_LENGTH);
  }

  const metaElements = findElements(root, (element) => element.tagName === "meta");
  const readMeta = (...names: string[]): string | undefined => {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    for (const meta of metaElements) {
      const key = propertyString(meta, "name", "property")?.toLowerCase();
      const content = propertyString(meta, "content")?.trim();
      if (key && wanted.has(key) && content) {
        return content.slice(0, MAX_METADATA_VALUE_LENGTH);
      }
    }
    return undefined;
  };

  metadata.description = readMeta("description", "og:description");
  metadata.author = readMeta("author", "article:author");
  metadata.date = readMeta("date", "article:published_time", "datepublished");
  const lang = html ? propertyString(html, "lang")?.trim() : undefined;
  if (lang) {
    metadata.lang = lang.slice(0, MAX_METADATA_VALUE_LENGTH);
  }
  return compactMetadata(metadata);
}

function compactMetadata(metadata: PortableMetadata): PortableMetadata {
  const compact: PortableMetadata = {};
  for (const key of PORTABLE_METADATA_KEYS) {
    const value = metadata[key]?.trim();
    if (value) {
      compact[key] = value;
    }
  }
  return compact;
}

function buildRootCandidates(root: HastRoot): InternalRootCandidate[] {
  const idCounts = new Map<string, number>();
  walkHast(root, (node) => {
    if (!isHastElement(node)) {
      return;
    }
    const domId = propertyString(node, "id");
    if (domId) {
      idCounts.set(domId, (idCounts.get(domId) ?? 0) + 1);
    }
  });

  const candidates: InternalRootCandidate[] = [];
  walkHast(root, (node) => {
    if (!isHastElement(node)) {
      return;
    }
    const domId = propertyString(node, "id");
    const preview = readableText(node);
    const hasPortableMedia = findElements(
      node,
      (element) =>
        ["img", "audio", "video"].includes(element.tagName) &&
        Boolean(propertyString(element, "src")),
    ).length > 0;
    const hasExportableContent = preview.length > 0 || hasPortableMedia;
    const eligibleContainer =
      CONTENT_ROOT_TAGS.has(node.tagName) || node.tagName.includes("-");
    const isNamedContainer = ["body", "main", "article", "section", "aside"].includes(node.tagName);
    const isUniqueIdContainer =
      Boolean(domId) &&
      idCounts.get(domId ?? "") === 1 &&
      eligibleContainer &&
      !HTML_DROP_TAGS.has(node.tagName);
    if (
      !hasExportableContent ||
      (!isNamedContainer && !isUniqueIdContainer)
    ) {
      return;
    }

    const selector = domId && idCounts.get(domId) === 1 ? `#${domId}` : node.tagName;
    const summary: HtmlContentRoot = {
      id: `root-${candidates.length + 1}`,
      tagName: node.tagName,
      selector,
      label:
        node.tagName === "body"
          ? "Document body"
          : `${node.tagName[0]?.toUpperCase() ?? ""}${node.tagName.slice(1)}${
              domId ? ` #${domId}` : ""
            }`,
      textPreview: preview.length > 120 ? `${preview.slice(0, 117)}…` : preview,
    };
    const startOffset = node.position?.start.offset;
    const endOffset = node.position?.end.offset;
    if (startOffset !== undefined) {
      summary.startOffset = startOffset;
    }
    if (endOffset !== undefined) {
      summary.endOffset = endOffset;
    }
    candidates.push({ summary, element: node, domId });
  });
  return candidates;
}

function selectDefaultRoot(candidates: InternalRootCandidate[]): InternalRootCandidate | undefined {
  const mains = candidates.filter((candidate) => candidate.element.tagName === "main");
  if (mains.length === 1) {
    return mains[0];
  }
  const articles = candidates.filter((candidate) => candidate.element.tagName === "article");
  if (articles.length === 1) {
    return articles[0];
  }
  return candidates.find((candidate) => candidate.element.tagName === "body");
}

function selectExplicitRoot(
  candidates: InternalRootCandidate[],
  options: HtmlToMarkdownOptions,
): InternalRootCandidate | undefined {
  const rootId = options.contentRootId?.trim();
  const selector = options.contentRootSelector?.trim();
  if (rootId) {
    const normalized = rootId.startsWith("#") ? rootId.slice(1) : rootId;
    return candidates.find(
      (candidate) =>
        candidate.summary.id === rootId ||
        candidate.summary.selector === rootId ||
        candidate.domId === normalized,
    );
  }
  if (!selector) {
    return selectDefaultRoot(candidates);
  }
  if (selector.startsWith("#")) {
    const domId = selector.slice(1);
    return candidates.find((candidate) => candidate.domId === domId);
  }
  const normalizedTag = selector.toLowerCase();
  const tagMatches = candidates.filter(
    (candidate) => candidate.element.tagName === normalizedTag,
  );
  return tagMatches.length === 1 ? tagMatches[0] : undefined;
}

function hasPresentationMarkup(root: HastRoot): boolean {
  let found = false;
  walkHast(root, (node) => {
    if (found || !isHastElement(node)) {
      return;
    }
    if (HTML_DROP_TAGS.has(node.tagName)) {
      found = true;
      return;
    }
    found = Object.keys(node.properties).some(
      (name) =>
        name === "className" ||
        name === "id" ||
        name === "style" ||
        name.toLowerCase().startsWith("on"),
    );
  });
  return found;
}

function appendInlineText(children: MdNode[], value: string): void {
  if (!value) {
    return;
  }
  const previous = children.at(-1);
  if (previous?.type === "text") {
    previous.value = `${previous.value ?? ""}${value}`;
  } else {
    children.push({ type: "text", value });
  }
}

function trimInlineEdge(children: MdNode[], edge: "start" | "end"): string {
  const index = edge === "start" ? 0 : children.length - 1;
  const node = children[index];
  if (!node) {
    return "";
  }
  if (node.type === "text") {
    const value = node.value ?? "";
    const trimmed = edge === "start" ? value.trimStart() : value.trimEnd();
    node.value = trimmed;
    return edge === "start"
      ? value.slice(0, value.length - trimmed.length)
      : value.slice(trimmed.length);
  }
  return node.children ? trimInlineEdge(node.children, edge) : "";
}

function cleanInlineChildren(children: MdNode[], trimOuterEdges = true): MdNode[] {
  const merged: MdNode[] = [];
  for (const child of children) {
    if (child.type === "text") {
      const value = normalizedText(child.value ?? "");
      if (!value) {
        continue;
      }
      appendInlineText(merged, value);
      continue;
    }
    if (child.children) {
      child.children = cleanInlineChildren(child.children, false);
      const leadingWhitespace = trimInlineEdge(child.children, "start");
      const trailingWhitespace = trimInlineEdge(child.children, "end");
      appendInlineText(merged, leadingWhitespace);
      merged.push(child);
      appendInlineText(merged, trailingWhitespace);
      continue;
    }
    merged.push(child);
  }
  if (trimOuterEdges) {
    trimInlineEdge(merged, "start");
    trimInlineEdge(merged, "end");
  }
  return merged.filter(
    (node) => node.type !== "text" || Boolean(node.value && node.value.length > 0),
  );
}

function isFootnoteReference(element: HastElement): boolean {
  if (element.tagName !== "sup") {
    return false;
  }
  return Boolean(
    firstElement(
      element,
      (child) =>
        child.tagName === "a" &&
        (propertyBoolean(child, "dataFootnoteRef") ||
          (propertyString(child, "href") ?? "").startsWith("#user-content-fn-")),
    ),
  );
}

function footnoteIdentifierFromReference(element: HastElement): string | undefined {
  const link = firstElement(element, (child) => child.tagName === "a");
  const href = link ? propertyString(link, "href") : undefined;
  if (!href) {
    return undefined;
  }
  const raw = href
    .replace(/^#user-content-fn-/, "")
    .replace(/^#fn-?/, "")
    .replace(/^#/, "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function mediaSource(element: HastElement): { safe?: string; unsafe: string[] } {
  const sources: string[] = [];
  const ownSource = propertyString(element, "src");
  if (ownSource) {
    sources.push(ownSource);
  }
  for (const sourceElement of findElements(element, (child) => child.tagName === "source")) {
    const source = propertyString(sourceElement, "src");
    if (source) {
      sources.push(source);
    }
  }
  const safe = sources.find((source) => isSafeHtmlAssetSource(source));
  return {
    safe,
    unsafe: sources.filter((source) => !isSafeHtmlAssetSource(source)),
  };
}

function isSafeHtmlAssetSource(source: string): boolean {
  if (isSafeImageSource(source)) {
    return true;
  }
  if (
    source !== source.trim() ||
    !source.startsWith("/") ||
    source.startsWith("//") ||
    source.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(source)
  ) {
    return false;
  }
  return !/^[A-Za-z][A-Za-z\d+.-]*:/.test(source.slice(1));
}

function htmlNodeToInline(node: HastContent, context: HtmlConversionContext): MdNode[] {
  if (isHastText(node)) {
    return [{ type: "text", value: normalizedText(node.value) }];
  }
  if (!isHastElement(node) || HTML_DROP_TAGS.has(node.tagName)) {
    return [];
  }

  const inlineChildren = (): MdNode[] =>
    cleanInlineChildren(
      node.children.flatMap((child) => htmlNodeToInline(child, context)),
      false,
    );

  switch (node.tagName) {
    case "strong":
    case "b":
      return [{ type: "strong", children: inlineChildren() }];
    case "em":
    case "i":
      return [{ type: "emphasis", children: inlineChildren() }];
    case "del":
    case "s":
    case "strike":
      return [{ type: "delete", children: inlineChildren() }];
    case "u":
      context.findings.add(
        "warning",
        "underline-flattened",
        "Underline was converted to plain text because portable Markdown has no underline syntax.",
      );
      return inlineChildren();
    case "br":
      return [{ type: "break" }];
    case "code":
      return [
        {
          type: "inlineCode",
          value: textContent(node).replace(/\r\n?/g, "\n").replaceAll("\n", " "),
        },
      ];
    case "a": {
      if (propertyBoolean(node, "dataFootnoteBackref")) {
        return [];
      }
      const href = propertyString(node, "href");
      const children = inlineChildren();
      if (!href || !isSafeLinkHref(href)) {
        if (href) {
          context.findings.add(
            "warning",
            "unsafe-link",
            "An unsafe link target was removed while its readable text was preserved.",
            href,
          );
        }
        return children;
      }
      return [
        {
          type: "link",
          url: href,
          title: propertyString(node, "title") ?? null,
          children,
        },
      ];
    }
    case "img": {
      const source = propertyString(node, "src");
      const alt = propertyString(node, "alt") ?? "";
      if (!source || !isSafeHtmlAssetSource(source)) {
        context.findings.add(
          "warning",
          "unsafe-image",
          "An image with a missing or unsafe source was omitted.",
          source,
        );
        return alt ? [{ type: "text", value: alt }] : [];
      }
      context.assets.add(source);
      if (isSafePassiveRemoteAssetUrl(source)) {
        context.findings.add(
          "info",
          "remote-image-reference",
          "A remote HTTPS image remains an external reference in the exported Markdown.",
          source,
        );
      }
      return [
        {
          type: "image",
          url: source,
          title: propertyString(node, "title") ?? null,
          alt,
        },
      ];
    }
    case "audio":
    case "video": {
      const source = mediaSource(node);
      for (const unsafe of source.unsafe) {
        context.findings.add(
          "warning",
          "unsafe-media-source",
          "An unsafe media source was omitted.",
          unsafe,
        );
      }
      if (!source.safe) {
        context.findings.add(
          "warning",
          "unsafe-media-source",
          "Media without a safe relative or HTTPS source was omitted.",
        );
        return [];
      }
      context.assets.add(source.safe);
      if (isSafePassiveRemoteAssetUrl(source.safe)) {
        context.findings.add(
          "info",
          "remote-media-reference",
          "A remote HTTPS media source remains an external link in the exported Markdown.",
          source.safe,
        );
      }
      const label = propertyString(node, "title")?.trim() || (node.tagName === "video" ? "Video" : "Audio");
      return [{ type: "link", url: source.safe, title: null, children: [{ type: "text", value: label }] }];
    }
    case "sup":
      if (isFootnoteReference(node)) {
        const identifier = footnoteIdentifierFromReference(node);
        if (identifier) {
          return [{ type: "footnoteReference", identifier, label: identifier }];
        }
      }
      return inlineChildren();
    default:
      return inlineChildren();
  }
}

function isKnownBlock(node: HastContent): boolean {
  return isHastElement(node) && HTML_BLOCK_TAGS.has(node.tagName);
}

function htmlChildrenToBlocks(
  children: HastContent[],
  context: HtmlConversionContext,
): MdNode[] {
  const blocks: MdNode[] = [];
  let pendingInline: MdNode[] = [];
  const flushInline = (): void => {
    const cleaned = cleanInlineChildren(pendingInline);
    if (cleaned.length > 0) {
      blocks.push({ type: "paragraph", children: cleaned });
    }
    pendingInline = [];
  };

  for (const child of children) {
    if (isKnownBlock(child)) {
      flushInline();
      blocks.push(...htmlNodeToBlocks(child, context));
      continue;
    }
    if (isHastText(child) && normalizedText(child.value).trim().length === 0) {
      continue;
    }
    pendingInline.push(...htmlNodeToInline(child, context));
  }
  flushInline();
  return blocks;
}

function findTaskState(element: HastElement): boolean | null {
  const dataState = propertyString(element, "dataTaskChecked", "data-task-checked");
  if (dataState === "true" || dataState === "checked") {
    return true;
  }
  if (dataState === "false" || dataState === "unchecked") {
    return false;
  }
  const checkbox = firstElement(
    element,
    (child) =>
      child.tagName === "input" &&
      (propertyString(child, "type") ?? "").toLowerCase() === "checkbox",
  );
  if (checkbox) {
    return propertyBoolean(checkbox, "checked");
  }
  const text = readableText(element);
  if (/^(?:☑|\[[xX]\])\s*/.test(text)) {
    return true;
  }
  if (/^(?:☐|\[\s\])\s*/.test(text)) {
    return false;
  }
  return null;
}

function stripTaskPrefix(nodes: MdNode[], checked: boolean | null): void {
  if (checked === null) {
    return;
  }
  const firstBlock = nodes[0];
  const firstInline = firstBlock?.children?.[0];
  if (firstInline?.type === "text") {
    firstInline.value = (firstInline.value ?? "").replace(/^(?:☑|☐|\[[xX ]\])\s*/, "");
  }
}

function convertHtmlList(element: HastElement, context: HtmlConversionContext): MdNode {
  const ordered = element.tagName === "ol";
  const startValue = Number.parseInt(propertyString(element, "start") ?? "", 10);
  const items = element.children
    .filter(
      (child): child is HastElement => isHastElement(child) && child.tagName === "li",
    )
    .map((item) => {
      const checked = findTaskState(item);
      const children = htmlChildrenToBlocks(item.children, context);
      stripTaskPrefix(children, checked);
      const result: MdNode = {
        type: "listItem",
        spread: children.length > 1,
        children: children.length > 0 ? children : [{ type: "paragraph", children: [] }],
      };
      if (checked !== null) {
        result.checked = checked;
      }
      return result;
    });
  return {
    type: "list",
    ordered,
    start: ordered && Number.isFinite(startValue) ? startValue : null,
    spread: false,
    children: items,
  };
}

function directTableRows(element: HastElement): HastElement[] {
  const rows: HastElement[] = [];
  const collect = (parent: HastElement): void => {
    for (const child of parent.children) {
      if (!isHastElement(child)) {
        continue;
      }
      if (child.tagName === "tr") {
        rows.push(child);
      } else if (["thead", "tbody", "tfoot"].includes(child.tagName)) {
        collect(child);
      }
    }
  };
  collect(element);
  return rows;
}

function directTableCells(row: HastElement): HastElement[] {
  return row.children.filter(
    (child): child is HastElement =>
      isHastElement(child) && (child.tagName === "th" || child.tagName === "td"),
  );
}

function tableCellIsComplex(cell: HastElement): boolean {
  const rowSpan = Number.parseInt(propertyString(cell, "rowSpan", "rowspan") ?? "1", 10);
  const colSpan = Number.parseInt(propertyString(cell, "colSpan", "colspan") ?? "1", 10);
  if (rowSpan > 1 || colSpan > 1) {
    return true;
  }
  return findElements(
    cell,
    (element) => element !== cell && SIMPLE_TABLE_BLOCKS.has(element.tagName),
  ).length > 0;
}

function convertHtmlTable(element: HastElement, context: HtmlConversionContext): MdNode {
  const rows = directTableRows(element);
  const cells = rows.map(directTableCells);
  const width = cells[0]?.length ?? 0;
  const rectangular =
    width > 0 && cells.length > 0 && cells.every((rowCells) => rowCells.length === width);
  const complex =
    !rectangular || cells.some((rowCells) => rowCells.some((cell) => tableCellIsComplex(cell)));

  if (!complex) {
    return {
      type: "table",
      align: Array.from({ length: width }, () => null),
      children: cells.map((rowCells) => ({
        type: "tableRow",
        children: rowCells.map((cell) => ({
          type: "tableCell",
          children: cleanInlineChildren(
            cell.children.flatMap((child) => htmlNodeToInline(child, context)),
          ),
        })),
      })),
    };
  }

  context.findings.add(
    "warning",
    "complex-table-flattened",
    "A table with spans, uneven rows, or nested blocks was converted to a readable row list.",
  );
  const headerValues = cells[0]?.map((cell) => readableText(cell)) ?? [];
  const listItems = cells.map((rowCells, rowIndex) => {
    const values = rowCells.map((cell) => readableText(cell));
    const value =
      rowIndex > 0 && headerValues.length === values.length
        ? values
            .map((cellValue, index) => `${headerValues[index] || `Column ${index + 1}`}: ${cellValue}`)
            .join("; ")
        : values.join(" | ");
    return {
      type: "listItem",
      spread: false,
      children: [{ type: "paragraph", children: [{ type: "text", value }] }],
    } satisfies MdNode;
  });
  return { type: "list", ordered: false, start: null, spread: false, children: listItems };
}

function isFootnoteSection(element: HastElement): boolean {
  return (
    element.tagName === "section" &&
    (propertyBoolean(element, "dataFootnotes") || classNames(element).includes("footnotes"))
  );
}

function convertFootnoteSection(
  element: HastElement,
  context: HtmlConversionContext,
): MdNode[] {
  const list = firstElement(element, (child) => child.tagName === "ol");
  if (!list) {
    return [];
  }
  return list.children
    .filter(
      (child): child is HastElement => isHastElement(child) && child.tagName === "li",
    )
    .map((item, index) => {
      const rawId = propertyString(item, "id") ?? String(index + 1);
      const identifier = rawId
        .replace(/^user-content-fn-/, "")
        .replace(/^fn-?/, "");
      return {
        type: "footnoteDefinition",
        identifier,
        label: identifier,
        children: htmlChildrenToBlocks(item.children, context),
      } satisfies MdNode;
    });
}

function htmlNodeToBlocks(node: HastContent, context: HtmlConversionContext): MdNode[] {
  if (isHastText(node)) {
    const value = normalizedText(node.value).trim();
    return value ? [{ type: "paragraph", children: [{ type: "text", value }] }] : [];
  }
  if (!isHastElement(node) || HTML_DROP_TAGS.has(node.tagName)) {
    return [];
  }
  if (isFootnoteSection(node)) {
    return convertFootnoteSection(node, context);
  }

  switch (node.tagName) {
    case "p":
      return [
        {
          type: "paragraph",
          children: cleanInlineChildren(
            node.children.flatMap((child) => htmlNodeToInline(child, context)),
          ),
        },
      ];
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return [
        {
          type: "heading",
          depth: Number(node.tagName.slice(1)),
          children: cleanInlineChildren(
            node.children.flatMap((child) => htmlNodeToInline(child, context)),
          ),
        },
      ];
    case "blockquote":
      return [{ type: "blockquote", children: htmlChildrenToBlocks(node.children, context) }];
    case "ul":
    case "ol":
      return [convertHtmlList(node, context)];
    case "pre": {
      const code = firstElement(node, (child) => child.tagName === "code");
      const languageClass = code
        ? classNames(code).find((className) => className.startsWith("language-"))
        : undefined;
      return [
        {
          type: "code",
          lang: languageClass?.slice("language-".length) || null,
          meta: null,
          value: textContent(code ?? node).replace(/\n$/, ""),
        },
      ];
    }
    case "hr":
      return [{ type: "thematicBreak" }];
    case "table":
      return [convertHtmlTable(node, context)];
    case "img":
    case "audio":
    case "video": {
      const children = htmlNodeToInline(node, context);
      return children.length > 0 ? [{ type: "paragraph", children }] : [];
    }
    default:
      return htmlChildrenToBlocks(node.children, context);
  }
}

function mdastText(node: MdNode): string {
  if (typeof node.value === "string") {
    return node.value;
  }
  return (node.children ?? []).map(mdastText).join("");
}

function removeDuplicateTitleHeading(root: MdNode, title: string | undefined): void {
  if (!title || !root.children) {
    return;
  }
  const firstHeadingIndex = root.children.findIndex(
    (node) => node.type === "heading" && node.depth === 1,
  );
  if (firstHeadingIndex === -1) {
    return;
  }
  const heading = root.children[firstHeadingIndex];
  if (
    heading &&
    mdastText(heading).trim().normalize("NFKC").toLowerCase() ===
      title.trim().normalize("NFKC").toLowerCase()
  ) {
    root.children.splice(firstHeadingIndex, 1);
  }
}

function metadataYaml(metadata: PortableMetadata): string {
  const lines: string[] = [];
  for (const key of PORTABLE_METADATA_KEYS) {
    const value = metadata[key];
    if (!value) {
      continue;
    }
    // JSON double-quoted strings are valid YAML scalars and preserve the
    // metadata type even for values such as `123`, `true`, or `A: B`.
    lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

export function stringifyMarkdown(root: MdNode): string {
  const processor = unified()
    .use(remarkFrontmatter, ["yaml"])
    .use(remarkGfm)
    .use(remarkStringify, {
      bullet: "-",
      emphasis: "*",
      fences: true,
      listItemIndent: "one",
      rule: "-",
      strong: "*",
    });
  return String(processor.stringify(root as unknown as MdastRoot)).trimEnd();
}

function containsRawHtmlNode(node: MdNode): boolean {
  return node.type === "html" || (node.children ?? []).some(containsRawHtmlNode);
}

export function analyzeHtmlToMarkdown(
  source: string,
  options: HtmlToMarkdownOptions = {},
): HtmlToMarkdownResult {
  const findings = new FindingCollector();
  const assets = new AssetCollector();
  const tree = unified().use(rehypeParse).parse(source) as HastRoot;
  const metadata = extractHtmlMetadata(tree);
  const internalCandidates = buildRootCandidates(tree);
  const rootCandidates = internalCandidates.map((candidate) => candidate.summary);
  const selected = selectExplicitRoot(internalCandidates, options);

  if (!selected) {
    findings.add(
      "blocker",
      "content-root-not-found",
      options.contentRootId || options.contentRootSelector
        ? "The requested content root does not exist or is not unique."
        : "No eligible document content root could be found.",
    );
    return {
      content: "",
      metadata,
      findings: findings.findings,
      assets: assets.assets,
      rootCandidates,
    };
  }

  if (hasPresentationMarkup(tree)) {
    findings.add(
      "info",
      "html-presentation-removed",
      "CSS, classes, IDs, scripts, and layout-only markup are intentionally omitted from Markdown.",
    );
  }

  const context: HtmlConversionContext = { findings, assets };
  const root: MdNode = {
    type: "root",
    children: htmlChildrenToBlocks(selected.element.children, context),
  };

  if (options.includeFrontMatter) {
    removeDuplicateTitleHeading(root, metadata.title);
    const yaml = metadataYaml(metadata);
    if (yaml) {
      root.children = [{ type: "yaml", value: yaml }, ...(root.children ?? [])];
    }
  }

  if (containsRawHtmlNode(root)) {
    findings.add(
      "blocker",
      "raw-html-produced",
      "The conversion generated a raw HTML node and was stopped.",
    );
    return {
      content: "",
      metadata,
      findings: findings.findings,
      assets: assets.assets,
      rootCandidates,
      selectedRoot: selected.summary,
    };
  }

  return {
    content: stringifyMarkdown(root),
    metadata,
    findings: findings.findings,
    assets: assets.assets,
    rootCandidates,
    selectedRoot: selected.summary,
  };
}

export const convertHtmlToMarkdown = analyzeHtmlToMarkdown;

function walkMdast(
  node: MdNode,
  visitor: (node: MdNode, parent?: MdNode, index?: number) => void,
  parent?: MdNode,
  index?: number,
): void {
  visitor(node, parent, index);
  const children = node.children;
  if (!children) {
    return;
  }
  for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
    const child = children[childIndex];
    if (child) {
      walkMdast(child, visitor, node, childIndex);
    }
  }
}

function parsePortableFrontMatter(
  value: string,
  findings: FindingCollector,
): PortableMetadata {
  if (Buffer.byteLength(value, "utf8") > MAX_FRONT_MATTER_BYTES) {
    findings.add(
      "blocker",
      "front-matter-too-large",
      `YAML front matter exceeds the ${MAX_FRONT_MATTER_BYTES / 1024} KB safety limit.`,
    );
    return {};
  }

  const document = parseDocument(value, {
    prettyErrors: false,
    strict: true,
    uniqueKeys: true,
  });
  if (document.errors.length > 0) {
    findings.add(
      "blocker",
      "front-matter-invalid",
      `YAML front matter is invalid: ${document.errors[0]?.message ?? "unknown parse error"}.`,
    );
    return {};
  }

  let parsed: unknown;
  try {
    parsed = document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    findings.add(
      "blocker",
      "front-matter-invalid",
      `YAML front matter is invalid: ${
        error instanceof Error ? error.message : "aliases are not permitted"
      }.`,
    );
    return {};
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.getPrototypeOf(parsed) !== Object.prototype
  ) {
    findings.add(
      "blocker",
      "front-matter-invalid-type",
      "YAML front matter must be a simple key-value mapping.",
    );
    return {};
  }

  const metadata: PortableMetadata = {};
  for (const [key, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
    if (!PORTABLE_METADATA_SET.has(key)) {
      findings.add(
        "warning",
        "unknown-front-matter",
        `Unknown front matter field "${key}" was ignored.`,
        key,
      );
      continue;
    }
    if (typeof rawValue !== "string") {
      findings.add(
        "blocker",
        "front-matter-invalid-type",
        `Front matter field "${key}" must be a string.`,
        key,
      );
      continue;
    }
    if (rawValue.length > MAX_METADATA_VALUE_LENGTH) {
      findings.add(
        "blocker",
        "front-matter-value-too-large",
        `Front matter field "${key}" exceeds the safety limit.`,
        key,
      );
      continue;
    }
    const value = rawValue.trim();
    if (value) {
      metadata[key as keyof PortableMetadata] = value;
    }
  }
  return metadata;
}

function replaceChild(parent: MdNode, index: number, replacements: MdNode[]): void {
  parent.children?.splice(index, 1, ...replacements);
}

function escapeRawHtmlNodes(root: MdNode, findings: FindingCollector): void {
  const transform = (parent: MdNode): void => {
    const children = parent.children;
    if (!children) {
      return;
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (!child) {
        continue;
      }
      if (child.type === "html") {
        findings.add(
          "warning",
          "raw-html-escaped",
          "Raw HTML in Markdown was rendered as visible text instead of executable markup.",
        );
        const text: MdNode = { type: "text", value: child.value ?? "" };
        const replacement =
          parent.type === "root" ||
          parent.type === "blockquote" ||
          parent.type === "listItem" ||
          parent.type === "footnoteDefinition"
            ? [{ type: "paragraph", children: [text] } satisfies MdNode]
            : [text];
        replaceChild(parent, index, replacement);
        continue;
      }
      transform(child);
    }
  };
  transform(root);
}

function definitionMap(root: MdNode): Map<string, MdNode> {
  const definitions = new Map<string, MdNode>();
  walkMdast(root, (node) => {
    if (node.type === "definition" && typeof node.identifier === "string") {
      definitions.set(node.identifier.toLowerCase(), node);
    }
  });
  return definitions;
}

function registerImageAsset(source: string, assets: AssetCollector): void {
  if (isSafeImageSource(source)) {
    assets.add(source);
  }
}

function sanitizeMarkdownUrls(
  root: MdNode,
  findings: FindingCollector,
  assets: AssetCollector,
): void {
  const definitions = definitionMap(root);
  const transform = (parent: MdNode): void => {
    const children = parent.children;
    if (!children) {
      return;
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (!child) {
        continue;
      }
      if (child.type === "link") {
        if (!child.url || !isSafeLinkHref(child.url)) {
          findings.add(
            "warning",
            "unsafe-link",
            "An unsafe link target was removed while its readable text was preserved.",
            child.url,
          );
          replaceChild(parent, index, child.children ?? []);
          continue;
        }
      } else if (child.type === "image") {
        if (!child.url || !isSafeImageSource(child.url)) {
          findings.add(
            "warning",
            "unsafe-image",
            "An image with a missing, active, absolute, or escaping source was omitted.",
            child.url,
          );
          replaceChild(
            parent,
            index,
            child.alt ? [{ type: "text", value: child.alt }] : [],
          );
          continue;
        }
        registerImageAsset(child.url, assets);
      } else if (
        child.type === "linkReference" ||
        child.type === "imageReference"
      ) {
        const identifier =
          typeof child.identifier === "string" ? child.identifier.toLowerCase() : "";
        const definition = definitions.get(identifier);
        const url = definition?.url;
        const image = child.type === "imageReference";
        const safe = image
          ? Boolean(url && isSafeImageSource(url))
          : Boolean(url && isSafeLinkHref(url));
        if (!safe) {
          findings.add(
            "warning",
            image ? "unsafe-image" : "unsafe-link",
            image
              ? "An image with an unsafe reference target was omitted."
              : "An unsafe link reference was removed while its readable text was preserved.",
            url,
          );
          replaceChild(
            parent,
            index,
            image
              ? child.alt
                ? [{ type: "text", value: child.alt }]
                : []
              : child.children ?? [],
          );
          continue;
        }
        if (image && url) {
          registerImageAsset(url, assets);
        }
      }
      transform(child);
    }
  };
  transform(root);

  if (root.children) {
    root.children = root.children.filter((node) => {
      if (node.type !== "definition" || !node.url) {
        return true;
      }
      const safe = isSafeLinkHref(node.url) || isSafeImageSource(node.url);
      return safe;
    });
  }
}

function slugifyHeading(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/[\s-]+/g, "-");
  return slug || "section";
}

function assignHeadingIdsAndRewriteFragments(
  root: MdNode,
  titleTarget?: { sourceSlug: string; id: string },
): void {
  const counts = new Map<string, number>();
  const fragments = new Map<string, string>();
  if (titleTarget) {
    counts.set(titleTarget.sourceSlug, 1);
    fragments.set(titleTarget.sourceSlug, titleTarget.id);
    fragments.set(titleTarget.id, titleTarget.id);
  }
  walkMdast(root, (node) => {
    if (node.type !== "heading") {
      return;
    }
    const base = slugifyHeading(mdastText(node));
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    const sourceSlug = count === 0 ? base : `${base}-${count}`;
    const id = `hw-${sourceSlug}`;
    node.data = {
      ...(node.data ?? {}),
      hProperties: { ...(node.data?.hProperties ?? {}), id },
    };
    fragments.set(sourceSlug, id);
    fragments.set(id, id);
  });

  walkMdast(root, (node) => {
    if (
      (node.type !== "link" && node.type !== "definition") ||
      !node.url?.startsWith("#")
    ) {
      return;
    }
    let fragment = node.url.slice(1);
    try {
      fragment = decodeURIComponent(fragment);
    } catch {
      // Keep the literal fragment; the URL sanitizer has already rejected
      // malformed active schemes and this remains an inert local reference.
    }
    const target =
      fragments.get(fragment.toLowerCase()) ?? fragments.get(slugifyHeading(fragment));
    if (target) {
      node.url = `#${target}`;
    }
  });
}

function convertTaskListItems(root: MdNode): void {
  walkMdast(root, (node) => {
    if (node.type !== "listItem" || typeof node.checked !== "boolean") {
      return;
    }
    const checked = node.checked;
    const firstParagraph = node.children?.find((child) => child.type === "paragraph");
    const marker: MdNode = { type: "text", value: checked ? "☑ " : "☐ " };
    if (firstParagraph) {
      firstParagraph.children = [marker, ...(firstParagraph.children ?? [])];
    } else {
      node.children = [{ type: "paragraph", children: [marker] }, ...(node.children ?? [])];
    }
    node.data = {
      ...(node.data ?? {}),
      hProperties: {
        ...(node.data?.hProperties ?? {}),
        dataTaskChecked: checked ? "true" : "false",
      },
    };
    delete node.checked;
  });
}

function titleFromFilename(filename: string | undefined): string {
  if (!filename) {
    return "Untitled Document";
  }
  const basename = filename
    .replaceAll("\\", "/")
    .split("/")
    .at(-1)
    ?.replace(/\.(?:md|markdown)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!basename) {
    return "Untitled Document";
  }
  return basename.replace(/\b[\p{L}\p{N}]/gu, (character) => character.toUpperCase());
}

function firstLevelOneHeading(root: MdNode): MdNode | undefined {
  return root.children?.find((node) => node.type === "heading" && node.depth === 1);
}

const MARKDOWN_HTML_SCHEMA: SanitizeSchema = {
  tagNames: [
    "a",
    "blockquote",
    "br",
    "code",
    "del",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "img",
    "li",
    "ol",
    "p",
    "pre",
    "section",
    "span",
    "strong",
    "sup",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
  ],
  attributes: {
    a: [
      "href",
      "title",
      "ariaLabel",
      "ariaDescribedBy",
      ["id", /^user-content-fnref-[A-Za-z0-9_-]+$/],
      ["dataFootnoteRef", true],
      ["dataFootnoteBackref", ""],
    ],
    code: [["className", /^language-[A-Za-z0-9_-]+$/]],
    h1: [["id", /^hw-[\p{L}\p{N}_-]+$/u]],
    h2: [
      ["id", /^hw-[\p{L}\p{N}_-]+$/u, "footnote-label"],
      ["className", "sr-only"],
    ],
    h3: [["id", /^hw-[\p{L}\p{N}_-]+$/u]],
    h4: [["id", /^hw-[\p{L}\p{N}_-]+$/u]],
    h5: [["id", /^hw-[\p{L}\p{N}_-]+$/u]],
    h6: [["id", /^hw-[\p{L}\p{N}_-]+$/u]],
    img: ["src", "alt", "title"],
    li: [
      ["dataTaskChecked", "true", "false"],
      ["id", /^user-content-fn-[A-Za-z0-9_-]+$/],
    ],
    ol: ["start"],
    section: [["dataFootnotes", true], ["className", "footnotes"], "ariaLabelledBy"],
    span: [["className", "sr-only"]],
    sup: [],
    td: ["align"],
    th: ["align"],
  },
  clobber: [],
  protocols: {
    href: ["http", "https", "mailto", "tel"],
    src: ["https"],
  },
  strip: ["base", "embed", "form", "iframe", "input", "object", "script", "style", "template"],
};

function stringifySemanticHtml(root: MdNode): string {
  const hast = unified()
    .use(remarkRehype, {
      footnoteLabel: "Footnotes",
      footnoteBackLabel: "Back to content",
    })
    .runSync(root as unknown as MdastRoot);
  const sanitized = unified().use(rehypeSanitize, MARKDOWN_HTML_SCHEMA).runSync(hast);
  return String(
    unified()
      .use(rehypeStringify, { characterReferences: { useNamedReferences: true } })
      .stringify(sanitized),
  ).trim();
}

export function analyzeMarkdownToHtml(
  source: string,
  options: MarkdownToHtmlOptions = {},
): MarkdownToHtmlResult {
  const findings = new FindingCollector();
  const assets = new AssetCollector();
  const parser = unified().use(remarkParse).use(remarkFrontmatter, ["yaml"]).use(remarkGfm);
  const root = parser.parse(source) as unknown as MdNode;
  const yamlNodes = root.children?.filter((node) => node.type === "yaml") ?? [];
  let metadata: PortableMetadata = {};
  if (yamlNodes.length > 1) {
    findings.add(
      "blocker",
      "front-matter-invalid",
      "Only one YAML front matter block is permitted.",
    );
  }
  const yaml = yamlNodes[0];
  if (yaml?.value !== undefined) {
    metadata = parsePortableFrontMatter(yaml.value, findings);
  }
  if (root.children) {
    root.children = root.children.filter((node) => node.type !== "yaml");
  }

  escapeRawHtmlNodes(root, findings);
  sanitizeMarkdownUrls(root, findings, assets);

  const firstHeading = firstLevelOneHeading(root);
  const headingTitle = firstHeading ? mdastText(firstHeading).trim() : "";
  const title = metadata.title || headingTitle || titleFromFilename(options.filename);
  metadata = compactMetadata({ ...metadata, title });
  removeDuplicateTitleHeading(root, title);

  const titleSlug = slugifyHeading(title);
  const titleHeadingId = `hw-${titleSlug}`;
  assignHeadingIdsAndRewriteFragments(root, {
    sourceSlug: titleSlug,
    id: titleHeadingId,
  });
  convertTaskListItems(root);
  const content = stringifySemanticHtml(root);

  return {
    content,
    metadata,
    title,
    titleHeadingId,
    findings: findings.findings,
    assets: assets.assets,
  };
}

export const convertMarkdownToHtml = analyzeMarkdownToHtml;
