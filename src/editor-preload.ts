import { ipcRenderer } from "electron";

import type {
  DocumentMode,
  EditorCommand,
  EditorFindCommand,
  EditorFindEnvelope,
  EditorFlushRequest,
  EditorPatch,
  EditorPatchEnvelope,
  EditorSelectionState,
} from "./shared/contracts";
import {
  createLiteralMatcher,
  FIND_MATCH_LIMIT,
} from "./shared/find-replace";
import { escapeHtmlText } from "./shared/html";
import { isSafeLinkHref } from "./shared/security";

const ISLAND_SELECTOR = "[data-hw-island]";
const FIND_HIGHLIGHT = "html-writer-find";
const ACTIVE_FIND_HIGHLIGHT = "html-writer-find-active";
const PASSIVE_MEDIA_SELECTOR = "img, picture, source, track, video, audio";
const INSTRUMENTED_PASSIVE_MEDIA_SELECTOR = PASSIVE_MEDIA_SELECTOR.split(", ")
  .map((tagName) => `${tagName}[data-hw-source-node]`)
  .join(", ");
const BLOCK_TAGS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6"]);
const FIND_BOUNDARY_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DIV",
  "FOOTER",
  "HEADER",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
  ...BLOCK_TAGS,
]);
const FIND_OMITTED_TAGS = new Set([
  "AUDIO",
  "CANVAS",
  "EMBED",
  "IFRAME",
  "IMG",
  "INPUT",
  "NOSCRIPT",
  "OBJECT",
  "PICTURE",
  "SELECT",
  "SOURCE",
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
  "TEXTAREA",
  "TRACK",
  "VIDEO",
]);
const ACTIVE_AFFORDANCE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "iframe",
  "frame",
  "object",
  "embed",
  "audio[controls]",
  "video[controls]",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]",
  "[draggable='true']",
  "[role='button']",
  "[role='link']",
  "[role='checkbox']",
  "[role='combobox']",
  "[role='gridcell']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
  "[role='menuitemradio']",
  "[role='option']",
  "[role='radio']",
  "[role='scrollbar']",
  "[role='searchbox']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='switch']",
  "[role='tab']",
  "[role='textbox']",
  "[role='treeitem']",
  "[onclick]",
  "[ondblclick]",
  "[onkeydown]",
  "[onkeyup]",
  "[onpointerdown]",
  "[onpointerup]",
].join(",");
const CLICK_AFFORDANCE_SELECTOR = [
  ACTIVE_AFFORDANCE_SELECTOR,
  "form",
  "label",
].join(",");
const LOCKED_EDITING_DESCENDANT_SELECTOR = [
  "button",
  "input",
  "select",
  "textarea",
  "iframe",
  "frame",
  "object",
  "embed",
  "picture",
  "img",
  "source",
  "track",
  "audio",
  "video",
  "canvas",
  "svg",
  "math",
].join(",");
const EDITING_STYLE_OVERRIDES = [
  ["pointer-events", "auto"],
  ["user-select", "text"],
  ["-webkit-user-select", "text"],
  ["-webkit-user-modify", "read-write"],
  ["caret-color", "#0a84ff"],
  ["cursor", "text"],
] as const;
const ISLAND_RUNTIME_ATTRIBUTES = [
  "contenteditable",
  "spellcheck",
  "data-hw-editing",
  "tabindex",
  "aria-disabled",
  "style",
] as const;
const PASTE_TAGS = new Set([
  "strong",
  "b",
  "em",
  "i",
  "u",
  "a",
  "br",
]);
const PASTE_BREAK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "section",
  "ul",
]);
const DROP_WITH_CONTENT = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "svg",
  "math",
  "canvas",
  "video",
  "audio",
  "picture",
  "source",
]);
const EDITOR_HISTORY_LIMIT = 100;
const LINK_TEXT_SELECTION_EVENTS = new Set([
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "dblclick",
]);

let mode: DocumentMode = "preview";
let suspended = false;
let savedRange: Range | null = null;
let activeIslandId: string | null = null;
let findQuery = "";
let findMatchCase = false;
let findMatches: FindMatch[] = [];
let activeFindIndex = -1;
let findTruncated = false;
let findScopeAvailable = false;
let findSequence = 0;
let replacingBatch = false;
let replayingEditorHistory = false;
let appHistoryOwnsCommands = false;
let compositionHistory: CompositionHistoryTransaction | null = null;
let compositionFinalizeTimer: number | null = null;
const baseline = new Map<string, string>();
const dirtyIslandIds = new Set<string>();
const editableIslandIds = new Set<string>();
const editorHistory: EditorHistoryEntry[] = [];
let editorHistoryCursor = 0;
const historyKnownHtml = new Map<string, string>();
const historyKnownContributions = new Map<
  string,
  HistoryFingerprintContribution
>();
const historyIslandIndexById = new Map<string, number>();
let historyKnownFingerprint = "";
let historyKnownLength = 0;
let historyKnownFirstHash = 0;
let historyKnownSecondHash = 0;
const originalIslandTags = new Map<string, string>();
const islandRuntimeBaselines = new Map<
  string,
  Map<(typeof ISLAND_RUNTIME_ATTRIBUTES)[number], string | null>
>();
const runtimeAttributeSnapshots = new WeakMap<
  Element,
  Map<string, string | null>
>();
const islandAnchors = new Map<
  string,
  { parent: Node; nextSibling: Node | null }
>();

interface TextPiece {
  node: Text;
  start: number;
  end: number;
}

interface TextRun {
  text: string;
  pieces: TextPiece[];
  islandId: string | null;
}

interface FindRecomputeOptions {
  preferredIndex?: number;
  replacements?: number;
  startAtOrAfter?: Range;
}

interface FindMatch {
  islandId?: string;
  range: Range;
}

interface EditorHistoryEntry {
  kind: "native" | "structural";
  islandId: string;
  beforeHtml: string;
  afterHtml: string;
  beforeFingerprint: string;
  afterFingerprint: string;
}

interface HistoryCommandResult {
  changed: boolean;
  islandId?: string;
}

interface IslandSelectionBookmark {
  start: number;
  end: number;
}

interface CompositionHistoryTransaction {
  islandId: string;
  beforeHtml: string;
  beforeFingerprint: string;
  ended: boolean;
}
const editorSessionId = (() => {
  if (location.protocol !== "html-writer:" || location.host !== "document") {
    return null;
  }
  const raw = location.pathname.split("/").filter(Boolean)[0];
  if (!raw) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(raw);
    return /^[A-Za-z0-9_-]{8,128}$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
})();

function islandForNode(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : node?.parentElement;
  return element?.closest<HTMLElement>(ISLAND_SELECTOR) ?? null;
}

function currentIsland(): HTMLElement | null {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return activeIslandId
      ? document.querySelector<HTMLElement>(
          `[data-hw-island="${CSS.escape(activeIslandId)}"]`,
        )
      : null;
  }
  const anchor = islandForNode(selection.anchorNode);
  const focus = islandForNode(selection.focusNode);
  return anchor && anchor === focus ? anchor : null;
}

function rememberRuntimeAttribute(element: Element, name: string): void {
  let snapshots = runtimeAttributeSnapshots.get(element);
  if (!snapshots) {
    snapshots = new Map<string, string | null>();
    runtimeAttributeSnapshots.set(element, snapshots);
  }
  if (!snapshots.has(name)) {
    snapshots.set(name, element.getAttribute(name));
  }
}

function setRuntimeAttribute(
  element: Element,
  name: string,
  value: string,
): void {
  rememberRuntimeAttribute(element, name);
  element.setAttribute(name, value);
}

function removeRuntimeAttribute(element: Element, name: string): void {
  rememberRuntimeAttribute(element, name);
  element.removeAttribute(name);
}

function restoreRuntimeAttribute(element: Element, name: string): void {
  const snapshot = runtimeAttributeSnapshots.get(element)?.get(name);
  if (snapshot === undefined) {
    return;
  }
  if (snapshot === null) {
    element.removeAttribute(name);
  } else {
    element.setAttribute(name, snapshot);
  }
}

function captureIslandRuntimeBaseline(
  islandId: string,
  island: HTMLElement,
): void {
  islandRuntimeBaselines.set(
    islandId,
    new Map(
      ISLAND_RUNTIME_ATTRIBUTES.map((name) => [
        name,
        island.getAttribute(name),
      ]),
    ),
  );
}

function restoreIslandRuntimeBaseline(element: HTMLElement): boolean {
  const islandId = element.dataset.hwIsland;
  const snapshots = islandId
    ? islandRuntimeBaselines.get(islandId)
    : undefined;
  if (!snapshots) {
    return false;
  }
  for (const [name, value] of snapshots) {
    if (value === null) {
      element.removeAttribute(name);
    } else {
      element.setAttribute(name, value);
    }
  }
  return true;
}

function setRuntimeStyle(
  element: HTMLElement,
  property: string,
  value: string,
): void {
  rememberRuntimeAttribute(element, "style");
  element.style.setProperty(property, value, "important");
}

function restoreRuntimeAttributesOnClone(
  source: HTMLElement,
  clone: HTMLElement,
): void {
  const sourceElements = [source, ...source.querySelectorAll<HTMLElement>("*")];
  const cloneElements = [clone, ...clone.querySelectorAll<HTMLElement>("*")];
  for (let index = 0; index < sourceElements.length; index += 1) {
    const snapshots = runtimeAttributeSnapshots.get(sourceElements[index]!);
    const cloneElement = cloneElements[index];
    if (!snapshots || !cloneElement) {
      continue;
    }
    for (const [name, value] of snapshots) {
      if (value === null) {
        cloneElement.removeAttribute(name);
      } else {
        cloneElement.setAttribute(name, value);
      }
    }
  }
  restoreIslandRuntimeBaseline(clone);
}

function cleanIslandClone(element: HTMLElement): HTMLElement {
  const clone = element.cloneNode(true) as HTMLElement;
  restoreRuntimeAttributesOnClone(element, clone);
  return clone;
}

function copyCleanIslandAttributes(
  source: HTMLElement,
  destination: HTMLElement,
): void {
  const cleanSource = cleanIslandClone(source);
  for (const attribute of [...cleanSource.attributes]) {
    destination.setAttribute(attribute.name, attribute.value);
  }
}

function normalizedOuterHtml(element: HTMLElement): string {
  const clone = cleanIslandClone(element);
  for (const media of clone.querySelectorAll<HTMLElement>(
    INSTRUMENTED_PASSIVE_MEDIA_SELECTOR,
  )) {
    media.removeAttribute("contenteditable");
  }
  return clone.outerHTML;
}

interface HistoryStateSnapshot {
  fingerprint: string;
  htmlByIsland: Map<string, string>;
  contributionsByIsland: Map<string, HistoryFingerprintContribution>;
  length: number;
  firstHash: number;
  secondHash: number;
}

interface HistoryFingerprintContribution {
  length: number;
  firstHash: number;
  secondHash: number;
}

function historyFingerprintContribution(
  islandId: string,
  html: string,
  islandIndex: number,
): HistoryFingerprintContribution {
  let firstHash = 0x811c9dc5;
  let secondHash = 0x9e3779b9;
  let length = 0;
  const append = (value: string): void => {
    length += value.length;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      firstHash = Math.imul(firstHash ^ code, 0x01000193) >>> 0;
      secondHash =
        (Math.imul(secondHash ^ code, 33) + (code << (index % 5))) >>> 0;
    }
  };
  append(String(islandIndex));
  append("\u0000");
  append(islandId);
  append("\u0000");
  append(html);
  append("\u0001");
  return { length, firstHash, secondHash };
}

function historyFingerprint(
  islandCount: number,
  length: number,
  firstHash: number,
  secondHash: number,
): string {
  return `${islandCount}:${length}:${firstHash.toString(16)}:${secondHash.toString(16)}`;
}

function captureHistoryState(): HistoryStateSnapshot {
  let length = 0;
  let firstHash = 0;
  let secondHash = 0;
  const htmlByIsland = new Map<string, string>();
  const contributionsByIsland = new Map<
    string,
    HistoryFingerprintContribution
  >();

  let islandIndex = 0;
  for (const islandId of baseline.keys()) {
    const island = document.querySelector<HTMLElement>(
      `[data-hw-island="${CSS.escape(islandId)}"]`,
    );
    const html = island ? normalizedOuterHtml(island) : "";
    const contribution = historyFingerprintContribution(
      islandId,
      html,
      islandIndex,
    );
    htmlByIsland.set(islandId, html);
    contributionsByIsland.set(islandId, contribution);
    length += contribution.length;
    firstHash = (firstHash ^ contribution.firstHash) >>> 0;
    secondHash = (secondHash + contribution.secondHash) >>> 0;
    islandIndex += 1;
  }
  return {
    fingerprint: historyFingerprint(
      islandIndex,
      length,
      firstHash,
      secondHash,
    ),
    htmlByIsland,
    contributionsByIsland,
    length,
    firstHash,
    secondHash,
  };
}

function structuralDocumentFingerprint(): string {
  return captureHistoryState().fingerprint;
}

function isHiddenForFind(
  element: Element,
  includeAncestors = false,
): boolean {
  let current: Element | null = element;
  while (current) {
    const style = getComputedStyle(current);
    if (
      (current instanceof HTMLElement && current.hidden) ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.contentVisibility === "hidden" ||
      Number.parseFloat(style.opacity) === 0
    ) {
      return true;
    }
    if (!includeAncestors) {
      break;
    }
    current = current.parentElement;
  }
  return false;
}

function visitTextRuns(
  root: HTMLElement,
  visitor: (run: TextRun) => boolean,
): void {
  if (isHiddenForFind(root, true)) {
    return;
  }
  let text = "";
  let pieces: TextPiece[] = [];
  let runIslandId: string | null = null;

  const flush = (): boolean => {
    let shouldContinue = true;
    if (text.length > 0 && pieces.length > 0) {
      shouldContinue = visitor({ text, pieces, islandId: runIslandId });
    }
    text = "";
    pieces = [];
    runIslandId = null;
    return shouldContinue;
  };

  const visit = (
    node: Node,
    inheritedIslandId: string | null,
    inheritedEditingLock = false,
  ): boolean => {
    if (node instanceof Text) {
      const value = node.data;
      if (value.length > 0) {
        if (
          pieces.length > 0 &&
          runIslandId !== inheritedIslandId &&
          !flush()
        ) {
          return false;
        }
        runIslandId = inheritedIslandId;
        const start = text.length;
        text += value;
        pieces.push({ node, start, end: text.length });
      }
      return true;
    }
    if (!(node instanceof Element)) {
      return true;
    }
    if (isHiddenForFind(node) || FIND_OMITTED_TAGS.has(node.tagName)) {
      return flush();
    }
    if (node.tagName === "BR") {
      return flush();
    }
    const isRoot = node === root;
    const boundary = !isRoot && FIND_BOUNDARY_TAGS.has(node.tagName);
    if (boundary && !flush()) {
      return false;
    }
    const editingLocked =
      inheritedEditingLock ||
      (!isRoot &&
        node instanceof HTMLElement &&
        node.getAttribute("contenteditable")?.toLowerCase() === "false");
    const ownIslandId = editingLocked
      ? null
      : node instanceof HTMLElement &&
          node.dataset.hwIsland &&
          baseline.has(node.dataset.hwIsland)
        ? node.dataset.hwIsland
        : inheritedIslandId;
    if (node.tagName === "DETAILS" && !node.hasAttribute("open")) {
      let summary: Element | null = node.firstElementChild;
      while (summary && summary.tagName !== "SUMMARY") {
        summary = summary.nextElementSibling;
      }
      if (summary && !visit(summary, ownIslandId, editingLocked)) {
        return false;
      }
    } else {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (!visit(child, ownIslandId, editingLocked)) {
          return false;
        }
      }
    }
    return !boundary || flush();
  };

  if (visit(root, null)) {
    flush();
  }
}

function visitDocumentTextRuns(visitor: (run: TextRun) => boolean): void {
  if (document.body) {
    visitTextRuns(document.body, visitor);
  }
}

function hasFindableText(): boolean {
  let found = false;
  visitDocumentTextRuns((run) => {
    found = /\S/u.test(run.text);
    return !found;
  });
  return found;
}

function rangeForOffsets(run: TextRun, start: number, end: number): Range | null {
  const startPiece = pieceForOffset(run.pieces, start, false);
  const endPiece = pieceForOffset(run.pieces, end, true);
  if (!startPiece || !endPiece) {
    return null;
  }
  const range = document.createRange();
  range.setStart(startPiece.node, start - startPiece.start);
  range.setEnd(endPiece.node, end - endPiece.start);
  return range;
}

function pieceForOffset(
  pieces: readonly TextPiece[],
  offset: number,
  isEnd: boolean,
): TextPiece | undefined {
  let low = 0;
  let high = pieces.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const piece = pieces[middle]!;
    const beforePiece = isEnd ? offset <= piece.start : offset < piece.start;
    const afterPiece = isEnd ? offset > piece.end : offset >= piece.end;
    if (beforePiece) {
      high = middle - 1;
    } else if (afterPiece) {
      low = middle + 1;
    } else {
      return piece;
    }
  }
  return undefined;
}

function clearFindHighlights(): void {
  CSS.highlights?.delete(FIND_HIGHLIGHT);
  CSS.highlights?.delete(ACTIVE_FIND_HIGHLIGHT);
}

function renderActiveFindHighlight(): void {
  CSS.highlights?.delete(ACTIVE_FIND_HIGHLIGHT);
  const active = findMatches[activeFindIndex];
  if (typeof Highlight === "function" && active) {
    CSS.highlights?.set(
      ACTIVE_FIND_HIGHLIGHT,
      new Highlight(active.range),
    );
  }
}

function renderFindHighlights(): void {
  clearFindHighlights();
  if (typeof Highlight !== "function" || findMatches.length === 0) {
    return;
  }
  CSS.highlights?.set(
    FIND_HIGHLIGHT,
    new Highlight(...findMatches.map((match) => match.range)),
  );
  renderActiveFindHighlight();
}

function scrollActiveFindMatch(): void {
  const active = findMatches[activeFindIndex];
  const element =
    active?.range.startContainer instanceof Element
      ? active.range.startContainer
      : active?.range.startContainer.parentElement;
  element?.scrollIntoView({ block: "center", inline: "nearest" });
}

function emitFindState(replacements?: number): void {
  if (!editorSessionId) {
    return;
  }
  findSequence += 1;
  const payload: EditorFindEnvelope = {
    sessionId: editorSessionId,
    query: findQuery,
    matchCase: findMatchCase,
    matchCount: findMatches.length,
    activeMatch: activeFindIndex >= 0 ? activeFindIndex + 1 : 0,
    truncated: findTruncated,
    scopeAvailable: findScopeAvailable,
    replaceAllowed:
      mode === "edit" && !suspended && editableIslandIds.size > 0,
    editingUnavailable:
      mode === "edit" && !suspended && editableIslandIds.size === 0,
    ...(replacements === undefined ? {} : { replacements }),
    sequence: findSequence,
  };
  ipcRenderer.send("editor:find-state", payload);
}

function recomputeFind(
  query: string,
  matchCase: boolean,
  options: FindRecomputeOptions = {},
): void {
  findQuery = query;
  findMatchCase = matchCase;
  findMatches = [];
  findTruncated = false;
  findScopeAvailable = hasFindableText();

  if (query.length > 0) {
    const matchText = createLiteralMatcher(query, matchCase);
    visitDocumentTextRuns((run) => {
      for (const match of matchText(
        run.text,
        FIND_MATCH_LIMIT - findMatches.length,
      )) {
        const range = rangeForOffsets(run, match.start, match.end);
        if (range) {
          findMatches.push({
            range,
            ...(run.islandId ? { islandId: run.islandId } : {}),
          });
        }
        if (findMatches.length >= FIND_MATCH_LIMIT) {
          findTruncated = true;
          return false;
        }
      }
      return true;
    });
  }

  const startAtOrAfterIndex = options.startAtOrAfter
    ? findMatches.findIndex(
        (match) =>
          options.startAtOrAfter!.compareBoundaryPoints(
            Range.START_TO_START,
            match.range,
          ) <= 0,
      )
    : -1;
  activeFindIndex = findMatches.length === 0
    ? -1
    : startAtOrAfterIndex >= 0
      ? startAtOrAfterIndex
      : options.startAtOrAfter
        ? 0
        : Math.max(
            0,
            Math.min(options.preferredIndex ?? 0, findMatches.length - 1),
          );
  renderFindHighlights();
  emitFindState(options.replacements);
}

function clearFind(): void {
  findQuery = "";
  findMatchCase = false;
  findMatches = [];
  activeFindIndex = -1;
  findTruncated = false;
  clearFindHighlights();
  emitFindState();
}

function moveFind(direction: 1 | -1): void {
  if (findMatches.length === 0) {
    emitFindState();
    return;
  }
  activeFindIndex =
    (activeFindIndex + direction + findMatches.length) % findMatches.length;
  renderActiveFindHighlight();
  scrollActiveFindMatch();
  emitFindState();
}

function collectPatches(includeAll = false): EditorPatch[] {
  const patches: EditorPatch[] = [];
  const islandIds = includeAll ? baseline.keys() : dirtyIslandIds.values();
  for (const islandId of islandIds) {
    const original = baseline.get(islandId);
    if (original === undefined) {
      continue;
    }
    const element = document.querySelector<HTMLElement>(
      `[data-hw-island="${CSS.escape(islandId)}"]`,
    );
    if (!element) {
      patches.push({ islandId, html: "" });
      continue;
    }
    const html = normalizedOuterHtml(element);
    if (html !== original) {
      patches.push({ islandId, html });
    }
  }
  return patches;
}

function restoreAcceptedPatches(patches: readonly EditorPatch[]): void {
  const accepted = new Map(patches.map((patch) => [patch.islandId, patch.html]));
  for (const [islandId, original] of baseline) {
    const template = document.createElement("template");
    template.innerHTML = accepted.get(islandId) ?? original;
    const replacement = template.content.firstElementChild;
    if (!(replacement instanceof HTMLElement)) {
      continue;
    }
    const current = document.querySelector<HTMLElement>(
      `[data-hw-island="${CSS.escape(islandId)}"]`,
    );
    if (current) {
      current.replaceWith(replacement);
      continue;
    }
    const anchor = islandAnchors.get(islandId);
    if (!anchor?.parent.isConnected) {
      continue;
    }
    const reference =
      anchor.nextSibling?.parentNode === anchor.parent
        ? anchor.nextSibling
        : null;
    anchor.parent.insertBefore(replacement, reference);
  }
  dirtyIslandIds.clear();
  for (const islandId of accepted.keys()) {
    dirtyIslandIds.add(islandId);
  }
  savedRange = null;
  activeIslandId = null;
  editorHistory.length = 0;
  editorHistoryCursor = 0;
  appHistoryOwnsCommands = false;
  clearCompositionFinalizeTimer();
  compositionHistory = null;
  updateEditingState();
  synchronizeKnownHistoryState();
  notifySelection();
  if (findQuery) {
    recomputeFind(findQuery, findMatchCase, {
      preferredIndex: activeFindIndex,
    });
  }
}

function sendPatches(islandId?: string, includeAll = false): void {
  if (!editorSessionId) {
    return;
  }
  if (islandId && baseline.has(islandId)) {
    dirtyIslandIds.add(islandId);
  }
  const payload: EditorPatchEnvelope = {
    sessionId: editorSessionId,
    patches: collectPatches(includeAll),
  };
  ipcRenderer.send("editor:patches-changed", payload);
}

function queryState(command: string): boolean {
  try {
    return document.queryCommandState(command);
  } catch {
    return false;
  }
}

function queryEnabled(command: string): boolean {
  try {
    return document.queryCommandEnabled(command);
  } catch {
    return false;
  }
}

function singleDirectListItem(island: HTMLElement): HTMLLIElement | null {
  if (island.tagName !== "UL" && island.tagName !== "OL") {
    return null;
  }
  const significantNodes = [...island.childNodes].filter(
    (node) => !(node instanceof Text && node.data.trim().length === 0),
  );
  return significantNodes.length === 1 &&
    significantNodes[0] instanceof HTMLLIElement
    ? significantNodes[0]
    : null;
}

function canRunListCommand(
  island: HTMLElement | null,
  listTag: "ul" | "ol",
): boolean {
  if (!island) {
    return false;
  }
  if (BLOCK_TAGS.has(island.tagName)) {
    return true;
  }
  if (island.tagName !== "UL" && island.tagName !== "OL") {
    return false;
  }
  if (island.tagName.toLowerCase() !== listTag) {
    return true;
  }
  const islandId = island.dataset.hwIsland;
  const originalTag = islandId ? originalIslandTags.get(islandId) : undefined;
  return Boolean(
    originalTag &&
      BLOCK_TAGS.has(originalTag) &&
      singleDirectListItem(island),
  );
}

function selectionState(): EditorSelectionState {
  const island = currentIsland();
  const link = document
    .getSelection()
    ?.anchorNode?.parentElement?.closest<HTMLAnchorElement>("a");
  const blockTag = island?.tagName.toLowerCase();
  const block =
    blockTag === "p" ||
    blockTag === "h1" ||
    blockTag === "h2" ||
    blockTag === "h3" ||
    blockTag === "h4" ||
    blockTag === "h5" ||
    blockTag === "h6"
      ? blockTag
      : "other";
  return {
    active:
      mode === "edit" &&
      !suspended &&
      Boolean(island?.dataset.hwIsland) &&
      editableIslandIds.has(island?.dataset.hwIsland ?? ""),
    islandId: island?.dataset.hwIsland,
    block,
    bold: queryState("bold"),
    italic: queryState("italic"),
    underline: queryState("underline"),
    linked: link !== null && link !== undefined,
    ...(link?.getAttribute("href")
      ? { linkHref: link.getAttribute("href") ?? undefined }
      : {}),
    canToggleOrderedList: canRunListCommand(island, "ol"),
    canToggleUnorderedList: canRunListCommand(island, "ul"),
    orderedList: island?.tagName === "OL" || queryState("insertOrderedList"),
    unorderedList:
      island?.tagName === "UL" || queryState("insertUnorderedList"),
    canUndo: appHistoryOwnsCommands
      ? editorHistoryCursor > 0
      : queryEnabled("undo"),
    canRedo: appHistoryOwnsCommands
      ? editorHistoryCursor < editorHistory.length
      : queryEnabled("redo"),
  };
}

function notifySelection(): void {
  const selection = document.getSelection();
  const island = currentIsland();
  if (selection && selection.rangeCount > 0 && island) {
    savedRange = selection.getRangeAt(0).cloneRange();
    activeIslandId = island.dataset.hwIsland ?? null;
  }
  ipcRenderer.send("editor:selection-state", selectionState());
}

function lockedAffordanceForTarget(
  target: EventTarget | null,
  selector = ACTIVE_AFFORDANCE_SELECTOR,
): Element | null {
  if (!(target instanceof Element)) {
    return null;
  }
  const affordance = target.closest(selector);
  if (!affordance) {
    return null;
  }
  const editableIsland = target.closest<HTMLElement>(ISLAND_SELECTOR);
  return affordance === editableIsland &&
    editableIslandIds.has(editableIsland?.dataset.hwIsland ?? "")
    ? null
    : affordance;
}

function allowsLinkedTextSelection(event: Event, affordance: Element): boolean {
  if (
    mode !== "edit" ||
    suspended ||
    !LINK_TEXT_SELECTION_EVENTS.has(event.type) ||
    !(event instanceof MouseEvent) ||
    event.button !== 0 ||
    !(affordance instanceof HTMLAnchorElement) ||
    !affordance.hasAttribute("href")
  ) {
    return false;
  }
  const island = affordance.closest<HTMLElement>(ISLAND_SELECTOR);
  const islandId = island?.dataset.hwIsland;
  return Boolean(
    island &&
      islandId &&
      editableIslandIds.has(islandId),
  );
}

function blockLockedActivation(event: Event): void {
  const affordance = lockedAffordanceForTarget(
    event.target,
    CLICK_AFFORDANCE_SELECTOR,
  );
  if (affordance && !allowsLinkedTextSelection(event, affordance)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

function enforceSafeDocumentFocus(event?: Event): void {
  if (!document.body) {
    return;
  }
  const activeElement =
    event?.target instanceof HTMLElement
      ? event.target
      : document.activeElement;
  if (
    activeElement instanceof HTMLElement &&
    lockedAffordanceForTarget(activeElement)
  ) {
    activeElement.blur();
  }
}

function restoreEditingSurface(island: HTMLElement): void {
  const islandId = island.dataset.hwIsland;
  if (islandId) {
    editableIslandIds.delete(islandId);
  }
  if (!restoreIslandRuntimeBaseline(island)) {
    for (const attribute of ISLAND_RUNTIME_ATTRIBUTES) {
      restoreRuntimeAttribute(island, attribute);
    }
  }
  for (const descendant of island.querySelectorAll("*")) {
    restoreRuntimeAttribute(descendant, "style");
  }
}

function establishEditableSurface(island: HTMLElement): boolean {
  const islandId = island.dataset.hwIsland;
  if (!islandId || !baseline.has(islandId) || isHiddenForFind(island, true)) {
    return false;
  }
  setRuntimeAttribute(island, "contenteditable", "true");
  setRuntimeAttribute(island, "spellcheck", "true");
  setRuntimeAttribute(island, "data-hw-editing", "true");
  setRuntimeAttribute(island, "tabindex", "0");
  removeRuntimeAttribute(island, "aria-disabled");
  const editingElements = [island];
  for (const descendant of island.querySelectorAll<HTMLElement>("*")) {
    if (!descendant.closest(LOCKED_EDITING_DESCENDANT_SELECTOR)) {
      editingElements.push(descendant);
    }
  }
  for (const element of editingElements) {
    const neutralizedAffordance =
      element !== island && element.matches(ACTIVE_AFFORDANCE_SELECTOR);
    for (const [property, value] of EDITING_STYLE_OVERRIDES) {
      if (property !== "pointer-events" || !neutralizedAffordance) {
        setRuntimeStyle(element, property, value);
      }
    }
  }

  const style = getComputedStyle(island);
  const descendantsAreEditable = editingElements.slice(1).every((element) => {
    const descendantStyle = getComputedStyle(element);
    return (
      descendantStyle.userSelect !== "none" &&
      descendantStyle.getPropertyValue("-webkit-user-modify") !== "read-only"
    );
  });
  const editable =
    island.isContentEditable &&
    !isHiddenForFind(island, true) &&
    style.pointerEvents !== "none" &&
    style.userSelect !== "none" &&
    style.getPropertyValue("-webkit-user-modify") !== "read-only" &&
    descendantsAreEditable;
  if (!editable) {
    restoreEditingSurface(island);
    return false;
  }
  editableIslandIds.add(islandId);
  return true;
}

function setMode(nextMode: DocumentMode): void {
  mode = nextMode;
  document.documentElement.dataset.hwMode = nextMode;
  updateEditingState();
  notifySelection();
  emitFindState();
}

function updateEditingState(): void {
  const wantsEditing = mode === "edit" && !suspended;
  document.documentElement.dataset.hwSuspended = String(suspended);
  const islands = [
    ...document.querySelectorAll<HTMLElement>(ISLAND_SELECTOR),
  ];
  for (const island of islands) {
    restoreEditingSurface(island);
  }
  for (const media of document.querySelectorAll(
    INSTRUMENTED_PASSIVE_MEDIA_SELECTOR,
  )) {
    removeRuntimeAttribute(media, "contenteditable");
  }
  enforceSafeDocumentFocus();

  if (wantsEditing) {
    for (const island of islands) {
      establishEditableSurface(island);
    }
  }
  if (wantsEditing && baseline.size > 0 && editableIslandIds.size === 0) {
    document.documentElement.dataset.hwEditingUnavailable = "true";
  } else {
    delete document.documentElement.dataset.hwEditingUnavailable;
  }
}

function restoreSelection(): HTMLElement | null {
  const island = activeIslandId
    ? document.querySelector<HTMLElement>(
        `[data-hw-island="${CSS.escape(activeIslandId)}"]`,
      )
    : null;
  if (
    !island ||
    mode !== "edit" ||
    suspended ||
    !editableIslandIds.has(island.dataset.hwIsland ?? "")
  ) {
    return null;
  }
  const rangeToRestore =
    savedRange && document.contains(savedRange.commonAncestorContainer)
      ? savedRange.cloneRange()
      : null;
  island.focus({ preventScroll: true });
  if (rangeToRestore) {
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(rangeToRestore);
    savedRange = rangeToRestore.cloneRange();
  }
  return island;
}

function placeCaretAtEnd(element: HTMLElement): Range {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let lastText: Text | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text) {
      lastText = node;
    }
  }
  const range = document.createRange();
  if (lastText) {
    range.setStart(lastText, lastText.data.length);
  } else {
    range.selectNodeContents(element);
    range.collapse(false);
  }
  range.collapse(true);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  savedRange = range.cloneRange();
  return range;
}

function captureIslandSelection(
  island: HTMLElement,
): IslandSelectionBookmark | null {
  const selection = document.getSelection();
  if (
    !selection ||
    selection.rangeCount === 0 ||
    islandForNode(selection.anchorNode) !== island ||
    islandForNode(selection.focusNode) !== island
  ) {
    return null;
  }
  const selected = selection.getRangeAt(0);
  const prefix = document.createRange();
  prefix.selectNodeContents(island);
  prefix.setEnd(selected.startContainer, selected.startOffset);
  const throughSelection = document.createRange();
  throughSelection.selectNodeContents(island);
  throughSelection.setEnd(selected.endContainer, selected.endOffset);
  return {
    start: prefix.toString().length,
    end: throughSelection.toString().length,
  };
}

function restoreIslandSelection(
  island: HTMLElement,
  bookmark: IslandSelectionBookmark,
): boolean {
  const walker = document.createTreeWalker(island, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text) {
      textNodes.push(node);
    }
  }
  if (textNodes.length === 0) {
    return false;
  }
  const totalLength = textNodes.reduce((total, node) => total + node.data.length, 0);
  const pointForOffset = (rawOffset: number): { node: Text; offset: number } => {
    let remaining = Math.max(0, Math.min(rawOffset, totalLength));
    for (const node of textNodes) {
      if (remaining <= node.data.length) {
        return { node, offset: remaining };
      }
      remaining -= node.data.length;
    }
    const node = textNodes.at(-1)!;
    return { node, offset: node.data.length };
  };
  const start = pointForOffset(bookmark.start);
  const end = pointForOffset(Math.max(bookmark.start, bookmark.end));
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  savedRange = range.cloneRange();
  return true;
}

function preserveMarkerAfterCommand(islandId: string): HTMLElement | null {
  const existing = document.querySelector<HTMLElement>(
    `[data-hw-island="${CSS.escape(islandId)}"]`,
  );
  if (existing) {
    return existing;
  }
  const selection = document.getSelection();
  let candidate = selection?.anchorNode?.parentElement ?? null;
  while (candidate && candidate !== document.body) {
    if (
      BLOCK_TAGS.has(candidate.tagName) ||
      candidate.tagName === "LI" ||
      candidate.tagName === "UL" ||
      candidate.tagName === "OL"
    ) {
      candidate.dataset.hwIsland = islandId;
      return establishEditableSurface(candidate) ? candidate : null;
    }
    candidate = candidate.parentElement;
  }
  return null;
}

function synchronizeKnownHistoryState(
  snapshot = captureHistoryState(),
): void {
  historyKnownHtml.clear();
  for (const [islandId, html] of snapshot.htmlByIsland) {
    historyKnownHtml.set(islandId, html);
  }
  historyKnownContributions.clear();
  for (const [islandId, contribution] of snapshot.contributionsByIsland) {
    historyKnownContributions.set(islandId, contribution);
  }
  historyKnownFingerprint = snapshot.fingerprint;
  historyKnownLength = snapshot.length;
  historyKnownFirstHash = snapshot.firstHash;
  historyKnownSecondHash = snapshot.secondHash;
}

function updateKnownHistoryIsland(
  islandId: string,
  html: string,
): string | null {
  const islandIndex = historyIslandIndexById.get(islandId);
  const previous = historyKnownContributions.get(islandId);
  if (islandIndex === undefined || !previous) {
    return null;
  }
  const next = historyFingerprintContribution(islandId, html, islandIndex);
  historyKnownLength += next.length - previous.length;
  historyKnownFirstHash =
    (historyKnownFirstHash ^ previous.firstHash ^ next.firstHash) >>> 0;
  historyKnownSecondHash =
    (historyKnownSecondHash - previous.secondHash + next.secondHash) >>> 0;
  historyKnownHtml.set(islandId, html);
  historyKnownContributions.set(islandId, next);
  historyKnownFingerprint = historyFingerprint(
    baseline.size,
    historyKnownLength,
    historyKnownFirstHash,
    historyKnownSecondHash,
  );
  return historyKnownFingerprint;
}

function recordEditorHistory(
  kind: EditorHistoryEntry["kind"],
  islandId: string,
  beforeHtml: string,
  beforeFingerprint: string,
  afterIsland: HTMLElement,
): void {
  const mayUpdateIncrementally =
    kind === "native" &&
    historyKnownFingerprint === beforeFingerprint &&
    historyKnownHtml.get(islandId) === beforeHtml &&
    historyKnownContributions.has(islandId) &&
    historyIslandIndexById.has(islandId);
  const snapshot = mayUpdateIncrementally ? null : captureHistoryState();
  const afterHtml = snapshot
    ? snapshot.htmlByIsland.get(islandId) ?? normalizedOuterHtml(afterIsland)
    : normalizedOuterHtml(afterIsland);
  if (afterHtml === beforeHtml) {
    if (snapshot) {
      synchronizeKnownHistoryState(snapshot);
    }
    return;
  }
  const afterFingerprint = snapshot
    ? snapshot.fingerprint
    : updateKnownHistoryIsland(islandId, afterHtml);
  if (!afterFingerprint) {
    synchronizeKnownHistoryState();
    return;
  }
  if (editorHistoryCursor < editorHistory.length) {
    editorHistory.splice(editorHistoryCursor);
  }
  editorHistory.push({
    kind,
    islandId,
    beforeHtml,
    afterHtml,
    beforeFingerprint,
    afterFingerprint,
  });
  editorHistoryCursor = editorHistory.length;
  if (kind === "structural") {
    appHistoryOwnsCommands = true;
  }
  if (editorHistory.length > EDITOR_HISTORY_LIMIT) {
    const excess = editorHistory.length - EDITOR_HISTORY_LIMIT;
    editorHistory.splice(0, excess);
    editorHistoryCursor -= excess;
  }
  if (snapshot) {
    synchronizeKnownHistoryState(snapshot);
  }
}

function clearCompositionFinalizeTimer(): void {
  if (compositionFinalizeTimer !== null) {
    window.clearTimeout(compositionFinalizeTimer);
    compositionFinalizeTimer = null;
  }
}

function finalizeCompositionHistory(): void {
  clearCompositionFinalizeTimer();
  const transaction = compositionHistory;
  compositionHistory = null;
  if (!transaction) {
    return;
  }
  const island = document.querySelector<HTMLElement>(
    `[data-hw-island="${CSS.escape(transaction.islandId)}"]`,
  );
  if (!island) {
    synchronizeKnownHistoryState();
    return;
  }
  recordEditorHistory(
    "native",
    transaction.islandId,
    transaction.beforeHtml,
    transaction.beforeFingerprint,
    island,
  );
  sendPatches(transaction.islandId);
  if (findQuery) {
    recomputeFind(findQuery, findMatchCase, {
      preferredIndex: activeFindIndex,
    });
  }
  notifySelection();
}

function scheduleCompositionHistoryFinalization(): void {
  clearCompositionFinalizeTimer();
  compositionFinalizeTimer = window.setTimeout(
    finalizeCompositionHistory,
    0,
  );
}

function settleCompositionBeforeMutation(): boolean {
  if (!compositionHistory) {
    return true;
  }
  if (!compositionHistory.ended) {
    return false;
  }
  finalizeCompositionHistory();
  return true;
}

function beginCompositionHistory(target: EventTarget | null): void {
  if (mode !== "edit" || suspended) {
    return;
  }
  if (compositionHistory) {
    finalizeCompositionHistory();
  }
  const island =
    (target instanceof Node ? islandForNode(target) : null) ??
    currentIsland() ??
    (activeIslandId
      ? document.querySelector<HTMLElement>(
          `[data-hw-island="${CSS.escape(activeIslandId)}"]`,
        )
      : null);
  const islandId = island?.dataset.hwIsland;
  if (!island || !islandId || !editableIslandIds.has(islandId)) {
    return;
  }
  compositionHistory = {
    islandId,
    beforeHtml:
      historyKnownHtml.get(islandId) ??
      baseline.get(islandId) ??
      normalizedOuterHtml(island),
    beforeFingerprint:
      historyKnownFingerprint || structuralDocumentFingerprint(),
    ended: false,
  };
}

function editorHistoryEntryAtBoundary(
  entry: EditorHistoryEntry,
  direction: "undo" | "redo",
): boolean {
  const island = document.querySelector<HTMLElement>(
    `[data-hw-island="${CSS.escape(entry.islandId)}"]`,
  );
  const expectedHtml =
    direction === "undo" ? entry.afterHtml : entry.beforeHtml;
  const expectedFingerprint =
    direction === "undo"
      ? entry.afterFingerprint
      : entry.beforeFingerprint;
  return (
    Boolean(island) &&
    normalizedOuterHtml(island!) === expectedHtml &&
    structuralDocumentFingerprint() === expectedFingerprint
  );
}

function restoreEditorHistorySnapshot(
  islandId: string,
  html: string,
): boolean {
  const template = document.createElement("template");
  template.innerHTML = html;
  const replacement = template.content.firstElementChild;
  if (
    !(replacement instanceof HTMLElement) ||
    template.content.children.length !== 1 ||
    replacement.dataset.hwIsland !== islandId
  ) {
    return false;
  }
  const current = document.querySelector<HTMLElement>(
    `[data-hw-island="${CSS.escape(islandId)}"]`,
  );
  if (!current) {
    return false;
  }

  editableIslandIds.delete(islandId);
  current.replaceWith(replacement);
  savedRange = null;
  activeIslandId = islandId;
  updateEditingState();

  const restored = document.querySelector<HTMLElement>(
    `[data-hw-island="${CSS.escape(islandId)}"]`,
  );
  if (!restored) {
    return false;
  }
  if (editableIslandIds.has(islandId)) {
    restored.focus({ preventScroll: true });
    placeCaretAtEnd(restored);
  }
  if (findQuery) {
    recomputeFind(findQuery, findMatchCase, {
      preferredIndex: activeFindIndex,
    });
  } else {
    findScopeAvailable = hasFindableText();
    emitFindState();
  }
  return true;
}

function replayEditorHistory(
  direction: "undo" | "redo",
): HistoryCommandResult | null {
  const entry =
    direction === "undo"
      ? editorHistory[editorHistoryCursor - 1]
      : editorHistory[editorHistoryCursor];
  if (!entry || !editorHistoryEntryAtBoundary(entry, direction)) {
    return null;
  }

  replayingEditorHistory = true;
  let changed = false;
  try {
    changed = restoreEditorHistorySnapshot(
      entry.islandId,
      direction === "undo" ? entry.beforeHtml : entry.afterHtml,
    );
  } finally {
    replayingEditorHistory = false;
  }
  if (changed) {
    editorHistoryCursor += direction === "undo" ? -1 : 1;
    synchronizeKnownHistoryState();
  }
  return { changed, islandId: entry.islandId };
}

function reconcileNativeHistory(direction: "undo" | "redo"): void {
  const fingerprint = structuralDocumentFingerprint();
  if (direction === "undo") {
    for (let index = editorHistoryCursor - 1; index >= 0; index -= 1) {
      if (editorHistory[index]!.beforeFingerprint === fingerprint) {
        editorHistoryCursor = index;
        synchronizeKnownHistoryState();
        return;
      }
    }
  } else {
    for (let index = editorHistoryCursor; index < editorHistory.length; index += 1) {
      if (editorHistory[index]!.afterFingerprint === fingerprint) {
        editorHistoryCursor = index + 1;
        synchronizeKnownHistoryState();
        return;
      }
    }
  }
  synchronizeKnownHistoryState();
}

function executeHistoryCommand(
  direction: "undo" | "redo",
): HistoryCommandResult {
  if (mode !== "edit" || suspended) {
    return { changed: false };
  }
  if (appHistoryOwnsCommands) {
    return replayEditorHistory(direction) ?? { changed: false };
  }

  const island = restoreSelection();
  const islandId = island?.dataset.hwIsland ?? activeIslandId ?? undefined;
  if (!islandId) {
    return { changed: false };
  }
  return {
    changed: document.execCommand(direction),
    islandId,
  };
}

function convertIslandToList(
  island: HTMLElement,
  islandId: string,
  listTag: "ul" | "ol",
  selectionBookmark: IslandSelectionBookmark | null,
): boolean {
  if (!canRunListCommand(island, listTag)) {
    return false;
  }
  if (island.tagName === "UL" || island.tagName === "OL") {
    if (island.tagName.toLowerCase() === listTag) {
      return replaceIslandBlock(
        island,
        islandId,
        "p",
        selectionBookmark,
      );
    }
    const list = document.createElement(listTag);
    copyCleanIslandAttributes(island, list);
    while (island.firstChild) {
      list.append(island.firstChild);
    }
    island.replaceWith(list);
    if (!establishEditableSurface(list)) {
      while (list.firstChild) {
        island.append(list.firstChild);
      }
      list.replaceWith(island);
      return false;
    }
    activeIslandId = islandId;
    list.focus({ preventScroll: true });
    if (!selectionBookmark || !restoreIslandSelection(list, selectionBookmark)) {
      placeCaretAtEnd(list);
    }
    return true;
  }
  if (!BLOCK_TAGS.has(island.tagName)) {
    return false;
  }

  const list = document.createElement(listTag);
  copyCleanIslandAttributes(island, list);
  const item = document.createElement("li");
  while (island.firstChild) {
    item.append(island.firstChild);
  }
  list.append(item);
  island.replaceWith(list);
  if (!establishEditableSurface(list)) {
    while (item.firstChild) {
      island.append(item.firstChild);
    }
    list.replaceWith(island);
    return false;
  }

  list.focus({ preventScroll: true });
  placeCaretAtEnd(item);
  activeIslandId = islandId;
  return true;
}

function replaceIslandBlock(
  island: HTMLElement,
  islandId: string,
  blockTag: "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6",
  selectionBookmark: IslandSelectionBookmark | null,
): boolean {
  const sourceListItem = singleDirectListItem(island);
  if (
    (!BLOCK_TAGS.has(island.tagName) && !sourceListItem) ||
    island.tagName.toLowerCase() === blockTag
  ) {
    return false;
  }

  const replacement = document.createElement(blockTag);
  copyCleanIslandAttributes(island, replacement);
  const contentSource = sourceListItem ?? island;
  while (contentSource.firstChild) {
    replacement.append(contentSource.firstChild);
  }
  island.replaceWith(replacement);
  if (!establishEditableSurface(replacement)) {
    while (replacement.firstChild) {
      contentSource.append(replacement.firstChild);
    }
    replacement.replaceWith(island);
    establishEditableSurface(island);
    return false;
  }

  activeIslandId = islandId;
  replacement.focus({ preventScroll: true });
  if (
    !selectionBookmark ||
    !restoreIslandSelection(replacement, selectionBookmark)
  ) {
    placeCaretAtEnd(replacement);
  }
  return true;
}

function execute(command: EditorCommand): boolean {
  if (!settleCompositionBeforeMutation()) {
    return false;
  }
  if (command.name === "undo" || command.name === "redo") {
    const result = executeHistoryCommand(command.name);
    if (result.islandId) {
      const resultingIsland = preserveMarkerAfterCommand(result.islandId);
      if (resultingIsland) {
        enforceSafeDocumentFocus();
      }
      sendPatches(result.islandId);
    }
    notifySelection();
    return result.changed;
  }

  const island = restoreSelection();
  if (!island) {
    return false;
  }
  const islandId = island?.dataset.hwIsland ?? activeIslandId;
  if (!islandId) {
    return false;
  }
  const selectionBookmark = captureIslandSelection(island);

  document.execCommand("styleWithCSS", false, "false");
  const structuralChange =
    command.name === "unordered-list" ||
    command.name === "ordered-list" ||
    command.name === "format-block";
  const beforeStructuralHtml = structuralChange
    ? normalizedOuterHtml(island)
    : undefined;
  const beforeStructuralFingerprint = structuralChange
    ? structuralDocumentFingerprint()
    : undefined;
  let changed = false;
  switch (command.name) {
    case "bold":
      changed = document.execCommand("bold");
      break;
    case "italic":
      changed = document.execCommand("italic");
      break;
    case "underline":
      changed = document.execCommand("underline");
      break;
    case "unordered-list":
      changed = island
        ? convertIslandToList(island, islandId, "ul", selectionBookmark)
        : false;
      break;
    case "ordered-list":
      changed = island
        ? convertIslandToList(island, islandId, "ol", selectionBookmark)
        : false;
      break;
    case "format-block":
      changed = island
        ? replaceIslandBlock(
            island,
            islandId,
            command.value,
            selectionBookmark,
          )
        : false;
      break;
    case "link":
      if (!isSafeLinkHref(command.href)) {
        return false;
      }
      changed = document.execCommand("createLink", false, command.href);
      break;
    case "unlink":
      changed = document.execCommand("unlink");
      break;
  }

  const resultingIsland = preserveMarkerAfterCommand(islandId);
  if (resultingIsland) {
    enforceSafeDocumentFocus();
    if (
      changed &&
      beforeStructuralHtml !== undefined &&
      beforeStructuralFingerprint !== undefined
    ) {
      recordEditorHistory(
        "structural",
        islandId,
        beforeStructuralHtml,
        beforeStructuralFingerprint,
        resultingIsland,
      );
    } else if (
      changed &&
      !structuralChange &&
      historyKnownHtml.get(islandId) !== normalizedOuterHtml(resultingIsland)
    ) {
      recordEditorHistory(
        "native",
        islandId,
        historyKnownHtml.get(islandId) ?? baseline.get(islandId) ?? "",
        historyKnownFingerprint || structuralDocumentFingerprint(),
        resultingIsland,
      );
    }
  }
  sendPatches(islandId);
  notifySelection();
  return changed;
}

function selectFindRange(range: Range): void {
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function executeFindCommand(command: EditorFindCommand): boolean {
  if (command.name === "clear-find") {
    clearFind();
    return true;
  }

  const queryChanged =
    command.query !== findQuery || command.matchCase !== findMatchCase;
  if (queryChanged || command.name === "find") {
    recomputeFind(command.query, command.matchCase);
  }

  if (command.name === "find") {
    scrollActiveFindMatch();
    return true;
  }
  if (command.name === "find-next") {
    if (!queryChanged) {
      moveFind(1);
    } else {
      scrollActiveFindMatch();
    }
    return true;
  }
  if (command.name === "find-previous") {
    if (!queryChanged) {
      moveFind(-1);
    } else {
      scrollActiveFindMatch();
    }
    return true;
  }
  if (mode !== "edit" || suspended) {
    emitFindState();
    return false;
  }
  if (!settleCompositionBeforeMutation()) {
    emitFindState(0);
    return false;
  }

  if (command.name === "replace-current") {
    const match = findMatches[activeFindIndex];
    const islandId = match?.islandId;
    if (!match || !islandId || !editableIslandIds.has(islandId)) {
      emitFindState(0);
      return false;
    }
    const previousIndex = activeFindIndex;
    selectFindRange(match.range);
    replacingBatch = true;
    let changed = false;
    try {
      changed = document.execCommand(
        "insertText",
        false,
        command.replacement,
      );
    } finally {
      replacingBatch = false;
    }
    if (changed) {
      dirtyIslandIds.add(islandId);
      sendPatches();
    }
    const selection = document.getSelection();
    const postInsertCaret =
      changed && selection?.rangeCount
        ? selection.getRangeAt(0).cloneRange()
        : undefined;
    recomputeFind(command.query, command.matchCase, {
      preferredIndex: previousIndex,
      replacements: changed ? 1 : 0,
      startAtOrAfter: postInsertCaret,
    });
    notifySelection();
    return changed;
  }

  const matches = findMatches.filter(
    (match): match is FindMatch & { islandId: string } =>
      Boolean(match.islandId) && editableIslandIds.has(match.islandId ?? ""),
  );
  if (matches.length === 0) {
    emitFindState(0);
    return false;
  }
  if (findTruncated) {
    emitFindState(0);
    return false;
  }
  const touched = new Set<string>();
  let replacements = 0;
  replacingBatch = true;
  try {
    for (const match of matches.reverse()) {
      selectFindRange(match.range);
      if (document.execCommand("insertText", false, command.replacement)) {
        touched.add(match.islandId);
        replacements += 1;
      }
    }
  } finally {
    replacingBatch = false;
  }
  for (const islandId of touched) {
    dirtyIslandIds.add(islandId);
  }
  if (touched.size > 0) {
    sendPatches();
  }
  recomputeFind(command.query, command.matchCase, {
    replacements,
  });
  notifySelection();
  return replacements > 0;
}

function sanitizePasteNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeHtmlText(node.textContent ?? "");
  }
  if (!(node instanceof HTMLElement)) {
    return "";
  }
  const tag = node.tagName.toLowerCase();
  if (DROP_WITH_CONTENT.has(tag)) {
    return "";
  }
  const children = [...node.childNodes].map(sanitizePasteNode).join("");
  if (PASTE_BREAK_TAGS.has(tag)) {
    return `${children}<br>`;
  }
  if (!PASTE_TAGS.has(tag)) {
    return children;
  }
  if (tag === "a") {
    const href = node.getAttribute("href");
    return href && isSafeLinkHref(href)
      ? `<a href="${href
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")}">${children}</a>`
      : children;
  }
  if (tag === "br") {
    return "<br>";
  }
  const normalized = tag === "b" ? "strong" : tag === "i" ? "em" : tag;
  return `<${normalized}>${children}</${normalized}>`;
}

function sanitizePastedHtml(rawHtml: string): string {
  const parsed = new DOMParser().parseFromString(rawHtml, "text/html");
  return [...parsed.body.childNodes]
    .map(sanitizePasteNode)
    .join("")
    .replaceAll(/(?:<br>){2,}/g, "<br>")
    .replace(/(?:<br>)+$/, "");
}

function injectEditorStyles(): void {
  const style = document.createElement("style");
  style.dataset.htmlWriter = "editor";
  style.textContent = `
    html[data-hw-mode="edit"] [data-hw-island][data-hw-editing="true"] {
      cursor: text !important;
      outline: 1px solid transparent;
      outline-offset: 3px;
      transition: outline-color 120ms ease, box-shadow 120ms ease;
    }
    html[data-hw-mode="edit"] [data-hw-island][data-hw-editing="true"]:hover {
      outline-color: rgba(10, 132, 255, .34);
    }
    html[data-hw-mode="edit"] [data-hw-island][data-hw-editing="true"]:focus {
      outline: 2px solid #0a84ff;
      outline-offset: 4px;
      box-shadow: 0 0 0 4px rgba(10, 132, 255, .12);
    }
    ::highlight(${FIND_HIGHLIGHT}) {
      color: inherit;
      background: rgba(255, 204, 0, .42);
    }
    ::highlight(${ACTIVE_FIND_HIGHLIGHT}) {
      color: inherit;
      background: rgba(255, 149, 0, .78);
      text-decoration: underline;
      text-decoration-color: rgba(121, 67, 0, .62);
      text-underline-offset: 2px;
    }
    iframe, frame, object, embed { pointer-events: none !important; }
  `;
  document.head.append(style);
}

function initialize(): void {
  injectEditorStyles();
  for (const island of document.querySelectorAll<HTMLElement>(ISLAND_SELECTOR)) {
    const islandId = island.dataset.hwIsland;
    if (!islandId) {
      continue;
    }
    historyIslandIndexById.set(islandId, baseline.size);
    captureIslandRuntimeBaseline(islandId, island);
    originalIslandTags.set(islandId, island.tagName);
    baseline.set(islandId, normalizedOuterHtml(island));
    if (island.parentNode) {
      islandAnchors.set(islandId, {
        parent: island.parentNode,
        nextSibling: island.nextSibling,
      });
    }
  }
  findScopeAvailable = hasFindableText();
  setMode(mode);
  synchronizeKnownHistoryState();

  document.addEventListener("selectionchange", notifySelection);
  document.addEventListener("focusin", enforceSafeDocumentFocus, true);
  document.addEventListener(
    "compositionstart",
    (event) => beginCompositionHistory(event.target),
    true,
  );
  document.addEventListener(
    "compositionend",
    () => {
      if (compositionHistory) {
        compositionHistory.ended = true;
        scheduleCompositionHistoryFinalization();
      }
    },
    true,
  );
  document.addEventListener("input", (event) => {
    const inputEvent = event as InputEvent;
    const eventIsland =
      (event.target instanceof Node ? islandForNode(event.target) : null) ??
      currentIsland() ??
      (activeIslandId
        ? document.querySelector<HTMLElement>(
            `[data-hw-island="${CSS.escape(activeIslandId)}"]`,
          )
        : null);
    const eventIslandId = eventIsland?.dataset.hwIsland;
    if (
      !compositionHistory &&
      (inputEvent.isComposing || inputEvent.inputType === "insertCompositionText")
    ) {
      beginCompositionHistory(event.target);
    }
    if (
      compositionHistory &&
      eventIslandId === compositionHistory.islandId
    ) {
      if (compositionHistory.ended) {
        scheduleCompositionHistoryFinalization();
      }
      enforceSafeDocumentFocus();
      notifySelection();
      return;
    }
    if (!replayingEditorHistory) {
      if (
        !appHistoryOwnsCommands &&
        (inputEvent.inputType === "historyUndo" ||
          inputEvent.inputType === "historyRedo")
      ) {
        reconcileNativeHistory(
          inputEvent.inputType === "historyUndo" ? "undo" : "redo",
        );
      } else if (eventIsland && eventIslandId) {
        recordEditorHistory(
          "native",
          eventIslandId,
          historyKnownHtml.get(eventIslandId) ?? baseline.get(eventIslandId) ?? "",
          historyKnownFingerprint || structuralDocumentFingerprint(),
          eventIsland,
        );
      } else {
        synchronizeKnownHistoryState();
      }
    }
    if (!replacingBatch) {
      if (eventIsland) {
        enforceSafeDocumentFocus();
      }
      sendPatches(eventIslandId ?? activeIslandId ?? undefined);
      if (findQuery) {
        recomputeFind(findQuery, findMatchCase, {
          preferredIndex: activeFindIndex,
        });
      }
    }
    notifySelection();
  });
  document.addEventListener(
    "beforeinput",
    (event) => {
      if (
        mode !== "edit" ||
        suspended ||
        lockedAffordanceForTarget(event.target)
      ) {
        event.preventDefault();
        return;
      }
      const selection = document.getSelection();
      const island = currentIsland();
      if (
        !selection ||
        selection.rangeCount === 0 ||
        islandForNode(selection.anchorNode) !== islandForNode(selection.focusNode) ||
        !island
      ) {
        event.preventDefault();
        return;
      }
      if (
        event.inputType === "insertParagraph" &&
        island.tagName !== "UL" &&
        island.tagName !== "OL"
      ) {
        event.preventDefault();
        document.execCommand("insertLineBreak");
      }
    },
    true,
  );
  document.addEventListener(
    "paste",
    (event) => {
      if (
        mode !== "edit" ||
        suspended ||
        !currentIsland() ||
        lockedAffordanceForTarget(event.target)
      ) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const rawHtml = event.clipboardData?.getData("text/html");
      const insertion = rawHtml
        ? sanitizePastedHtml(rawHtml)
        : escapeHtmlText(event.clipboardData?.getData("text/plain") ?? "").replaceAll(
            /\r?\n/g,
            "<br>",
          );
      document.execCommand("insertHTML", false, insertion);
    },
    true,
  );
  document.addEventListener("drop", (event) => event.preventDefault(), true);
  document.addEventListener("submit", (event) => event.preventDefault(), true);
  for (const eventName of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "auxclick",
    "dblclick",
    "dragstart",
  ]) {
    document.addEventListener(eventName, blockLockedActivation, true);
  }
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (
        event.key === "Tab" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        const editableIslands = [
          ...document.querySelectorAll<HTMLElement>(ISLAND_SELECTOR),
        ].filter((island) =>
          editableIslandIds.has(island.dataset.hwIsland ?? ""),
        );
        const activeIsland =
          document.activeElement instanceof Element
            ? document.activeElement.closest<HTMLElement>(ISLAND_SELECTOR)
            : null;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (
          mode === "edit" &&
          !suspended &&
          editableIslands.length > 0
        ) {
          const activeIndex = activeIsland
            ? editableIslands.indexOf(activeIsland)
            : -1;
          const targetIndex =
            activeIndex < 0
              ? event.shiftKey
                ? editableIslands.length - 1
                : 0
              : activeIndex + (event.shiftKey ? -1 : 1);
          const target = editableIslands[targetIndex];
          if (target) {
            activeIslandId = target.dataset.hwIsland ?? null;
            target.focus({ preventScroll: true });
            placeCaretAtEnd(target);
            notifySelection();
            return;
          }
        }
        ipcRenderer.send(
          "editor:focus-boundary",
          event.shiftKey ? "backward" : "forward",
        );
        return;
      }
      const activeAffordance = lockedAffordanceForTarget(event.target);
      if (!event.metaKey && !event.ctrlKey && activeAffordance) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (document.activeElement === activeAffordance) {
          (activeAffordance as HTMLElement).blur();
        }
          return;
      }
      if (!event.metaKey) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "f" && event.altKey) {
        event.preventDefault();
        ipcRenderer.send("editor:shortcut", "replace");
      } else if (key === "f" && !event.altKey) {
        event.preventDefault();
        ipcRenderer.send("editor:shortcut", "find");
      } else if (key === "g" && !event.altKey) {
        event.preventDefault();
        ipcRenderer.send(
          "editor:shortcut",
          event.shiftKey ? "find-previous" : "find-next",
        );
      } else if (event.altKey) {
        return;
      } else if (key === "s") {
        event.preventDefault();
        ipcRenderer.send("editor:shortcut", "save");
      } else if (key === "e") {
        event.preventDefault();
        ipcRenderer.send("editor:shortcut", "toggle-mode");
      } else if (key === "k") {
        event.preventDefault();
        ipcRenderer.send("editor:shortcut", "link");
      } else if (key === "b") {
        event.preventDefault();
        execute({ name: "bold" });
      } else if (key === "i") {
        event.preventDefault();
        execute({ name: "italic" });
      } else if (key === "u") {
        event.preventDefault();
        execute({ name: "underline" });
      } else if (key === "z" && event.shiftKey) {
        event.preventDefault();
        execute({ name: "redo" });
      } else if (key === "z") {
        event.preventDefault();
        execute({ name: "undo" });
      }
    },
    true,
  );

  ipcRenderer.send("editor:ready");
  notifySelection();
  emitFindState();
}

ipcRenderer.on("editor:set-mode", (_event, nextMode: DocumentMode) => {
  if (nextMode === "edit" || nextMode === "preview") {
    setMode(nextMode);
  }
});
ipcRenderer.on("editor:set-suspended", (_event, nextSuspended: unknown) => {
  if (typeof nextSuspended === "boolean") {
    suspended = nextSuspended;
    updateEditingState();
    notifySelection();
    emitFindState();
  }
});
ipcRenderer.on("editor:request-flush", (_event, request: unknown) => {
  const candidate = request as Partial<EditorFlushRequest> | null;
  if (
    candidate &&
    candidate.sessionId === editorSessionId &&
    typeof candidate.token === "string" &&
    candidate.token.length >= 8 &&
    candidate.token.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(candidate.token)
  ) {
    sendPatches(undefined, true);
    const response: EditorFlushRequest = {
      sessionId: candidate.sessionId,
      token: candidate.token,
    };
    ipcRenderer.send("editor:patches-flushed", response);
  }
});
ipcRenderer.on("editor:restore-patches", (_event, value: unknown) => {
  const candidate = value as Partial<EditorPatchEnvelope> | null;
  if (
    candidate?.sessionId === editorSessionId &&
    Array.isArray(candidate.patches)
  ) {
    restoreAcceptedPatches(candidate.patches);
  }
});
ipcRenderer.on("editor:run-command", (_event, command: EditorCommand) => {
  execute(command);
});
ipcRenderer.on(
  "editor:run-find-command",
  (_event, command: EditorFindCommand) => {
    executeFindCommand(command);
  },
);

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", initialize, { once: true });
} else {
  initialize();
}
