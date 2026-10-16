import { readFile } from "node:fs/promises";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "parse5";

interface HtmlAttribute {
  name: string;
  value: string;
}

interface HtmlNode {
  nodeName: string;
  attrs?: HtmlAttribute[];
  childNodes?: HtmlNode[];
}

let html = "";
let renderer = "";
let styles = "";
let documentTree: HtmlNode;

beforeAll(async () => {
  [html, renderer, styles] = await Promise.all([
    readFile(path.resolve("src/index.html"), "utf8"),
    readFile(path.resolve("src/renderer.ts"), "utf8"),
    readFile(path.resolve("src/styles.css"), "utf8"),
  ]);
  documentTree = parse(html) as unknown as HtmlNode;
});

function elementById(node: HtmlNode, id: string): HtmlNode | undefined {
  if (node.attrs?.some((attribute) => attribute.name === "id" && attribute.value === id)) {
    return node;
  }
  for (const child of node.childNodes ?? []) {
    const match = elementById(child, id);
    if (match) {
      return match;
    }
  }
  return undefined;
}

function attributes(node: HtmlNode | undefined): Map<string, string> {
  return new Map((node?.attrs ?? []).map((attribute) => [attribute.name, attribute.value]));
}

function sourceSection(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex + start.length);
  expect(startIndex, `Missing source marker: ${start}`).toBeGreaterThanOrEqual(0);
  expect(endIndex, `Missing source marker: ${end}`).toBeGreaterThan(startIndex);
  return source.slice(startIndex, endIndex);
}

function cssBlock(source: string, selector: string, startAt = 0): string {
  const selectorIndex = source.indexOf(selector, startAt);
  expect(selectorIndex, `Missing CSS selector: ${selector}`).toBeGreaterThanOrEqual(0);
  const openingBrace = source.indexOf("{", selectorIndex + selector.length);
  expect(openingBrace).toBeGreaterThan(selectorIndex);
  let depth = 0;
  for (let index = openingBrace; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openingBrace + 1, index);
      }
    }
  }
  throw new Error(`Unterminated CSS block: ${selector}`);
}

function colorVariables(block: string): Map<string, string> {
  const variables = new Map<string, string>();
  for (const match of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi)) {
    variables.set(match[1]!, match[2]!.toLowerCase());
  }
  return variables;
}

function rgb(hex: string): [number, number, number] {
  const channels = hex.slice(1).match(/.{2}/g);
  if (!channels || channels.length !== 3) {
    throw new Error(`Expected a six-digit hex color, received ${hex}`);
  }
  return channels.map((channel) => Number.parseInt(channel, 16)) as [
    number,
    number,
    number,
  ];
}

function luminance(hex: string): number {
  const channels = rgb(hex).map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(first: string, second: string): number {
  const firstLuminance = luminance(first);
  const secondLuminance = luminance(second);
  return (
    (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05)
  );
}

function interpolate(first: string, second: string, amount: number): string {
  const firstChannels = rgb(first);
  const secondChannels = rgb(second);
  const channels = firstChannels.map((channel, index) =>
    Math.round(channel + (secondChannels[index]! - channel) * amount),
  );
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function requiredColor(variables: Map<string, string>, name: string): string {
  const value = variables.get(name);
  expect(value, `Missing color token --${name}`).toBeDefined();
  return value!;
}

describe("shell focus and status accessibility contracts", () => {
  it("captures focus before hiding transient shell panels and restores it", () => {
    const findPanel = sourceSection(
      renderer,
      "function setFindPanel(",
      "function resetFindPresentation(",
    );
    const conversionDesk = sourceSection(
      renderer,
      "function setConversionDesk(",
      "async function loadTemplates(",
    );

    expect(findPanel).toContain("const focusedBeforeChange");
    expect(findPanel.indexOf("const focusedBeforeChange")).toBeLessThan(
      findPanel.indexOf("ui.findPanel.hidden = !open"),
    );
    expect(findPanel).toContain("ui.findPanel.contains(focusedBeforeChange)");
    expect(findPanel).toContain("restoreShellFocus(findReturnFocus, ui.findButton)");

    expect(conversionDesk).toContain("const focusedBeforeChange");
    expect(conversionDesk.indexOf("const focusedBeforeChange")).toBeLessThan(
      conversionDesk.indexOf("ui.conversionDesk.hidden = !open"),
    );
    expect(conversionDesk).toContain("ui.conversionDesk.contains(focusedBeforeChange)");
    expect(conversionDesk).toContain(
      "restoreShellFocus(conversionReturnFocus, ui.conversionToggle)",
    );
  });

  it("moves analysis focus before disabling its trigger and lands on the preview", () => {
    const busy = sourceSection(
      renderer,
      "function setConversionBusy(",
      "function beginConversionAnalysis(",
    );
    const begin = sourceSection(
      renderer,
      "function beginConversionAnalysis(",
      "async function acceptConversionAnalysis(",
    );
    const accept = sourceSection(
      renderer,
      "async function acceptConversionAnalysis(",
      "function findingText(",
    );

    expect(busy).toContain("ui.cancelAnalysis.focus()");
    expect(busy.indexOf("ui.cancelAnalysis.focus()")).toBeLessThan(
      busy.indexOf("ui.exportMarkdown.disabled = busy"),
    );
    expect(begin).toContain(
      "setConversionBusy(true, message, { focusProgress: true })",
    );
    expect(
      begin.indexOf("setConversionBusy(true, message, { focusProgress: true })"),
    ).toBeLessThan(
      begin.indexOf("ui.conversionResult.hidden = true"),
    );
    expect(accept).toContain('setStatus("Analysis complete.", "success")');
    expect(accept).toContain("restoreShellFocus(ui.previewTab");
  });

  it("guards asynchronous mode changes without disabling the focused segment", () => {
    const modeControl = attributes(elementById(documentTree, "mode-control"));
    expect(modeControl.get("aria-busy")).toBe("false");
    const busyPresentation = sourceSection(
      renderer,
      "function setModeControlsBusy(",
      "async function changeMode(",
    );
    const modeChange = sourceSection(
      renderer,
      "async function changeMode(",
      "function applyEditorBounds(",
    );

    expect(busyPresentation).toContain(
      'ui.modeControl.setAttribute("aria-busy", String(busy))',
    );
    expect(busyPresentation).toContain(
      'button.setAttribute("aria-disabled", "true")',
    );
    expect(modeChange).toContain("modeChangePending");
    expect(modeChange).toContain("setModeControlsBusy(true)");
    expect(modeChange).toContain("setModeControlsBusy(false)");
    expect(modeChange).not.toContain("ui.editMode.disabled = true");
    expect(modeChange).not.toContain("ui.previewMode.disabled = true");
  });

  it("renders every workspace warning before the non-announcing update exits", () => {
    const banner = elementById(documentTree, "workspace-warning-banner");
    const warningList = elementById(documentTree, "workspace-warning-list");
    expect(banner).toBeDefined();
    expect(warningList?.nodeName).toBe("ul");

    const warningRenderer = sourceSection(
      renderer,
      "function renderWorkspaceWarnings(",
      "function clearDocumentPresentation(",
    );
    const apply = sourceSection(
      renderer,
      "function applyWorkspace(",
      "async function presentWorkspace(",
    );
    expect(warningRenderer).toContain("new Map(");
    expect(warningRenderer).toContain(
      'JSON.stringify([warning.path ?? "", warning.message])',
    );
    expect(warningRenderer).toContain("for (const warning of uniqueWarnings)");
    expect(warningRenderer).toContain("const warningCount = uniqueWarnings.length");
    expect(apply.indexOf("renderWorkspaceWarnings(snapshot.warnings)")).toBeLessThan(
      apply.indexOf("if (!announce)"),
    );
  });
});

describe("formatting toolbar semantics", () => {
  it("exposes Link as a dialog action while preserving pressed state on true toggles", () => {
    const link = attributes(elementById(documentTree, "link-format-button"));
    expect(link.get("data-command")).toBe("link");
    expect(link.get("aria-haspopup")).toBe("dialog");
    expect(link.get("aria-label")).toBe("Add link");
    expect(link.has("aria-pressed")).toBe(false);

    for (const command of [
      "bold",
      "italic",
      "underline",
      "unordered-list",
      "ordered-list",
    ]) {
      const control = html.match(
        new RegExp(`<button[^>]*data-command="${command}"[\\s\\S]*?</button>`),
      )?.[0];
      expect(control, `Missing ${command} control`).toContain('aria-pressed="false"');
    }

    const selectionUpdate = sourceSection(
      renderer,
      "function updateSelectionState(",
      "async function runSimpleCommand(",
    );
    expect(selectionUpdate).toContain(
      'ui.toolbar.querySelectorAll<HTMLButtonElement>(\n    "[data-command]",',
    );
    expect(selectionUpdate).not.toContain(
      'document.querySelectorAll<HTMLButtonElement>("[data-command]")',
    );
    expect(selectionUpdate).toContain('state.linked ? "Edit link" : "Add link"');
    expect(selectionUpdate).toContain('button.removeAttribute("aria-pressed")');
  });
});

describe("find input responsiveness", () => {
  it("debounces query typing while explicit find commands remain immediate", () => {
    const runFind = sourceSection(
      renderer,
      "async function runFind(",
      "function cancelScheduledFind(",
    );
    const scheduling = sourceSection(
      renderer,
      "function cancelScheduledFind(",
      "function setFindPanel(",
    );

    expect(renderer).toContain("const FIND_INPUT_DEBOUNCE_MS = 150");
    expect(scheduling).toContain("window.clearTimeout(findInputTimer)");
    expect(scheduling).toContain("cancelScheduledFind()");
    expect(scheduling).toContain("window.setTimeout(");
    expect(scheduling).toContain("FIND_INPUT_DEBOUNCE_MS");
    expect(runFind).toContain("cancelScheduledFind()");
    expect(runFind.indexOf("cancelScheduledFind()")).toBeLessThan(
      runFind.indexOf("window.htmlWriter.runEditorFindCommand"),
    );
  });
});

describe("shell contrast tokens", () => {
  it("keeps focus, primary text, placeholders, success, and info labels legible", () => {
    const light = colorVariables(cssBlock(styles, ":root"));
    const darkMedia = styles.indexOf("@media (prefers-color-scheme: dark)");
    expect(darkMedia).toBeGreaterThanOrEqual(0);
    const dark = new Map([
      ...light,
      ...colorVariables(cssBlock(styles, ":root", darkMedia)),
    ]);

    for (const [theme, colors] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      const focus = requiredColor(colors, "focus");
      for (const surface of [
        "chrome",
        "sidebar",
        "canvas",
        "surface",
        "surface-muted",
        "surface-hover",
        "surface-pressed",
        "warning-surface",
      ]) {
        expect(
          contrast(focus, requiredColor(colors, surface)),
          `${theme} focus against --${surface}`,
        ).toBeGreaterThanOrEqual(3);
      }

      const primaryText = requiredColor(colors, "primary-text");
      expect(primaryText).toBe("#ffffff");
      for (const [startName, endName] of [
        ["primary-start", "primary-end"],
        ["primary-hover-start", "primary-hover-end"],
      ] as const) {
        const start = requiredColor(colors, startName);
        const end = requiredColor(colors, endName);
        for (let step = 0; step <= 100; step += 1) {
          expect(
            contrast(primaryText, interpolate(start, end, step / 100)),
            `${theme} primary gradient ${startName}/${endName} at ${step}%`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(
        contrast(primaryText, requiredColor(colors, "primary-active")),
        `${theme} active primary button`,
      ).toBeGreaterThanOrEqual(4.5);

      expect(
        contrast(
          requiredColor(colors, "placeholder"),
          requiredColor(colors, "surface"),
        ),
        `${theme} placeholder text`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(
          requiredColor(colors, "success"),
          requiredColor(colors, "chrome"),
        ),
        `${theme} success status`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(
          requiredColor(colors, "info-label"),
          requiredColor(colors, "chrome"),
        ),
        `${theme} info finding label`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    expect(styles).toContain("outline: 3px solid var(--focus)");
    expect(styles).toContain("color: var(--primary-text)");
    expect(styles).toContain("color: var(--placeholder)");
    expect(styles).toContain("color: var(--info-label)");
  });
});
