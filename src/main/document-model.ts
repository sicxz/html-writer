import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";

import {
  parse,
  parseFragment,
  type DefaultTreeAdapterTypes,
} from "parse5";

import { escapeHtmlText } from "../shared/html";
import { isSafeLinkHref } from "../shared/security";

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const ISLAND_ATTRIBUTE = "data-hw-island";
const SOURCE_NODE_ATTRIBUTE = "data-hw-source-node";

const EDITABLE_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "td",
  "th",
  "blockquote",
  "div",
  "figcaption",
]);

const INLINE_EDITABLE_TAGS = new Set(["cite", "span"]);

const INTERCHANGEABLE_BLOCK_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

const LIST_CONTAINER_TAGS = new Set(["ul", "ol"]);

const PASSIVE_MEDIA_TAGS = new Set([
  "img",
  "picture",
  "source",
  "track",
  "video",
  "audio",
]);

/**
 * Descendants of these elements never become editable islands. The list
 * includes active content, form controls, non-HTML namespaces, and document
 * metadata that either executes, submits, navigates, or has browser-owned
 * editing behavior.
 */
const UNSAFE_ANCESTOR_TAGS = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "form",
  "button",
  "input",
  "select",
  "option",
  "optgroup",
  "textarea",
  "datalist",
  "fieldset",
  "legend",
]);

/**
 * Active entries keep the containing prose locked. Passive media entries are
 * admitted only through source identities, rendered non-editable, and restored
 * from their original bytes rather than renderer-provided markup.
 */
const LOCKED_DESCENDANT_TAGS = new Set([
  ...UNSAFE_ANCESTOR_TAGS,
  "img",
  "picture",
  "source",
  "track",
  "video",
  "audio",
  "canvas",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "link",
  "meta",
  "base",
]);

const ALLOWED_SANITIZED_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "del",
  "code",
  "pre",
  "mark",
  "small",
  "sub",
  "sup",
  "blockquote",
  "ul",
  "ol",
  "li",
  "br",
  "a",
]);

const VOID_SANITIZED_TAGS = new Set(["br"]);

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const OPTIONAL_END_TAGS = new Set(["li"]);

const DROP_WITH_CONTENT_TAGS = new Set([
  ...LOCKED_DESCENDANT_TAGS,
  "frame",
  "frameset",
  "portal",
]);

type ElementNode = DefaultTreeAdapterTypes.Element;
type TemplateNode = DefaultTreeAdapterTypes.Template;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type TextNode = DefaultTreeAdapterTypes.TextNode;

export interface EditableIsland {
  readonly id: string;
  readonly tagName: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startTagEndOffset: number;
  readonly endTagStartOffset: number;
  readonly originalOuterHtml: string;
}

export interface DocumentModel {
  readonly source: string;
  readonly instrumentedHtml: string;
  readonly islands: readonly EditableIsland[];
  readonly readOnly: boolean;
  readonly readOnlyReason?: string;
}

export interface IslandSubmission {
  readonly islandId: string;
  readonly html: string;
}

export interface SourceRangePatch {
  readonly id: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly expectedSource: string;
  readonly replacement: string;
}

interface CandidateResult {
  islands: EditableIsland[];
  mappingFailure?: string;
}

interface SourceElementRecord {
  readonly id: string;
  readonly element: ElementNode;
  readonly tagName: string;
  readonly rawStartTag: string;
  readonly rawEndTag?: string;
  readonly required: boolean;
}

interface IslandSourceModel {
  readonly source: string;
  readonly root: ElementNode;
  readonly nodesById: ReadonlyMap<string, SourceElementRecord>;
  readonly nodesByElement: ReadonlyMap<ElementNode, SourceElementRecord>;
  readonly parentByElement: ReadonlyMap<ElementNode, ElementNode | undefined>;
}

interface IslandSourceContext extends IslandSourceModel {
  readonly submittedSourceNodes: ReadonlyMap<ElementNode, SourceElementRecord>;
}

function decodeSource(input: string | Uint8Array): {
  source: string;
  validUtf8: boolean;
} {
  if (typeof input === "string") {
    return { source: input, validUtf8: true };
  }

  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  try {
    // Validation and decoding are deliberately separate. Buffer decoding keeps
    // a leading UTF-8 BOM as U+FEFF, allowing a later UTF-8 encode to reproduce
    // the original bytes exactly.
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { source: bytes.toString("utf8"), validUtf8: true };
  } catch {
    return { source: bytes.toString("utf8"), validUtf8: false };
  }
}

function isElement(node: DefaultTreeAdapterTypes.Node): node is ElementNode {
  return "tagName" in node;
}

function isTextNode(node: DefaultTreeAdapterTypes.Node): node is TextNode {
  return node.nodeName === "#text" && "value" in node;
}

function childNodes(node: DefaultTreeAdapterTypes.Node): readonly ChildNode[] {
  return "childNodes" in node ? node.childNodes : [];
}

function isTemplateNode(
  node: DefaultTreeAdapterTypes.Node,
): node is TemplateNode {
  return (
    isElement(node) &&
    node.namespaceURI === HTML_NAMESPACE &&
    node.tagName === "template" &&
    "content" in node
  );
}

/**
 * Template descendants live on a separate document fragment in parse5's
 * default tree. Security scans must traverse that fragment as well as ordinary
 * childNodes or nested declarative shadow roots would be missed.
 */
function parsedTreeChildren(
  node: DefaultTreeAdapterTypes.Node,
): readonly DefaultTreeAdapterTypes.Node[] {
  if (isTemplateNode(node)) {
    return [...node.childNodes, ...node.content.childNodes];
  }
  return childNodes(node);
}

function isCustomElement(tagName: string): boolean {
  return tagName.includes("-");
}

function isEditableElement(element: ElementNode, hasEditableBlockAncestor: boolean): boolean {
  return (
    element.namespaceURI === HTML_NAMESPACE &&
    (EDITABLE_TAGS.has(element.tagName) ||
      (!hasEditableBlockAncestor &&
        (INLINE_EDITABLE_TAGS.has(element.tagName) ||
          isCustomElement(element.tagName))))
  );
}

function containsVisibleText(element: ElementNode): boolean {
  const pending: DefaultTreeAdapterTypes.Node[] = [...element.childNodes];

  while (pending.length > 0) {
    const node = pending.pop()!;
    if (isTextNode(node) && node.value.trim().length > 0) {
      return true;
    }
    pending.push(...childNodes(node));
  }

  return false;
}

function containsLockedDescendant(element: ElementNode): boolean {
  const pending: DefaultTreeAdapterTypes.Node[] = [...element.childNodes];

  while (pending.length > 0) {
    const node = pending.pop()!;
    if (isElement(node)) {
      if (
        node.namespaceURI !== HTML_NAMESPACE ||
        (LOCKED_DESCENDANT_TAGS.has(node.tagName) &&
          !PASSIVE_MEDIA_TAGS.has(node.tagName))
      ) {
        return true;
      }
    }
    pending.push(...childNodes(node));
  }

  return false;
}

function sourceTagMatches(source: string, rawOffset: number, expectedTagName: string): boolean {
  const candidate = source.slice(rawOffset, rawOffset + expectedTagName.length + 3);
  return new RegExp(`^</?${expectedTagName}(?:\\s|>|/)`, "i").test(candidate);
}

function mapElement(source: string, element: ElementNode): EditableIsland | string {
  const location = element.sourceCodeLocation;
  if (!location?.startTag || !location.endTag) {
    return `The <${element.tagName}> element does not have complete source locations.`;
  }

  const { startOffset, endOffset } = location;
  if (
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset > source.length ||
    startOffset >= endOffset ||
    location.startTag.startOffset !== startOffset ||
    location.endTag.endOffset !== endOffset ||
    location.startTag.endOffset > location.endTag.startOffset ||
    !sourceTagMatches(source, location.startTag.startOffset, element.tagName) ||
    !sourceTagMatches(source, location.endTag.startOffset, element.tagName)
  ) {
    return `The <${element.tagName}> element has ambiguous source locations.`;
  }

  return {
    id: `hw-${startOffset.toString(36)}-${endOffset.toString(36)}`,
    tagName: element.tagName,
    startOffset,
    endOffset,
    startTagEndOffset: location.startTag.endOffset,
    endTagStartOffset: location.endTag.startOffset,
    originalOuterHtml: source.slice(startOffset, endOffset),
  };
}

function collectEditableIslands(
  source: string,
  document: DefaultTreeAdapterTypes.Document,
): CandidateResult {
  const islands: EditableIsland[] = [];
  let mappingFailure: string | undefined;

  /**
   * Post-order traversal makes nested editable blocks the islands. Therefore a
   * blockquote containing two paragraphs yields two independent, non-
   * overlapping paragraph islands, while a text-only blockquote is one island.
   */
  function visit(
    node: DefaultTreeAdapterTypes.Node,
    unsafeAncestor: boolean,
    hasEditableBlockAncestor: boolean,
  ): number {
    if (!isElement(node)) {
      let descendantIslandCount = 0;
      for (const child of childNodes(node)) {
        descendantIslandCount += visit(child, unsafeAncestor, hasEditableBlockAncestor);
      }
      return descendantIslandCount;
    }

    const unsafeHere =
      unsafeAncestor ||
      node.namespaceURI !== HTML_NAMESPACE ||
      UNSAFE_ANCESTOR_TAGS.has(node.tagName);

    // Lists are structural editing units. Mapping the outermost safe list
    // before descending keeps Enter-created or deleted <li> siblings inside a
    // single revision-bound source range, including any nested lists.
    if (
      !unsafeHere &&
      LIST_CONTAINER_TAGS.has(node.tagName) &&
      containsVisibleText(node) &&
      !containsLockedDescendant(node)
    ) {
      const mapped = mapElement(source, node);
      if (typeof mapped === "string") {
        mappingFailure ??= mapped;
      } else {
        islands.push(mapped);
      }
      return 1;
    }

    let descendantIslandCount = 0;
    const isEditableBlock =
      !unsafeHere &&
      node.namespaceURI === HTML_NAMESPACE &&
      EDITABLE_TAGS.has(node.tagName);
    for (const child of node.childNodes) {
      descendantIslandCount += visit(
        child,
        unsafeHere,
        hasEditableBlockAncestor || isEditableBlock,
      );
    }

    if (
      !unsafeHere &&
      descendantIslandCount === 0 &&
      isEditableElement(node, hasEditableBlockAncestor) &&
      containsVisibleText(node) &&
      !containsLockedDescendant(node)
    ) {
      const mapped = mapElement(source, node);
      if (typeof mapped === "string") {
        mappingFailure ??= mapped;
      } else {
        islands.push(mapped);
        return 1;
      }
    }

    return descendantIslandCount;
  }

  visit(document, false, false);
  islands.sort((left, right) => left.startOffset - right.startOffset);

  for (let index = 1; index < islands.length; index += 1) {
    const previous = islands[index - 1]!;
    const current = islands[index]!;
    if (current.startOffset < previous.endOffset) {
      mappingFailure ??= "Editable source ranges overlap.";
      break;
    }
  }

  return mappingFailure ? { islands: [], mappingFailure } : { islands };
}

function sourceNodeId(startOffset: number, endOffset: number): string {
  return `hwn-${startOffset.toString(36)}-${endOffset.toString(36)}`;
}

function attributeMarkerRange(
  source: string,
  element: ElementNode,
  attributeName: string,
  attributeValue: string,
  patchId: string,
): SourceRangePatch {
  const markerLocation = element.sourceCodeLocation?.attrs?.[attributeName];
  const replacement = `${attributeName}="${attributeValue}"`;

  if (markerLocation) {
    return {
      id: patchId,
      startOffset: markerLocation.startOffset,
      endOffset: markerLocation.endOffset,
      expectedSource: source.slice(markerLocation.startOffset, markerLocation.endOffset),
      replacement,
    };
  }

  const startTagEndOffset = element.sourceCodeLocation?.startTag?.endOffset;
  if (startTagEndOffset === undefined) {
    throw new Error(`Cannot instrument <${element.tagName}> without a mapped start tag.`);
  }
  let insertionOffset = startTagEndOffset - 1;
  if (source[insertionOffset - 1] === "/") {
    insertionOffset -= 1;
  }

  return {
    id: patchId,
    startOffset: insertionOffset,
    endOffset: insertionOffset,
    expectedSource: "",
    replacement: ` ${replacement}`,
  };
}

function markerRange(
  source: string,
  element: ElementNode,
  island: EditableIsland,
): SourceRangePatch {
  return attributeMarkerRange(
    source,
    element,
    ISLAND_ATTRIBUTE,
    island.id,
    `instrument-${island.id}`,
  );
}

function sourceNodeMarkerRange(source: string, element: ElementNode): SourceRangePatch | undefined {
  const location = element.sourceCodeLocation;
  if (!location?.startTag) {
    return undefined;
  }

  const id = sourceNodeId(location.startOffset, location.endOffset);
  return attributeMarkerRange(
    source,
    element,
    SOURCE_NODE_ATTRIBUTE,
    id,
    `instrument-${id}`,
  );
}

function passiveMediaLockRange(source: string, element: ElementNode): SourceRangePatch | undefined {
  const location = element.sourceCodeLocation;
  if (!location?.startTag || !PASSIVE_MEDIA_TAGS.has(element.tagName)) {
    return undefined;
  }

  const id = sourceNodeId(location.startOffset, location.endOffset);
  return attributeMarkerRange(
    source,
    element,
    "contenteditable",
    "false",
    `instrument-lock-${id}`,
  );
}

function instrumentSource(
  source: string,
  document: DefaultTreeAdapterTypes.Document,
  islands: readonly EditableIsland[],
): string {
  if (islands.length === 0) {
    return source;
  }

  const byRange = new Map(islands.map((island) => [`${island.startOffset}:${island.endOffset}`, island]));
  const patches: SourceRangePatch[] = [];

  function visit(node: DefaultTreeAdapterTypes.Node): void {
    if (isElement(node)) {
      const location = node.sourceCodeLocation;
      if (location) {
        const island = byRange.get(`${location.startOffset}:${location.endOffset}`);
        if (island) {
          patches.push(markerRange(source, node, island));
          const pending: DefaultTreeAdapterTypes.Node[] = [...node.childNodes];
          while (pending.length > 0) {
            const descendant = pending.pop()!;
            if (isElement(descendant)) {
              const marker = sourceNodeMarkerRange(source, descendant);
              if (marker) {
                patches.push(marker);
              }
              const mediaLock = passiveMediaLockRange(source, descendant);
              if (mediaLock) {
                patches.push(mediaLock);
              }
            }
            pending.push(...childNodes(descendant));
          }
          return;
        }
      }
    }

    for (const child of childNodes(node)) {
      visit(child);
    }
  }

  visit(document);
  return applyChangedSourceRanges(source, patches);
}

interface DeclarativeShadowDomResult {
  readonly found: boolean;
  readonly instrumentedHtml: string;
}

function serializedAttributeName(
  attribute: ElementNode["attrs"][number],
): string {
  return attribute.prefix
    ? `${attribute.prefix}:${attribute.name}`
    : attribute.name;
}

/**
 * Declarative Shadow DOM is attached by Chromium while the document is parsed,
 * before the isolated editor preload can discover or neutralize it. A closed
 * root would therefore leave visible content and native controls outside the
 * editor's locking and find surfaces.
 *
 * Rebuild each activating template's complete start tag instead of deleting
 * only parse5's winning attribute. HTML parsing discards duplicate attributes;
 * removing just the first `shadowrootmode` could expose a duplicate as active
 * when Chromium parses the instrumented copy. Rebuilding from parsed attributes
 * removes the active attribute and every discarded duplicate in one bounded
 * source-range patch. This modifies only the rendered copy.
 */
function neutralizeDeclarativeShadowDom(
  source: string,
  document: DefaultTreeAdapterTypes.Document,
): DeclarativeShadowDomResult {
  const patches: SourceRangePatch[] = [];
  let found = false;
  let hasUnmappableTemplate = false;
  const pending: DefaultTreeAdapterTypes.Node[] = [document];

  while (pending.length > 0) {
    const node = pending.pop()!;
    if (isTemplateNode(node)) {
      const shadowRootMode = node.attrs.find(
        (attribute) => attribute.name.toLowerCase() === "shadowrootmode",
      )?.value;
      if (
        shadowRootMode !== undefined &&
        (shadowRootMode.toLowerCase() === "open" ||
          shadowRootMode.toLowerCase() === "closed")
      ) {
        found = true;
        const startTag = node.sourceCodeLocation?.startTag;
        if (
          !startTag ||
          !Number.isSafeInteger(startTag.startOffset) ||
          !Number.isSafeInteger(startTag.endOffset) ||
          startTag.startOffset < 0 ||
          startTag.endOffset <= startTag.startOffset ||
          startTag.endOffset > source.length ||
          !sourceTagMatches(source, startTag.startOffset, "template")
        ) {
          hasUnmappableTemplate = true;
        } else {
          const safeAttributes = node.attrs
            .filter(
              (attribute) =>
                attribute.name.toLowerCase() !== "shadowrootmode",
            )
            .map(
              (attribute) =>
                ` ${serializedAttributeName(attribute)}="${escapeAttribute(attribute.value)}"`,
            )
            .join("");
          patches.push({
            id: `neutralize-shadow-root-${startTag.startOffset.toString(36)}`,
            startOffset: startTag.startOffset,
            endOffset: startTag.endOffset,
            expectedSource: source.slice(startTag.startOffset, startTag.endOffset),
            replacement: `<template${safeAttributes}>`,
          });
        }
      }
    }
    pending.push(...parsedTreeChildren(node));
  }

  if (!found) {
    return { found: false, instrumentedHtml: source };
  }

  if (hasUnmappableTemplate) {
    return { found: true, instrumentedHtml: escapeHtmlText(source) };
  }

  try {
    return {
      found: true,
      instrumentedHtml: applyChangedSourceRanges(source, patches),
    };
  } catch {
    // Rendering the source as escaped text is the final fail-closed fallback if
    // an unexpected source-location mismatch prevents surgical neutralization.
    return { found: true, instrumentedHtml: escapeHtmlText(source) };
  }
}

/**
 * Parses source into stable, non-overlapping editable islands.
 *
 * Invalid bytes or ambiguous source locations never produce editable ranges;
 * callers can still render the fail-closed `instrumentedHtml` copy, but must
 * keep the document read-only.
 */
export function buildDocumentModel(input: string | Uint8Array): DocumentModel {
  const decoded = decodeSource(input);
  let document: DefaultTreeAdapterTypes.Document;
  try {
    document = parse(decoded.source, { sourceCodeLocationInfo: true });
  } catch {
    return {
      source: decoded.source,
      instrumentedHtml: decoded.source,
      islands: [],
      readOnly: true,
      readOnlyReason: decoded.validUtf8
        ? "The document could not be parsed with reliable source locations."
        : "The document is not valid UTF-8 and cannot be edited safely.",
    };
  }

  const declarativeShadowDom = neutralizeDeclarativeShadowDom(
    decoded.source,
    document,
  );

  if (!decoded.validUtf8) {
    return {
      source: decoded.source,
      instrumentedHtml: declarativeShadowDom.instrumentedHtml,
      islands: [],
      readOnly: true,
      readOnlyReason: "The document is not valid UTF-8 and cannot be edited safely.",
    };
  }

  if (declarativeShadowDom.found) {
    return {
      source: decoded.source,
      instrumentedHtml: declarativeShadowDom.instrumentedHtml,
      islands: [],
      readOnly: true,
      readOnlyReason:
        "The document contains declarative Shadow DOM. Its shadow templates are disabled in Preview because they cannot be inspected safely, so editing is unavailable.",
    };
  }

  const mapped = collectEditableIslands(decoded.source, document);
  if (mapped.mappingFailure) {
    return {
      source: decoded.source,
      instrumentedHtml: decoded.source,
      islands: [],
      readOnly: true,
      readOnlyReason: `Source mapping is unavailable. ${mapped.mappingFailure}`,
    };
  }

  return {
    source: decoded.source,
    instrumentedHtml: instrumentSource(decoded.source, document, mapped.islands),
    islands: mapped.islands,
    readOnly: false,
  };
}

function escapeAttribute(value: string): string {
  return escapeHtmlText(value).replaceAll('"', "&quot;");
}

function sourceMarkerValue(element: ElementNode): string | undefined {
  return element.attrs.find(
    (attribute) => attribute.name.toLowerCase() === SOURCE_NODE_ATTRIBUTE,
  )?.value;
}

function rawOriginalNode(
  context: IslandSourceContext,
  node: ChildNode,
): string | undefined {
  const location = node.sourceCodeLocation;
  if (
    !location ||
    !Number.isSafeInteger(location.startOffset) ||
    !Number.isSafeInteger(location.endOffset) ||
    location.startOffset < 0 ||
    location.endOffset < location.startOffset ||
    location.endOffset > context.source.length
  ) {
    return undefined;
  }
  return context.source.slice(location.startOffset, location.endOffset);
}

function buildIslandSourceContext(island: EditableIsland): IslandSourceModel {
  const source = island.originalOuterHtml;
  const fragment = parseFragment(source, { sourceCodeLocationInfo: true });
  const significantNodes = fragment.childNodes.filter(
    (node) => node.nodeName !== "#comment" && !(isTextNode(node) && node.value.trim() === ""),
  );
  if (
    significantNodes.length !== 1 ||
    !isElement(significantNodes[0]!) ||
    significantNodes[0]!.tagName.toLowerCase() !== island.tagName
  ) {
    throw new Error("The original island source can no longer be reconciled safely.");
  }

  const root = significantNodes[0]!;
  const nodesById = new Map<string, SourceElementRecord>();
  const nodesByElement = new Map<ElementNode, SourceElementRecord>();
  const parentByElement = new Map<ElementNode, ElementNode | undefined>();
  const pending: Array<{
    element: ElementNode;
    parent: ElementNode | undefined;
  }> = root.childNodes
    .filter(isElement)
    .map((element) => ({ element, parent: undefined }));

  while (pending.length > 0) {
    const { element, parent } = pending.pop()!;
    parentByElement.set(element, parent);
    const tagName = element.tagName.toLowerCase();
    const required = !ALLOWED_SANITIZED_TAGS.has(tagName);
    const location = element.sourceCodeLocation;
    if (
      !location?.startTag ||
      !Number.isSafeInteger(location.startOffset) ||
      !Number.isSafeInteger(location.endOffset) ||
      location.startOffset < 0 ||
      location.endOffset < location.startOffset ||
      location.endOffset > source.length ||
      !sourceTagMatches(source, location.startTag.startOffset, tagName)
    ) {
      if (required) {
        throw new Error(
          `Cannot preserve the locked <${tagName}> source identity safely.`,
        );
      }
    } else {
      const id = sourceNodeId(
        island.startOffset + location.startOffset,
        island.startOffset + location.endOffset,
      );
      if (nodesById.has(id)) {
        throw new Error("The original island has ambiguous descendant source identities.");
      }
      const record: SourceElementRecord = {
        id,
        element,
        tagName,
        rawStartTag: source.slice(
          location.startTag.startOffset,
          location.startTag.endOffset,
        ),
        rawEndTag: location.endTag
          ? source.slice(location.endTag.startOffset, location.endTag.endOffset)
          : undefined,
        required,
      };
      nodesById.set(id, record);
      nodesByElement.set(element, record);
    }
    pending.push(
      ...element.childNodes
        .filter(isElement)
        .map((child) => ({ element: child, parent: element })),
    );
  }

  return { source, root, nodesById, nodesByElement, parentByElement };
}

function collectSubmittedSourceNodeMatches(
  root: ElementNode,
  sourceContext: IslandSourceModel,
  permittedGeneratedWrapper?: ElementNode,
): ReadonlyMap<ElementNode, SourceElementRecord> {
  const submittedNodeIds = new Set<string>();
  const submittedSourceNodes = new Map<ElementNode, SourceElementRecord>();
  const submittedNodeById = new Map<string, ElementNode>();
  const submittedParentByNode = new Map<ElementNode, ElementNode | undefined>();
  const unmarkedSubmittedTags = new Set<string>();

  function visit(
    node: ChildNode,
    droppedAncestor: boolean,
    nearestSourceParent: ElementNode | undefined,
    hasUnmappedAncestor: boolean,
  ): void {
    if (!isElement(node)) {
      return;
    }

    const tagName = node.tagName.toLowerCase();
    const id = sourceMarkerValue(node);
    const droppedHere =
      droppedAncestor ||
      node.namespaceURI !== HTML_NAMESPACE ||
      (DROP_WITH_CONTENT_TAGS.has(tagName) &&
        !(id !== undefined && PASSIVE_MEDIA_TAGS.has(tagName)));
    let matchedHere = false;
    if (id !== undefined) {
      const record = sourceContext.nodesById.get(id);
      if (!record) {
        throw new Error("Submitted content contains an unknown source identity.");
      }
      if (record.tagName !== tagName) {
        throw new Error(
          `Submitted source identity ${id} changed from <${record.tagName}> to <${tagName}>.`,
        );
      }
      if (submittedNodeIds.has(id)) {
        if (record.required) {
          throw new Error(`Submitted content duplicates locked source identity: ${id}`);
        }
        // Editing commands may split an existing formatting or list node and
        // clone its data attributes. Preserve the first occurrence only; later
        // clones are sanitized exactly like newly submitted markup.
        unmarkedSubmittedTags.add(tagName);
      } else {
        if (droppedHere) {
          throw new Error(`Submitted content cannot safely preserve source identity: ${id}`);
        }
        if (record.required && hasUnmappedAncestor) {
          throw new Error(
            `Submitted locked source identity ${id} was wrapped by new markup.`,
          );
        }
        submittedNodeIds.add(id);
        submittedSourceNodes.set(node, record);
        submittedNodeById.set(id, node);
        submittedParentByNode.set(node, nearestSourceParent);
        matchedHere = true;
      }
    } else {
      unmarkedSubmittedTags.add(tagName);
    }

    const isPermittedGeneratedWrapper =
      node === permittedGeneratedWrapper &&
      nearestSourceParent === undefined &&
      !hasUnmappedAncestor;
    const childSourceParent = matchedHere ? node : nearestSourceParent;
    const childHasUnmappedAncestor = matchedHere
      ? hasUnmappedAncestor
      : hasUnmappedAncestor ||
        (!isPermittedGeneratedWrapper &&
          (id === undefined || submittedNodeIds.has(id)));
    for (const child of node.childNodes) {
      visit(
        child,
        droppedHere,
        childSourceParent,
        childHasUnmappedAncestor,
      );
    }
  }

  for (const child of root.childNodes) {
    visit(child, false, undefined, false);
  }

  for (const record of sourceContext.nodesById.values()) {
    if (record.required && !submittedNodeIds.has(record.id)) {
      throw new Error(
        `The edit lost locked <${record.tagName}> source identity ${record.id}; refusing to strip it.`,
      );
    }
    if (!submittedNodeIds.has(record.id) && unmarkedSubmittedTags.has(record.tagName)) {
      throw new Error(
        `The edit cannot safely distinguish the original <${record.tagName}> from newly submitted markup.`,
      );
    }
  }

  function nearestSubmittedOriginalParent(
    record: SourceElementRecord,
  ): SourceElementRecord | undefined {
    let parent = sourceContext.parentByElement.get(record.element);
    while (parent) {
      const parentRecord = sourceContext.nodesByElement.get(parent);
      if (parentRecord && submittedNodeIds.has(parentRecord.id)) {
        return parentRecord;
      }
      parent = sourceContext.parentByElement.get(parent);
    }
    return undefined;
  }

  for (const [submittedNode, record] of submittedSourceNodes) {
    const expectedParent = nearestSubmittedOriginalParent(record);
    const actualParentNode = submittedParentByNode.get(submittedNode);
    const actualParent = actualParentNode
      ? submittedSourceNodes.get(actualParentNode)
      : undefined;
    if (expectedParent?.id !== actualParent?.id) {
      throw new Error(
        `Submitted source identity ${record.id} moved outside its original source parent.`,
      );
    }
  }

  const originalOrder: string[] = [];
  function collectOriginalOrder(node: ChildNode): void {
    if (!isElement(node)) {
      return;
    }
    const record = sourceContext.nodesByElement.get(node);
    if (record && submittedNodeIds.has(record.id)) {
      originalOrder.push(record.id);
    }
    for (const child of node.childNodes) {
      collectOriginalOrder(child);
    }
  }
  for (const child of sourceContext.root.childNodes) {
    collectOriginalOrder(child);
  }

  const submittedOrder: string[] = [];
  function collectSubmittedOrder(node: ChildNode): void {
    if (!isElement(node)) {
      return;
    }
    const record = submittedSourceNodes.get(node);
    if (record) {
      submittedOrder.push(record.id);
    }
    for (const child of node.childNodes) {
      collectSubmittedOrder(child);
    }
  }
  for (const child of root.childNodes) {
    collectSubmittedOrder(child);
  }
  if (
    originalOrder.length !== submittedOrder.length ||
    originalOrder.some((id, index) => submittedOrder[index] !== id)
  ) {
    throw new Error("Submitted source identities changed their original order.");
  }

  interface StructurePart {
    readonly sourceId?: string;
    readonly text?: string;
  }

  function appendText(parts: StructurePart[], value: string): void {
    if (value.length === 0) {
      return;
    }
    const previous = parts[parts.length - 1];
    if (previous?.text !== undefined) {
      parts[parts.length - 1] = { text: previous.text + value };
    } else {
      parts.push({ text: value });
    }
  }

  function originalStructureParts(nodes: readonly ChildNode[]): StructurePart[] {
    const parts: StructurePart[] = [];
    for (const node of nodes) {
      if (isTextNode(node)) {
        appendText(parts, node.value);
        continue;
      }
      if (!isElement(node)) {
        continue;
      }
      const record = sourceContext.nodesByElement.get(node);
      if (record && submittedNodeIds.has(record.id)) {
        parts.push({ sourceId: record.id });
      } else {
        for (const part of originalStructureParts(node.childNodes)) {
          if (part.text !== undefined) {
            appendText(parts, part.text);
          } else {
            parts.push(part);
          }
        }
      }
    }
    return parts;
  }

  function submittedStructureParts(nodes: readonly ChildNode[]): StructurePart[] {
    const parts: StructurePart[] = [];
    for (const node of nodes) {
      if (isTextNode(node)) {
        appendText(parts, node.value);
        continue;
      }
      if (!isElement(node)) {
        continue;
      }
      const record = submittedSourceNodes.get(node);
      if (record) {
        parts.push({ sourceId: record.id });
        continue;
      }
      const tagName = node.tagName.toLowerCase();
      if (
        node.namespaceURI !== HTML_NAMESPACE ||
        DROP_WITH_CONTENT_TAGS.has(tagName)
      ) {
        continue;
      }
      if (VOID_SANITIZED_TAGS.has(tagName)) {
        appendText(parts, "\n");
      } else {
        for (const part of submittedStructureParts(node.childNodes)) {
          if (part.text !== undefined) {
            appendText(parts, part.text);
          } else {
            parts.push(part);
          }
        }
      }
    }
    return parts;
  }

  function sourceSides(
    parts: readonly StructurePart[],
    sourceId: string,
  ): { before: string; after: string } | undefined {
    const index = parts.findIndex((part) => part.sourceId === sourceId);
    if (index < 0) {
      return undefined;
    }
    return {
      before: parts
        .slice(0, index)
        .map((part) => part.text ?? "")
        .join(""),
      after: parts
        .slice(index + 1)
        .map((part) => part.text ?? "")
        .join(""),
    };
  }

  function textSlotCounts(value: string): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();
    for (const token of value.match(/\s|[^\s]+/gu) ?? []) {
      const slot = /\s/u.test(token) ? "#whitespace" : token;
      counts.set(slot, (counts.get(slot) ?? 0) + 1);
    }
    return counts;
  }

  function hasCrossedTextAnchor(
    originalSide: string,
    originalOppositeSide: string,
    submittedSide: string,
    submittedOppositeSide: string,
  ): boolean {
    const originalSlots = textSlotCounts(originalSide);
    const originalOppositeSlots = textSlotCounts(originalOppositeSide);
    const submittedSlots = textSlotCounts(submittedSide);
    const submittedOppositeSlots = textSlotCounts(submittedOppositeSide);
    for (const [slot, originalCount] of originalSlots) {
      const missingFromOriginalSide =
        originalCount - (submittedSlots.get(slot) ?? 0);
      const addedToOppositeSide =
        (submittedOppositeSlots.get(slot) ?? 0) -
        (originalOppositeSlots.get(slot) ?? 0);
      if (
        missingFromOriginalSide > 0 &&
        addedToOppositeSide > 0
      ) {
        return true;
      }
    }
    return false;
  }

  for (const record of sourceContext.nodesById.values()) {
    if (!record.required) {
      continue;
    }
    const expectedParent = nearestSubmittedOriginalParent(record);
    const submittedParent = expectedParent
      ? submittedNodeById.get(expectedParent.id)
      : undefined;
    const originalSides = sourceSides(
      originalStructureParts(
        expectedParent
          ? expectedParent.element.childNodes
          : sourceContext.root.childNodes,
      ),
      record.id,
    );
    const submittedSides = sourceSides(
      submittedStructureParts(
        submittedParent ? submittedParent.childNodes : root.childNodes,
      ),
      record.id,
    );
    if (!originalSides || !submittedSides) {
      throw new Error(`Cannot reconcile source position for locked identity ${record.id}.`);
    }
    if (
      hasCrossedTextAnchor(
        originalSides.before,
        originalSides.after,
        submittedSides.before,
        submittedSides.after,
      ) ||
      hasCrossedTextAnchor(
        originalSides.after,
        originalSides.before,
        submittedSides.after,
        submittedSides.before,
      )
    ) {
      throw new Error(
        `Submitted locked source identity ${record.id} moved across original text content.`,
      );
    }
  }

  return submittedSourceNodes;
}

function replaceRawHref(
  record: SourceElementRecord,
  submittedHref: string | undefined,
): string {
  const originalHref = record.element.attrs.find(
    (attribute) => attribute.name.toLowerCase() === "href",
  )?.value;
  if (submittedHref === originalHref) {
    return record.rawStartTag;
  }

  // An unsafe renderer-provided replacement never displaces source-owned link
  // markup. Keeping the original href is safer than partially stripping the
  // node and still permits independent text/formatting edits inside the link.
  if (submittedHref !== undefined && !isSafeLinkHref(submittedHref)) {
    return record.rawStartTag;
  }

  const startTagLocation = record.element.sourceCodeLocation?.startTag;
  const hrefLocation = record.element.sourceCodeLocation?.attrs?.href;
  if (!startTagLocation) {
    throw new Error("Cannot preserve the original link start tag safely.");
  }

  if (hrefLocation) {
    const relativeStart = hrefLocation.startOffset - startTagLocation.startOffset;
    const relativeEnd = hrefLocation.endOffset - startTagLocation.startOffset;
    if (
      relativeStart < 0 ||
      relativeEnd < relativeStart ||
      relativeEnd > record.rawStartTag.length
    ) {
      throw new Error("Cannot preserve the original link href safely.");
    }
    const replacement =
      submittedHref === undefined ? "" : `href="${escapeAttribute(submittedHref)}"`;
    return (
      record.rawStartTag.slice(0, relativeStart) +
      replacement +
      record.rawStartTag.slice(relativeEnd)
    );
  }

  if (submittedHref === undefined) {
    return record.rawStartTag;
  }

  let insertionOffset = record.rawStartTag.length - 1;
  if (record.rawStartTag[insertionOffset - 1] === "/") {
    insertionOffset -= 1;
  }
  if (insertionOffset < 1) {
    throw new Error("Cannot add an editable href to the original link safely.");
  }
  return (
    record.rawStartTag.slice(0, insertionOffset) +
    ` href="${escapeAttribute(submittedHref)}"` +
    record.rawStartTag.slice(insertionOffset)
  );
}

function sanitizeChildren(
  nodes: readonly ChildNode[],
  context?: IslandSourceContext,
  originalNodes?: readonly ChildNode[],
): string {
  return nodes
    .map((node, index) => sanitizeNode(node, context, originalNodes?.[index]))
    .join("");
}

function sanitizePreservedElement(
  submitted: ElementNode,
  context: IslandSourceContext,
  record: SourceElementRecord,
): string {
  if (PASSIVE_MEDIA_TAGS.has(record.tagName)) {
    const rawSource = rawOriginalNode(context, record.element);
    if (rawSource === undefined) {
      throw new Error(
        `Cannot preserve the passive <${record.tagName}> source bytes safely.`,
      );
    }
    return rawSource;
  }

  const startTag =
    record.tagName === "a"
      ? replaceRawHref(
          record,
          submitted.attrs.find(
            (attribute) => attribute.name.toLowerCase() === "href",
          )?.value,
        )
      : record.rawStartTag;

  if (VOID_HTML_TAGS.has(record.tagName)) {
    return startTag;
  }
  const contents = sanitizeChildren(
    submitted.childNodes,
    context,
    record.element.childNodes,
  );
  if (record.rawEndTag === undefined) {
    if (OPTIONAL_END_TAGS.has(record.tagName)) {
      return `${startTag}${contents}`;
    }
    throw new Error(
      `Cannot preserve the <${record.tagName}> source identity without a mapped end tag.`,
    );
  }

  return `${startTag}${contents}${record.rawEndTag}`;
}

function sanitizeNode(
  node: ChildNode,
  context?: IslandSourceContext,
  originalNode?: ChildNode,
): string {
  if (isTextNode(node)) {
    if (context && originalNode && isTextNode(originalNode) && node.value === originalNode.value) {
      return rawOriginalNode(context, originalNode) ?? escapeHtmlText(node.value);
    }
    return escapeHtmlText(node.value);
  }

  if (node.nodeName === "#comment" || node.nodeName === "#documentType") {
    return "";
  }

  if (!isElement(node)) {
    return "";
  }

  const tagName = node.tagName.toLowerCase();
  if (context) {
    const record = context.submittedSourceNodes.get(node);
    if (record) {
      return sanitizePreservedElement(node, context, record);
    }
  }

  if (node.namespaceURI !== HTML_NAMESPACE || DROP_WITH_CONTENT_TAGS.has(tagName)) {
    return "";
  }

  const contents = sanitizeChildren(node.childNodes, context);
  if (!ALLOWED_SANITIZED_TAGS.has(tagName)) {
    // Clipboard wrappers such as spans and divs do not carry styling into the
    // source, but their readable text and supported descendants survive.
    return contents;
  }

  if (tagName === "a") {
    const href = node.attrs.find((attribute) => attribute.name.toLowerCase() === "href")?.value;
    if (!href || !isSafeLinkHref(href)) {
      return contents;
    }
    return `<a href="${escapeAttribute(href)}">${contents}</a>`;
  }

  if (VOID_SANITIZED_TAGS.has(tagName)) {
    return `<${tagName}>`;
  }

  return `<${tagName}>${contents}</${tagName}>`;
}

function replaceStartTagName(rawStartTag: string, tagName: string): string {
  const match = /^<([^\s/>]+)/.exec(rawStartTag);
  if (!match) {
    throw new Error("Island start tag no longer matches its source mapping.");
  }
  return `<${tagName}${rawStartTag.slice(match[0].length)}`;
}

function replaceEndTagName(rawEndTag: string, tagName: string): string {
  const match = /^<\/([^\s>]+)/.exec(rawEndTag);
  if (!match) {
    throw new Error("Island end tag no longer matches its source mapping.");
  }
  return `</${tagName}${rawEndTag.slice(match[0].length)}`;
}

function compatibleRoot(originalTagName: string, submittedTagName: string): boolean {
  return (
    originalTagName === submittedTagName ||
    (LIST_CONTAINER_TAGS.has(originalTagName) &&
      LIST_CONTAINER_TAGS.has(submittedTagName)) ||
    (INTERCHANGEABLE_BLOCK_TAGS.has(originalTagName) &&
      (INTERCHANGEABLE_BLOCK_TAGS.has(submittedTagName) ||
        submittedTagName === "ul" ||
        submittedTagName === "ol"))
  );
}

/**
 * Converting a mapped paragraph or heading to a list introduces one structural
 * wrapper around its former children. Permit only the exact shape emitted by
 * the editor: a UL/OL with one direct, unmarked LI and no sibling text,
 * comments, or elements. The wrapper itself is still serialized through the
 * normal sanitizer, so none of its renderer-provided attributes survive.
 */
function convertedListItemWrapper(
  originalTagName: string,
  root: ElementNode,
): ElementNode | undefined {
  if (
    !INTERCHANGEABLE_BLOCK_TAGS.has(originalTagName) ||
    !LIST_CONTAINER_TAGS.has(root.tagName.toLowerCase()) ||
    root.childNodes.length !== 1
  ) {
    return undefined;
  }

  const candidate = root.childNodes[0]!;
  if (
    !isElement(candidate) ||
    candidate.namespaceURI !== HTML_NAMESPACE ||
    candidate.tagName.toLowerCase() !== "li" ||
    sourceMarkerValue(candidate) !== undefined
  ) {
    return undefined;
  }
  return candidate;
}

function isBlockToListConversion(
  originalTagName: string,
  submittedTagName: string,
): boolean {
  return (
    INTERCHANGEABLE_BLOCK_TAGS.has(originalTagName) &&
    LIST_CONTAINER_TAGS.has(submittedTagName)
  );
}

/**
 * Validates and sanitizes one editor-provided `outerHTML` value. Only a safe
 * link href may enter source as an attribute. The mapped root's original
 * attributes are copied byte-for-byte from source and therefore remain locked.
 */
export function sanitizeIslandSubmission(
  model: DocumentModel,
  islandId: string,
  submittedOuterHtml: string,
): SourceRangePatch {
  if (model.readOnly) {
    throw new Error("Cannot patch a read-only document model.");
  }

  const island = model.islands.find((candidate) => candidate.id === islandId);
  if (!island) {
    throw new Error(`Unknown island: ${islandId}`);
  }

  const fragment = parseFragment(submittedOuterHtml, { sourceCodeLocationInfo: true });
  const significantNodes = fragment.childNodes.filter(
    (node) => node.nodeName !== "#comment" && !(isTextNode(node) && node.value.trim() === ""),
  );
  if (significantNodes.length !== 1 || !isElement(significantNodes[0]!)) {
    throw new Error("An island submission must contain a single root element.");
  }

  const root = significantNodes[0]!;
  const submittedTagName = root.tagName.toLowerCase();
  if (!compatibleRoot(island.tagName, submittedTagName)) {
    throw new Error(
      `Submitted root <${submittedTagName}> is incompatible with island root <${island.tagName}>.`,
    );
  }

  const submittedMarker = root.attrs.find(
    (attribute) => attribute.name.toLowerCase() === ISLAND_ATTRIBUTE,
  )?.value;
  if (submittedMarker !== undefined && submittedMarker !== island.id) {
    throw new Error("Submitted island marker does not match the mapped island.");
  }

  const originalSourceContext = buildIslandSourceContext(island);
  const permittedGeneratedWrapper = convertedListItemWrapper(
    island.tagName,
    root,
  );
  if (
    isBlockToListConversion(island.tagName, submittedTagName) &&
    [...originalSourceContext.nodesById.values()].some(
      (record) => record.required,
    ) &&
    !permittedGeneratedWrapper
  ) {
    throw new Error(
      "A block containing locked source nodes can become a list only through one direct list-item wrapper.",
    );
  }
  const submittedSourceNodes = collectSubmittedSourceNodeMatches(
    root,
    originalSourceContext,
    permittedGeneratedWrapper,
  );
  const sourceContext: IslandSourceContext = {
    ...originalSourceContext,
    submittedSourceNodes,
  };
  const rawStartTag = model.source.slice(island.startOffset, island.startTagEndOffset);
  const rawEndTag = model.source.slice(island.endTagStartOffset, island.endOffset);
  const startTag =
    island.tagName === submittedTagName
      ? rawStartTag
      : replaceStartTagName(rawStartTag, submittedTagName);
  const endTag =
    island.tagName === submittedTagName ? rawEndTag : replaceEndTagName(rawEndTag, submittedTagName);
  const replacement = `${startTag}${sanitizeChildren(
    root.childNodes,
    sourceContext,
    sourceContext.root.childNodes,
  )}${endTag}`;

  return {
    id: island.id,
    startOffset: island.startOffset,
    endOffset: island.endOffset,
    expectedSource: island.originalOuterHtml,
    replacement,
  };
}

/**
 * Applies prevalidated replacements back-to-front so earlier source offsets do
 * not move. Expected slices make a patch revision-bound and prevent stale
 * editor state from being written over a newer document.
 */
export function applyChangedSourceRanges(
  source: string,
  patches: readonly SourceRangePatch[],
): string {
  const identifiers = new Set<string>();
  for (const patch of patches) {
    if (identifiers.has(patch.id)) {
      throw new Error(`Duplicate source patch: ${patch.id}`);
    }
    identifiers.add(patch.id);

    if (
      !Number.isSafeInteger(patch.startOffset) ||
      !Number.isSafeInteger(patch.endOffset) ||
      patch.startOffset < 0 ||
      patch.endOffset < patch.startOffset ||
      patch.endOffset > source.length
    ) {
      throw new Error(`Invalid source range for patch: ${patch.id}`);
    }
    if (source.slice(patch.startOffset, patch.endOffset) !== patch.expectedSource) {
      throw new Error(`Source mismatch for patch: ${patch.id}`);
    }
  }

  const ascending = [...patches].sort(
    (left, right) => left.startOffset - right.startOffset || left.endOffset - right.endOffset,
  );
  for (let index = 1; index < ascending.length; index += 1) {
    const previous = ascending[index - 1]!;
    const current = ascending[index]!;
    if (current.startOffset < previous.endOffset) {
      throw new Error(`Source patches overlap: ${previous.id} and ${current.id}`);
    }
  }

  let result = source;
  for (const patch of ascending.reverse()) {
    result =
      result.slice(0, patch.startOffset) +
      patch.replacement +
      result.slice(patch.endOffset);
  }
  return result;
}

/**
 * Sanitizes all requested island changes before applying any one of them.
 * Unknown and repeated identifiers fail the whole operation.
 */
export function applyIslandPatches(
  model: DocumentModel,
  submissions: readonly IslandSubmission[],
): string {
  if (model.readOnly) {
    throw new Error("Cannot patch a read-only document model.");
  }

  const seen = new Set<string>();
  const patches: SourceRangePatch[] = [];
  for (const submission of submissions) {
    if (seen.has(submission.islandId)) {
      throw new Error(`Duplicate or overlapping island patch: ${submission.islandId}`);
    }
    seen.add(submission.islandId);
    patches.push(sanitizeIslandSubmission(model, submission.islandId, submission.html));
  }

  return applyChangedSourceRanges(model.source, patches);
}
