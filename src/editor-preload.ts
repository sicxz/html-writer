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
const FIND_LOCKED_TAGS = new Set([
  "AUDIO",
  "BUTTON",
  "CANVAS",
  "EMBED",
  "FORM",
  "IFRAME",
  "IMG",
  "INPUT",
  "MATH",
  "OBJECT",
  "PICTURE",
  "SELECT",
  "SOURCE",
  "SVG",
  "TEXTAREA",
  "VIDEO",
]);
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

let mode: DocumentMode = "preview";
let suspended = false;
let savedRange: Range | null = null;
let activeIslandId: string | null = null;
let findQuery = "";
let findMatchCase = false;
let findMatches: FindMatch[] = [];
let activeFindIndex = -1;
let findTruncated = false;
let findSequence = 0;
let replacingBatch = false;
const baseline = new Map<string, string>();
const dirtyIslandIds = new Set<string>();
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
}

interface FindRecomputeOptions {
  preferredIndex?: number;
  replacements?: number;
  startAtOrAfter?: Range;
}

interface FindMatch {
  islandId: string;
  range: Range;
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

function normalizedOuterHtml(element: HTMLElement): string {
  const clone = element.cloneNode(true) as HTMLElement;
  clone.removeAttribute("contenteditable");
  clone.removeAttribute("spellcheck");
  clone.removeAttribute("data-hw-editing");
  for (const descendant of clone.querySelectorAll<HTMLElement>("[contenteditable]")) {
    descendant.removeAttribute("contenteditable");
    descendant.removeAttribute("spellcheck");
    descendant.removeAttribute("data-hw-editing");
  }
  return clone.outerHTML;
}

function isHiddenForFind(
  element: HTMLElement,
  includeAncestors = false,
): boolean {
  let current: HTMLElement | null = element;
  while (current) {
    const style = getComputedStyle(current);
    if (
      current.hidden ||
      current.inert ||
      current.getAttribute("aria-hidden") === "true" ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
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

function collectTextRuns(island: HTMLElement): TextRun[] {
  if (isHiddenForFind(island, true)) {
    return [];
  }
  const runs: TextRun[] = [];
  let text = "";
  let pieces: TextPiece[] = [];

  const flush = (): void => {
    if (text.length > 0 && pieces.length > 0) {
      runs.push({ text, pieces });
    }
    text = "";
    pieces = [];
  };

  const visit = (node: Node): void => {
    if (node instanceof Text) {
      const value = node.data;
      if (value.length > 0) {
        const start = text.length;
        text += value;
        pieces.push({ node, start, end: text.length });
      }
      return;
    }
    if (!(node instanceof HTMLElement)) {
      return;
    }
    const isRoot = node === island;
    const locked =
      !isRoot &&
      (node.contentEditable === "false" ||
        isHiddenForFind(node) ||
        FIND_LOCKED_TAGS.has(node.tagName));
    if (locked || node.tagName === "BR") {
      flush();
      return;
    }
    const boundary = !isRoot && FIND_BOUNDARY_TAGS.has(node.tagName);
    if (boundary) {
      flush();
    }
    for (const child of node.childNodes) {
      visit(child);
    }
    if (boundary) {
      flush();
    }
  };

  visit(island);
  flush();
  return runs;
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
    scopeAvailable: baseline.size > 0,
    replaceAllowed: mode === "edit" && !suspended && baseline.size > 0,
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

  if (query.length > 0) {
    const matchText = createLiteralMatcher(query, matchCase);
    outer: for (const island of document.querySelectorAll<HTMLElement>(
      ISLAND_SELECTOR,
    )) {
      const islandId = island.dataset.hwIsland;
      if (!islandId || !baseline.has(islandId)) {
        continue;
      }
      for (const run of collectTextRuns(island)) {
        for (const match of matchText(
          run.text,
          FIND_MATCH_LIMIT - findMatches.length,
        )) {
          const range = rangeForOffsets(run, match.start, match.end);
          if (range) {
            findMatches.push({ islandId, range });
          }
          if (findMatches.length >= FIND_MATCH_LIMIT) {
            findTruncated = true;
            break outer;
          }
        }
      }
    }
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
  updateEditingState();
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
    active: mode === "edit" && !suspended && island !== null,
    islandId: island?.dataset.hwIsland,
    block,
    bold: queryState("bold"),
    italic: queryState("italic"),
    underline: queryState("underline"),
    linked: link !== null && link !== undefined,
    ...(link?.getAttribute("href")
      ? { linkHref: link.getAttribute("href") ?? undefined }
      : {}),
    orderedList: queryState("insertOrderedList"),
    unorderedList: queryState("insertUnorderedList"),
    canUndo: queryEnabled("undo"),
    canRedo: queryEnabled("redo"),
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

function setMode(nextMode: DocumentMode): void {
  mode = nextMode;
  document.documentElement.dataset.hwMode = nextMode;
  updateEditingState();
  notifySelection();
  emitFindState();
}

function updateEditingState(): void {
  const editable = mode === "edit" && !suspended;
  document.documentElement.dataset.hwSuspended = String(suspended);
  for (const island of document.querySelectorAll<HTMLElement>(ISLAND_SELECTOR)) {
    island.contentEditable = String(editable);
    island.spellcheck = editable;
    if (editable) {
      island.dataset.hwEditing = "true";
    } else {
      delete island.dataset.hwEditing;
    }
  }
}

function restoreSelection(): HTMLElement | null {
  const island = activeIslandId
    ? document.querySelector<HTMLElement>(
        `[data-hw-island="${CSS.escape(activeIslandId)}"]`,
      )
    : null;
  if (!island || mode !== "edit" || suspended) {
    return null;
  }
  island.focus({ preventScroll: true });
  if (savedRange && document.contains(savedRange.commonAncestorContainer)) {
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(savedRange);
  }
  return island;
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
      candidate.contentEditable = "true";
      candidate.spellcheck = true;
      candidate.dataset.hwEditing = "true";
      return candidate;
    }
    candidate = candidate.parentElement;
  }
  return null;
}

function convertIslandToList(
  island: HTMLElement,
  islandId: string,
  listTag: "ul" | "ol",
): boolean {
  if (island.tagName === "UL" || island.tagName === "OL") {
    if (island.tagName.toLowerCase() === listTag) {
      return false;
    }
    const list = document.createElement(listTag);
    for (const attribute of [...island.attributes]) {
      list.setAttribute(attribute.name, attribute.value);
    }
    while (island.firstChild) {
      list.append(island.firstChild);
    }
    island.replaceWith(list);
    list.contentEditable = "true";
    list.spellcheck = true;
    list.dataset.hwEditing = "true";
    activeIslandId = islandId;
    if (savedRange && document.contains(savedRange.commonAncestorContainer)) {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(savedRange);
    }
    return true;
  }
  if (!BLOCK_TAGS.has(island.tagName)) {
    return false;
  }

  const list = document.createElement(listTag);
  list.dataset.hwIsland = islandId;
  const item = document.createElement("li");
  while (island.firstChild) {
    item.append(island.firstChild);
  }
  list.append(item);
  island.replaceWith(list);
  list.contentEditable = "true";
  list.spellcheck = true;
  list.dataset.hwEditing = "true";

  const range = document.createRange();
  range.selectNodeContents(item);
  range.collapse(false);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  savedRange = range.cloneRange();
  activeIslandId = islandId;
  return true;
}

function execute(command: EditorCommand): boolean {
  const island = restoreSelection();
  if (!island && command.name !== "undo" && command.name !== "redo") {
    return false;
  }
  const islandId = island?.dataset.hwIsland ?? activeIslandId;
  if (!islandId) {
    return false;
  }

  document.execCommand("styleWithCSS", false, "false");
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
      changed = island ? convertIslandToList(island, islandId, "ul") : false;
      break;
    case "ordered-list":
      changed = island ? convertIslandToList(island, islandId, "ol") : false;
      break;
    case "undo":
      changed = document.execCommand("undo");
      break;
    case "redo":
      changed = document.execCommand("redo");
      break;
    case "format-block":
      changed = document.execCommand("formatBlock", false, command.value);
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

  preserveMarkerAfterCommand(islandId);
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

  if (command.name === "replace-current") {
    const match = findMatches[activeFindIndex];
    if (!match) {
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
      dirtyIslandIds.add(match.islandId);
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

  const matches = [...findMatches];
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
    html[data-hw-mode="preview"] [data-hw-island] {
      cursor: default !important;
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
    form, iframe, object, embed { pointer-events: none !important; }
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
    baseline.set(islandId, normalizedOuterHtml(island));
    if (island.parentNode) {
      islandAnchors.set(islandId, {
        parent: island.parentNode,
        nextSibling: island.nextSibling,
      });
    }
  }
  setMode(mode);

  document.addEventListener("selectionchange", notifySelection);
  document.addEventListener("input", (event) => {
    const eventIsland =
      event.target instanceof Node ? islandForNode(event.target) : null;
    if (!replacingBatch) {
      sendPatches(eventIsland?.dataset.hwIsland ?? activeIslandId ?? undefined);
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
      if (mode !== "edit" || suspended) {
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
      if (mode !== "edit" || suspended || !currentIsland()) {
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
  document.addEventListener(
    "click",
    (event) => {
      if ((event.target as Element).closest("a, button, input, select, textarea")) {
        event.preventDefault();
      }
    },
    true,
  );
  const isMac = process.platform === "darwin";
  document.addEventListener(
    "keydown",
    (event) => {
      const primaryModifier = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!primaryModifier) {
        return;
      }
      const key = event.key.toLowerCase();
      if ((key === "f" && event.altKey) || (!isMac && key === "h" && !event.altKey && !event.shiftKey)) {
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
      } else if ((key === "z" && event.shiftKey) || (!isMac && key === "y" && !event.shiftKey)) {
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
