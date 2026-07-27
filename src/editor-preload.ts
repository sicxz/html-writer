import { ipcRenderer } from "electron";

import type {
  DocumentMode,
  EditorCommand,
  EditorFlushRequest,
  EditorPatch,
  EditorPatchEnvelope,
  EditorSelectionState,
} from "./shared/contracts";
import { escapeHtmlText } from "./shared/html";
import { isSafeLinkHref } from "./shared/security";

const ISLAND_SELECTOR = "[data-hw-island]";
const BLOCK_TAGS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6"]);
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
const baseline = new Map<string, string>();
const dirtyIslandIds = new Set<string>();
const islandAnchors = new Map<
  string,
  { parent: Node; nextSibling: Node | null }
>();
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

function selectionState(): EditorSelectionState {
  const island = currentIsland();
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
    linked:
      document.getSelection()?.anchorNode?.parentElement?.closest("a") !== null,
    orderedList: queryState("insertOrderedList"),
    unorderedList: queryState("insertUnorderedList"),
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
      outline: 1px dashed rgba(49, 87, 213, .22);
      outline-offset: 3px;
    }
    html[data-hw-mode="edit"] [data-hw-island][data-hw-editing="true"]:focus {
      outline: 2px solid #3157d5;
      outline-offset: 4px;
    }
    html[data-hw-mode="preview"] [data-hw-island] {
      cursor: default !important;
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
    sendPatches(eventIsland?.dataset.hwIsland ?? activeIslandId ?? undefined);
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
  document.addEventListener(
    "keydown",
    (event) => {
      if (!event.metaKey || event.altKey) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "s") {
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

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", initialize, { once: true });
} else {
  initialize();
}
