import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import webpack from "webpack";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildDocumentModel,
  sanitizeIslandSubmission,
} from "../src/main/document-model";

const requireFromTest = createRequire(__filename);
const electronBinary = requireFromTest("electron") as string;
const RESULT_MARKER = "HTML_WRITER_EDITOR_PRELOAD_RESULT=";

interface HarnessStep {
  type:
    | "mode"
    | "suspended"
    | "find"
    | "command"
    | "input"
    | "edit"
    | "ime"
    | "native-mouse"
    | "preload-evaluate"
    | "evaluate";
  value: unknown;
}

interface HarnessFixture {
  html: string;
  steps: HarnessStep[];
}

interface HarnessResult {
  states: Array<Record<string, unknown>>;
  selections: Array<Record<string, unknown>>;
  patches: Array<Record<string, unknown>>;
  focusBoundaries: unknown[];
  shortcuts: unknown[];
  evaluations: unknown[];
}

let harnessDirectory = "";
let preloadPath = "";
let harnessPath = "";

async function bundlePreload(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    webpack(
      {
        mode: "development",
        target: "electron-preload",
        devtool: false,
        entry: path.join(process.cwd(), "src/editor-preload.ts"),
        output: {
          path: harnessDirectory,
          filename: "editor-preload.js",
        },
        module: {
          rules: [
            {
              test: /\.tsx?$/,
              exclude: /node_modules/,
              use: {
                loader: "ts-loader",
                options: { transpileOnly: true },
              },
            },
          ],
        },
        resolve: { extensions: [".js", ".ts", ".json"] },
      },
      (error, stats) => {
        if (error) {
          reject(error);
          return;
        }
        if (!stats || stats.hasErrors()) {
          reject(
            new Error(
              stats?.toString({ all: false, errors: true }) ??
                "Webpack returned no preload build result.",
            ),
          );
          return;
        }
        resolve();
      },
    );
  });
}

beforeAll(async () => {
  harnessDirectory = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-editor-preload-test-"),
  );
  await bundlePreload();
  preloadPath = path.join(harnessDirectory, "editor-preload.js");
  harnessPath = path.join(harnessDirectory, "harness.cjs");
  await writeFile(
    harnessPath,
    `
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const path = require("node:path");

const RESULT_MARKER = ${JSON.stringify(RESULT_MARKER)};
const fixture = JSON.parse(Buffer.from(process.env.HTML_WRITER_TEST_FIXTURE, "base64").toString("utf8"));
const preload = process.env.HTML_WRITER_TEST_PRELOAD;
const pause = () => new Promise((resolve) => setTimeout(resolve, 30));

protocol.registerSchemesAsPrivileged([{
  scheme: "html-writer",
  privileges: { standard: true, secure: true, supportFetchAPI: true },
}]);
app.commandLine.appendSwitch("disable-gpu");
app.setPath("userData", path.join(path.dirname(preload), "user-data-" + process.pid));

app.whenReady().then(async () => {
  protocol.handle("html-writer", () => new Response(fixture.html, {
    headers: { "content-type": "text/html; charset=utf-8" },
  }));
  const states = [];
  const selections = [];
  const patches = [];
  const focusBoundaries = [];
  const shortcuts = [];
  const evaluations = [];
  let ready;
  const readyPromise = new Promise((resolve) => { ready = resolve; });
  ipcMain.on("editor:ready", (_event) => ready());
  ipcMain.on("editor:find-state", (_event, value) => states.push(value));
  ipcMain.on("editor:selection-state", (_event, value) => selections.push(value));
  ipcMain.on("editor:patches-changed", (_event, value) => patches.push(value));
  ipcMain.on("editor:focus-boundary", (_event, value) => focusBoundaries.push(value));
  ipcMain.on("editor:shortcut", (_event, value) => shortcuts.push(value));
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await window.loadURL("html-writer://document/session_1234/fixture.html");
  await readyPromise;
  await pause();
  for (const step of fixture.steps) {
    if (step.type === "mode") {
      window.webContents.send("editor:set-mode", step.value);
    } else if (step.type === "suspended") {
      window.webContents.send("editor:set-suspended", step.value);
    } else if (step.type === "find") {
      window.webContents.send("editor:run-find-command", step.value);
    } else if (step.type === "command") {
      window.webContents.send("editor:run-command", step.value);
    } else if (step.type === "input") {
      if (!window.isVisible()) {
        window.setOpacity(0);
        window.show();
      }
      window.focus();
      window.webContents.focus();
      await pause();
      window.webContents.sendInputEvent(step.value);
    } else if (step.type === "edit") {
      await window.webContents.executeJavaScript(
        'document.execCommand("insertText", false, ' + JSON.stringify(step.value) + ')',
        true,
      );
    } else if (step.type === "ime") {
      const value = step.value;
      window.webContents.debugger.attach("1.3");
      try {
        await window.webContents.debugger.sendCommand("Input.imeSetComposition", {
          text: value.preedit,
          selectionStart: value.preedit.length,
          selectionEnd: value.preedit.length,
        });
        await pause();
        await window.webContents.debugger.sendCommand("Input.imeSetComposition", {
          text: value.commit,
          selectionStart: value.commit.length,
          selectionEnd: value.commit.length,
        });
        await pause();
        await window.webContents.debugger.sendCommand("Input.insertText", {
          text: value.commit,
        });
      } finally {
        window.webContents.debugger.detach();
      }
    } else if (step.type === "native-mouse") {
      const value = step.value;
      if (!window.isVisible()) {
        window.setOpacity(0);
        window.show();
      }
      window.focus();
      window.webContents.focus();
      await pause();
      const bounds = await window.webContents.executeJavaScript(
        '(() => { const element = document.querySelector(' + JSON.stringify(value.selector) +
        '); if (!element) throw new Error("Native mouse target not found"); const rect = element.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }; })()',
        true,
      );
      const point = (ratio) => ({
        x: Math.round(bounds.left + (bounds.right - bounds.left) * ratio),
        y: Math.round((bounds.top + bounds.bottom) / 2),
      });
      const start = point(value.startRatio);
      window.webContents.sendInputEvent({
        type: "mouseDown",
        ...start,
        button: "left",
        clickCount: 1,
      });
      if (typeof value.endRatio === "number") {
        const end = point(value.endRatio);
        for (let index = 1; index <= 8; index += 1) {
          window.webContents.sendInputEvent({
            type: "mouseMove",
            x: Math.round(start.x + ((end.x - start.x) * index) / 8),
            y: Math.round(start.y + ((end.y - start.y) * index) / 8),
            button: "left",
          });
        }
        window.webContents.sendInputEvent({
          type: "mouseUp",
          ...end,
          button: "left",
          clickCount: 1,
        });
      } else {
        window.webContents.sendInputEvent({
          type: "mouseUp",
          ...start,
          button: "left",
          clickCount: 1,
        });
      }
    } else if (step.type === "preload-evaluate") {
      const evaluation = await window.webContents.executeJavaScriptInIsolatedWorld(
        999,
        [{ code: String(step.value) }],
      );
      evaluations.push(evaluation);
    } else if (step.type === "evaluate") {
      evaluations.push(await window.webContents.executeJavaScript(step.value, true));
    }
    await pause();
  }
  process.stdout.write(RESULT_MARKER + JSON.stringify({ states, selections, patches, focusBoundaries, shortcuts, evaluations }) + "\\n");
  window.destroy();
  app.quit();
}).catch((error) => {
  process.stderr.write(String(error && error.stack || error) + "\\n");
  app.exit(1);
});
`,
    "utf8",
  );
}, 20_000);

afterAll(async () => {
  if (harnessDirectory) {
    await rm(harnessDirectory, { recursive: true, force: true });
  }
});

async function runHarness(fixture: HarnessFixture): Promise<HarnessResult> {
  const encodedFixture = Buffer.from(JSON.stringify(fixture), "utf8").toString(
    "base64",
  );
  return await new Promise<HarnessResult>((resolve, reject) => {
    const environment = { ...process.env };
    delete environment.ELECTRON_RUN_AS_NODE;
    environment.HTML_WRITER_TEST_FIXTURE = encodedFixture;
    environment.HTML_WRITER_TEST_PRELOAD = preloadPath;
    const needsVirtualDisplay =
      process.platform === "linux" && !environment.DISPLAY;
    const executable = needsVirtualDisplay ? "xvfb-run" : electronBinary;
    const arguments_ = needsVirtualDisplay
      ? ["-a", electronBinary, harnessPath]
      : [harnessPath];
    const child = spawn(executable, arguments_, {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Electron preload harness timed out.\n${stderr}`));
    }, 15_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(
          new Error(
            `Electron preload harness exited with ${String(code)} (${String(signal)}).\n${stderr}\n${stdout}`,
          ),
        );
        return;
      }
      const resultLine = stdout
        .split(/\r?\n/)
        .find((line) => line.startsWith(RESULT_MARKER));
      if (!resultLine) {
        reject(new Error(`Electron preload harness returned no result.\n${stderr}\n${stdout}`));
        return;
      }
      resolve(JSON.parse(resultLine.slice(RESULT_MARKER.length)) as HarnessResult);
    });
  });
}

function findState(
  result: HarnessResult,
  predicate: (state: Record<string, unknown>) => boolean,
): Record<string, unknown> {
  const state = result.states.find(predicate);
  expect(state).toBeDefined();
  return state!;
}

describe("document-view preload", () => {
  it("stops visible-text traversal as soon as the find cap is reached", async () => {
    const cappedText = "x".repeat(10_000);
    const tail = Array.from(
      { length: 1_000 },
      (_, index) => `<p data-find-tail="${index}">Tail ${index}</p>`,
    ).join("");
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <main><p>${cappedText}</p>${tail}</main>
      </body></html>`,
      steps: [
        {
          type: "preload-evaluate",
          value: `(() => {
            const original = globalThis.getComputedStyle.bind(globalThis);
            globalThis.__findStyleReads = { total: 0, tail: 0 };
            globalThis.getComputedStyle = (element, pseudo) => {
              globalThis.__findStyleReads.total += 1;
              if (element instanceof HTMLElement && element.hasAttribute('data-find-tail')) {
                globalThis.__findStyleReads.tail += 1;
              }
              return original(element, pseudo);
            };
            return true;
          })()`,
        },
        {
          type: "find",
          value: { name: "find", query: "x", matchCase: true },
        },
        {
          type: "preload-evaluate",
          value: `({ ...globalThis.__findStyleReads })`,
        },
      ],
    });

    expect(
      findState(result, (candidate) => candidate.query === "x"),
    ).toMatchObject({
      matchCount: 10_000,
      activeMatch: 1,
      truncated: true,
      scopeAvailable: true,
    });
    expect(result.evaluations[1]).toMatchObject({ tail: 0 });
  });

  it("matches visible text across inline nodes without entering hidden content", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head><style>.hidden { display: none }</style></head><body>
        <p><span>cross</span><em>-node</em><span class="hidden"> cross-node</span></p>
      </body></html>`,
      steps: [
        {
          type: "find",
          value: { name: "find", query: "cross-node", matchCase: true },
        },
      ],
    });

    expect(
      findState(result, (candidate) => candidate.query === "cross-node"),
    ).toMatchObject({ matchCount: 1, activeMatch: 1, truncated: false });
  });

  it("finds visible text in a zero-island read-only document", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <main><p>Read-only needle.</p><button>Needle action</button></main>
      </body></html>`,
      steps: [
        { type: "mode", value: "preview" },
        {
          type: "find",
          value: { name: "find", query: "needle", matchCase: false },
        },
      ],
    });

    const state = findState(result, (candidate) => candidate.query === "needle");
    expect(state).toMatchObject({
      matchCount: 2,
      activeMatch: 1,
      scopeAvailable: true,
      replaceAllowed: false,
    });
  });

  it("finds mapped and unmapped text but replaces only mapped matches", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <main>
          <section><p>Needle and Batch in locked prose.</p></section>
          <p data-hw-island="mapped_one">Needle and Batch in editable prose.</p>
        </main>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "find",
          value: { name: "find", query: "needle", matchCase: false },
        },
        {
          type: "find",
          value: {
            name: "replace-current",
            query: "needle",
            replacement: "Changed",
            matchCase: false,
          },
        },
        {
          type: "find",
          value: { name: "find-next", query: "needle", matchCase: false },
        },
        {
          type: "find",
          value: {
            name: "replace-current",
            query: "needle",
            replacement: "Changed",
            matchCase: false,
          },
        },
        {
          type: "find",
          value: {
            name: "replace-all",
            query: "Batch",
            replacement: "Group",
            matchCase: true,
          },
        },
        {
          type: "evaluate",
          value: `(() => ({
            mapped: document.querySelector('[data-hw-island="mapped_one"]').textContent,
            locked: document.querySelector('section p').textContent,
          }))()`,
        },
      ],
    });

    const initial = findState(
      result,
      (candidate) => candidate.query === "needle" && candidate.matchCount === 2,
    );
    expect(initial).toMatchObject({ replaceAllowed: true });
    const replacementStates = result.states.filter(
      (candidate) => candidate.replacements !== undefined,
    );
    expect(replacementStates.map((state) => state.replacements)).toEqual([
      0,
      1,
      1,
    ]);
    expect(result.evaluations[0]).toEqual({
      mapped: "Changed and Group in editable prose.",
      locked: "Needle and Batch in locked prose.",
    });
    const emittedPatch = result.patches
      .flatMap((envelope) => envelope.patches as Array<{ html: string }>)
      .at(-1);
    expect(emittedPatch?.html).toContain("Changed and Group in editable prose.");
  });

  it("finds nested locked text without allowing replacement inside it", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body><main>
        <p data-hw-island="mapped_one">Editable Needle and Batch. <span contenteditable="false">Locked Needle and Batch.</span></p>
      </main></body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "find",
          value: { name: "find", query: "Needle", matchCase: true },
        },
        {
          type: "find",
          value: { name: "find-next", query: "Needle", matchCase: true },
        },
        {
          type: "find",
          value: {
            name: "replace-current",
            query: "Needle",
            replacement: "Changed",
            matchCase: true,
          },
        },
        {
          type: "find",
          value: {
            name: "replace-all",
            query: "Batch",
            replacement: "Group",
            matchCase: true,
          },
        },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').textContent`,
        },
      ],
    });

    expect(
      findState(
        result,
        (state) => state.query === "Needle" && state.matchCount === 2,
      ),
    ).toMatchObject({ scopeAvailable: true, replaceAllowed: true });
    expect(
      result.states
        .filter((state) => state.replacements !== undefined)
        .map((state) => state.replacements),
    ).toEqual([0, 1]);
    expect(result.evaluations[0]).toBe(
      "Editable Needle and Group. Locked Needle and Batch.",
    );
  });

  it("accepts real Space and Enter input inside an editable island", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Alpha</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return document.activeElement === island;
          })()`,
        },
        { type: "input", value: { type: "rawKeyDown", keyCode: "Space" } },
        { type: "input", value: { type: "char", keyCode: " " } },
        { type: "input", value: { type: "keyUp", keyCode: "Space" } },
        { type: "input", value: { type: "rawKeyDown", keyCode: "Enter" } },
        { type: "input", value: { type: "char", keyCode: "\r" } },
        { type: "input", value: { type: "keyUp", keyCode: "Enter" } },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            return { text: island.textContent, html: island.innerHTML };
          })()`,
        },
      ],
    });

    expect(result.evaluations[0]).toBe(true);
    const typed = result.evaluations[1] as { text: string; html: string };
    expect(typed.text.replaceAll("\u00a0", " ")).toBe("Alpha ");
    expect(typed.html).toContain("<br>");
  });

  it("uses native primary mouse gestures to edit linked text without activating the link", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head><style>
        body { margin: 40px; font: 20px/1.5 monospace; }
      </style></head><body>
        <p data-hw-island="mapped_one">Lead <a id="linked-text" href="https://example.com/docs">Linked text</a> tail</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "native-mouse",
          value: { selector: "#linked-text", startRatio: 0.5 },
        },
        {
          type: "evaluate",
          value: `(() => {
            const selection = document.getSelection();
            const link = document.querySelector('#linked-text');
            return {
              collapsed: selection.isCollapsed,
              caretInsideLink: link.contains(selection.anchorNode),
              activeIsland: document.activeElement?.dataset.hwIsland,
              href: link.getAttribute('href'),
            };
          })()`,
        },
        {
          type: "native-mouse",
          value: {
            selector: "#linked-text",
            startRatio: 0.1,
            endRatio: 0.55,
          },
        },
        {
          type: "evaluate",
          value: `(() => {
            const selection = document.getSelection();
            const link = document.querySelector('#linked-text');
            return {
              text: selection.toString(),
              anchorInsideLink: link.contains(selection.anchorNode),
              focusInsideLink: link.contains(selection.focusNode),
            };
          })()`,
        },
        { type: "edit", value: "Updated link" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            const link = document.querySelector('#linked-text');
            return {
              html: island.outerHTML,
              href: link?.getAttribute('href') ?? null,
              label: link?.textContent ?? null,
            };
          })()`,
        },
      ],
    });

    expect(result.evaluations[0]).toEqual({
      collapsed: true,
      caretInsideLink: true,
      activeIsland: "mapped_one",
      href: "https://example.com/docs",
    });
    expect(result.evaluations[1]).toEqual({
      text: "inked",
      anchorInsideLink: true,
      focusInsideLink: true,
    });
    expect(result.evaluations[2]).toMatchObject({
      href: "https://example.com/docs",
      label: "LUpdated link text",
    });
    expect((result.evaluations[2] as { html: string }).html).toContain(
      '<a id="linked-text" href="https://example.com/docs"',
    );
    const patch = result.patches
      .flatMap(
        (envelope) =>
          envelope.patches as Array<{ islandId: string; html: string }>,
      )
      .at(-1);
    expect(patch).toEqual({
      islandId: "mapped_one",
      html: '<p data-hw-island="mapped_one">Lead <a id="linked-text" href="https://example.com/docs">LUpdated link text</a> tail</p>',
    });
  });

  it("allows only primary selection gestures on a link in the active editable island", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Active <a href="https://example.com"><span id="active-link-text">link</span></a> <button id="island-button">Action</button></p>
        <p data-hw-island="mapped_two">Inactive <a id="inactive-link" href="https://example.com/other">link</a></p>
        <a id="external-link" href="https://example.com/external">External</a>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island="mapped_one"]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island.firstChild);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        {
          type: "evaluate",
          value: `(() => {
            const target = document.querySelector('#active-link-text');
            const fire = (element, type, button = 0) => {
              const EventType = type.startsWith('pointer') ? PointerEvent : type === 'dragstart' ? DragEvent : MouseEvent;
              const event = new EventType(type, { bubbles: true, cancelable: true, button });
              element.dispatchEvent(event);
              return event.defaultPrevented;
            };
            const primary = Object.fromEntries(
              ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick']
                .map((type) => [type, fire(target, type)]),
            );
            const activation = Object.fromEntries(
              ['click', 'auxclick', 'dragstart']
                .map((type) => [type, fire(target, type)]),
            );
            const nonPrimary = Object.fromEntries(
              ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick']
                .map((type) => [type, fire(target, type, 1)]),
            );
            return {
              primary,
              activation,
              nonPrimary,
              otherEditableLink: fire(document.querySelector('#inactive-link'), 'mousedown'),
              externalLink: fire(document.querySelector('#external-link'), 'mousedown'),
              islandButton: fire(document.querySelector('#island-button'), 'mousedown'),
            };
          })()`,
        },
        { type: "suspended", value: true },
        {
          type: "evaluate",
          value: `(() => {
            const target = document.querySelector('#active-link-text');
            return Object.fromEntries(
              ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick'].map((type) => {
                const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
                const event = new EventType(type, { bubbles: true, cancelable: true, button: 0 });
                target.dispatchEvent(event);
                return [type, event.defaultPrevented];
              }),
            );
          })()`,
        },
        { type: "suspended", value: false },
        { type: "mode", value: "preview" },
        {
          type: "evaluate",
          value: `(() => {
            const target = document.querySelector('#active-link-text');
            return Object.fromEntries(
              ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick'].map((type) => {
                const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
                const event = new EventType(type, { bubbles: true, cancelable: true, button: 0 });
                target.dispatchEvent(event);
                return [type, event.defaultPrevented];
              }),
            );
          })()`,
        },
      ],
    });

    const allowedSelectionGestures = {
      pointerdown: false,
      pointerup: false,
      mousedown: false,
      mouseup: false,
      dblclick: false,
    };
    const blockedSelectionGestures = {
      pointerdown: true,
      pointerup: true,
      mousedown: true,
      mouseup: true,
      dblclick: true,
    };
    expect(result.evaluations[1]).toEqual({
      primary: allowedSelectionGestures,
      activation: { click: true, auxclick: true, dragstart: true },
      nonPrimary: blockedSelectionGestures,
      otherEditableLink: false,
      externalLink: true,
      islandButton: true,
    });
    expect(result.evaluations[2]).toEqual(blockedSelectionGestures);
    expect(result.evaluations[3]).toEqual(blockedSelectionGestures);
  });

  it("replaces a paragraph island root with a heading accepted by the main sanitizer", async () => {
    const source = '<p class="title" data-user-value="kept">Title text</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const result = await runHarness({
      html: model.instrumentedHtml,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return island.tagName;
          })()`,
        },
        {
          type: "command",
          value: { name: "format-block", value: "h2" },
        },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').outerHTML`,
        },
      ],
    });

    expect(result.evaluations).toEqual([
      "P",
      expect.stringMatching(/^<h2\b/u),
    ]);
    const submitted = result.patches
      .flatMap(
        (envelope) =>
          envelope.patches as Array<{ islandId: string; html: string }>,
      )
      .find((patch) => patch.islandId === island.id && /^<h2\b/u.test(patch.html));
    expect(submitted).toBeDefined();
    expect(
      sanitizeIslandSubmission(model, island.id, submitted!.html).replacement,
    ).toBe(
      '<h2 class="title" data-user-value="kept">Title text</h2>',
    );
  });

  it("undoes and redoes a paragraph-to-heading structural change", async () => {
    const source = '<p class="title" data-user-value="kept">Title text</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const result = await runHarness({
      html: model.instrumentedHtml,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return island.tagName;
          })()`,
        },
        {
          type: "command",
          value: { name: "format-block", value: "h2" },
        },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
      ],
    });

    expect(result.evaluations).toEqual(["P", "H2", "P", "H2"]);
    expect(result.selections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ canUndo: true }),
        expect.objectContaining({ canRedo: true }),
      ]),
    );
    expect(result.selections.at(-1)).toMatchObject({
      canUndo: true,
      canRedo: false,
    });
    const submitted = result.patches
      .flatMap(
        (envelope) =>
          envelope.patches as Array<{ islandId: string; html: string }>,
      )
      .at(-1);
    expect(submitted).toMatchObject({ islandId: island.id });
    expect(submitted?.html).toMatch(/^<h2\b/u);
    expect(
      sanitizeIslandSubmission(model, island.id, submitted!.html).replacement,
    ).toBe('<h2 class="title" data-user-value="kept">Title text</h2>');
  });

  it("keeps native text history chronological when text precedes a structural change", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Title</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        { type: "edit", value: "!" },
        {
          type: "command",
          value: { name: "format-block", value: "h2" },
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
      ],
    });

    expect(result.evaluations.slice(1)).toEqual([
      ["P", "Title!"],
      ["P", "Title"],
      ["P", "Title!"],
      ["H2", "Title!"],
    ]);
  });

  it("serializes only the changed island for an ordinary native history entry", async () => {
    const islands = Array.from(
      { length: 250 },
      (_, index) =>
        `<p data-hw-island="mapped_${index}">Island ${index}</p>`,
    ).join("");
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>${islands}</body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island="mapped_249"]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        {
          type: "preload-evaluate",
          value: `(() => {
            const original = Element.prototype.cloneNode;
            globalThis.__historyClonedIslands = [];
            Element.prototype.cloneNode = function(deep) {
              if (this instanceof HTMLElement && this.dataset.hwIsland) {
                globalThis.__historyClonedIslands.push(this.dataset.hwIsland);
              }
              return Reflect.apply(original, this, [deep]);
            };
            return true;
          })()`,
        },
        { type: "edit", value: "!" },
        {
          type: "preload-evaluate",
          value: `({
            count: globalThis.__historyClonedIslands.length,
            ids: [...new Set(globalThis.__historyClonedIslands)],
          })`,
        },
      ],
    });

    expect(result.evaluations[2]).toEqual({
      count: 2,
      ids: ["mapped_249"],
    });
  });

  it("keeps incremental history ordered across islands and rejects structural drift", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">First</p>
        <p data-hw-island="mapped_two">Second</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island="mapped_one"]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        { type: "command", value: { name: "format-block", value: "h2" } },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island="mapped_two"]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        { type: "edit", value: "!" },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => [...document.querySelectorAll('[data-hw-island]')].map(
            (island) => [island.tagName, island.textContent],
          ))()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => [...document.querySelectorAll('[data-hw-island]')].map(
            (island) => [island.tagName, island.textContent],
          ))()`,
        },
        { type: "command", value: { name: "redo" } },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `(() => [...document.querySelectorAll('[data-hw-island]')].map(
            (island) => [island.tagName, island.textContent],
          ))()`,
        },
        {
          type: "evaluate",
          value: `(() => {
            document.querySelector('[data-hw-island="mapped_one"]').textContent = 'Drift';
            return true;
          })()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => [...document.querySelectorAll('[data-hw-island]')].map(
            (island) => [island.tagName, island.textContent],
          ))()`,
        },
      ],
    });

    expect(result.evaluations[2]).toEqual([
      ["H2", "First"],
      ["P", "Second"],
    ]);
    expect(result.evaluations[3]).toEqual([
      ["P", "First"],
      ["P", "Second"],
    ]);
    expect(result.evaluations[4]).toEqual([
      ["H2", "First"],
      ["P", "Second!"],
    ]);
    expect(result.evaluations[6]).toEqual([
      ["H2", "Drift"],
      ["P", "Second!"],
    ]);
  });

  it("keeps Chromium undo and redo for text-only editing", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Title</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        { type: "edit", value: "!" },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').textContent`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').textContent`,
        },
      ],
    });

    expect(result.evaluations.slice(1)).toEqual(["Title", "Title!"]);
  });

  it("keeps native text history chronological when text follows a structural change", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Title</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        {
          type: "command",
          value: { name: "format-block", value: "h2" },
        },
        {
          type: "evaluate",
          value: `(() => { const selection = document.getSelection(); return { anchor: selection.anchorNode?.textContent, offset: selection.anchorOffset, active: document.activeElement?.tagName }; })()`,
        },
        { type: "edit", value: "!" },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `(() => { const root = document.querySelector('[data-hw-island]'); return [root.tagName, root.textContent]; })()`,
        },
      ],
    });

    expect(result.evaluations[1]).toEqual({
      anchor: "Title",
      offset: 5,
      active: "H2",
    });
    expect(result.evaluations.slice(2)).toEqual([
      ["H2", "Title!"],
      ["H2", "Title"],
      ["P", "Title"],
      ["H2", "Title"],
      ["H2", "Title!"],
    ]);
  });

  it("groups a Chromium IME transaction into one app-owned history step", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Title</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            window.__imeEvents = [];
            document.addEventListener('compositionstart', () => window.__imeEvents.push('compositionstart'), true);
            document.addEventListener('compositionend', () => window.__imeEvents.push('compositionend'), true);
            document.addEventListener('input', (event) => window.__imeEvents.push(
              event.inputType + ':' + String(event.isComposing)
            ), true);
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        {
          type: "command",
          value: { name: "format-block", value: "h2" },
        },
        {
          type: "ime",
          value: { preedit: "仮", commit: "完成" },
        },
        {
          type: "evaluate",
          value: `(() => ({
            tagName: document.querySelector('[data-hw-island]').tagName,
            text: document.querySelector('[data-hw-island]').textContent,
            events: [...window.__imeEvents],
          }))()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').textContent`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').textContent`,
        },
      ],
    });

    const committed = result.evaluations[1] as {
      tagName: string;
      text: string;
      events: string[];
    };
    expect(committed.tagName).toBe("H2");
    expect(committed.text).toBe("Title完成");
    expect(committed.events).toContain("compositionstart");
    expect(committed.events).toContain("compositionend");
    expect(
      committed.events.filter(
        (event) => event === "insertCompositionText:true",
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(result.evaluations.slice(2)).toEqual([
      "Title",
      "P",
      "H2",
      "Title完成",
    ]);
  });

  it("rejects formatting, list, and replace mutations during active IME composition", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Needle</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "find",
          value: { name: "find", query: "Needle", matchCase: true },
        },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            island.dispatchEvent(new CompositionEvent('compositionstart', {
              bubbles: true,
              data: '仮',
            }));
            return true;
          })()`,
        },
        { type: "command", value: { name: "bold" } },
        { type: "command", value: { name: "unordered-list" } },
        {
          type: "find",
          value: {
            name: "replace-current",
            query: "Needle",
            replacement: "Changed",
            matchCase: true,
          },
        },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            const result = {
              tagName: island.tagName,
              html: island.innerHTML,
              text: island.textContent,
            };
            island.dispatchEvent(new CompositionEvent('compositionend', {
              bubbles: true,
              data: '仮',
            }));
            return result;
          })()`,
        },
      ],
    });

    expect(result.evaluations[1]).toEqual({
      tagName: "P",
      html: "Needle",
      text: "Needle",
    });
    expect(
      result.states
        .filter((state) => state.replacements !== undefined)
        .at(-1),
    ).toMatchObject({ replacements: 0 });
  });

  it("finalizes an ended IME transaction before same-tick formatting", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Title</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            let range = document.createRange();
            range.selectNodeContents(island);
            range.collapse(false);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            island.dispatchEvent(new CompositionEvent('compositionstart', {
              bubbles: true,
              data: '完成',
            }));
            document.execCommand('insertText', false, '完成');
            const text = island.firstChild;
            range = document.createRange();
            range.setStart(text, 5);
            range.setEnd(text, 7);
            selection.removeAllRanges();
            selection.addRange(range);
            document.dispatchEvent(new Event('selectionchange'));
            island.dispatchEvent(new CompositionEvent('compositionend', {
              bubbles: true,
              data: '完成',
            }));
            document.dispatchEvent(new KeyboardEvent('keydown', {
              bubbles: true,
              cancelable: true,
              metaKey: true,
              key: 'b',
            }));
            return true;
          })()`,
        },
        {
          type: "evaluate",
          value: `(() => ({
            formatted: Boolean(document.querySelector('[data-hw-island] b, [data-hw-island] strong')),
            text: document.querySelector('[data-hw-island]').textContent,
          }))()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `(() => ({
            formatted: Boolean(document.querySelector('[data-hw-island] b, [data-hw-island] strong')),
            text: document.querySelector('[data-hw-island]').textContent,
          }))()`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').textContent`,
        },
      ],
    });

    expect(result.evaluations.slice(1)).toEqual([
      { formatted: true, text: "Title完成" },
      { formatted: false, text: "Title完成" },
      "Title",
    ]);
  });

  it("preserves source attributes while undoing and redoing a paragraph-to-list change", async () => {
    const source =
      '<p id="intro" class="lede" data-section="hero" style="letter-spacing: 1px">First item</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const inspectRoot = `(() => {
      const root = document.querySelector('[data-hw-island]');
      return {
        tagName: root.tagName,
        id: root.id,
        className: root.className,
        section: root.getAttribute('data-section'),
        letterSpacing: root.style.letterSpacing,
        text: root.textContent,
        childTagName: root.firstElementChild?.tagName ?? null,
      };
    })()`;
    const result = await runHarness({
      html: model.instrumentedHtml,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return island.tagName;
          })()`,
        },
        { type: "command", value: { name: "unordered-list" } },
        { type: "evaluate", value: inspectRoot },
        { type: "command", value: { name: "undo" } },
        { type: "evaluate", value: inspectRoot },
        { type: "command", value: { name: "redo" } },
        { type: "evaluate", value: inspectRoot },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "redo" } },
        { type: "evaluate", value: inspectRoot },
      ],
    });

    const listState = {
      tagName: "UL",
      id: "intro",
      className: "lede",
      section: "hero",
      letterSpacing: "1px",
      text: "First item",
      childTagName: "LI",
    };
    const paragraphState = {
      tagName: "P",
      id: "intro",
      className: "lede",
      section: "hero",
      letterSpacing: "1px",
      text: "First item",
      childTagName: null,
    };
    expect(result.evaluations).toEqual([
      "P",
      listState,
      paragraphState,
      listState,
      "P",
      listState,
    ]);
    const submitted = result.patches
      .flatMap(
        (envelope) =>
          envelope.patches as Array<{ islandId: string; html: string }>,
      )
      .at(-1);
    expect(submitted).toMatchObject({ islandId: island.id });
    expect(submitted?.html).toBe(
      `<ul id="intro" class="lede" data-section="hero" style="letter-spacing: 1px" data-hw-island="${island.id}"><li>First item</li></ul>`,
    );
    expect(
      sanitizeIslandSubmission(model, island.id, submitted!.html).replacement,
    ).toBe(
      '<ul id="intro" class="lede" data-section="hero" style="letter-spacing: 1px"><li>First item</li></ul>',
    );
  });

  it("toggles a generated single-item list back to a paragraph and reverses it", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">One item</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        { type: "command", value: { name: "unordered-list" } },
        { type: "command", value: { name: "unordered-list" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').outerHTML`,
        },
        { type: "command", value: { name: "undo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "redo" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "ordered-list" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
        { type: "command", value: { name: "ordered-list" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').tagName`,
        },
      ],
    });

    expect(result.evaluations[1]).toMatch(/^<p\b/u);
    expect(result.evaluations.slice(2)).toEqual(["UL", "P", "OL", "P"]);
  });

  it("disables the unsafe active-list toggle for an existing mapped list", async () => {
    const model = buildDocumentModel("<ul><li>Existing item</li></ul>");
    expect(model.islands[0]?.tagName).toBe("ul");
    const result = await runHarness({
      html: model.instrumentedHtml,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const range = document.createRange();
            range.selectNodeContents(island);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return island.outerHTML;
          })()`,
        },
        { type: "command", value: { name: "unordered-list" } },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island]').outerHTML`,
        },
      ],
    });

    expect(result.evaluations[1]).toBe(result.evaluations[0]);
    expect(
      result.patches.every(
        (envelope) =>
          (envelope.patches as Array<Record<string, unknown>>).length === 0,
      ),
    ).toBe(true);
    expect(result.selections.at(-1)).toMatchObject({
      active: true,
      canToggleUnorderedList: false,
      canToggleOrderedList: true,
      unorderedList: true,
    });
  });

  it("leaves composing keys to the IME without focus or shortcut forwarding", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Composing text</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const dispatchComposing = (key, init = {}) => {
              const event = new KeyboardEvent('keydown', {
                key,
                bubbles: true,
                cancelable: true,
                isComposing: true,
                ...init,
              });
              island.dispatchEvent(event);
              return event.defaultPrevented;
            };
            const legacyEvent = new KeyboardEvent('keydown', {
              key: 'Tab',
              bubbles: true,
              cancelable: true,
              isComposing: true,
            });
            Object.defineProperty(legacyEvent, 'keyCode', { value: 229 });
            island.dispatchEvent(legacyEvent);
            return {
              tab: dispatchComposing('Tab'),
              space: dispatchComposing(' '),
              enter: dispatchComposing('Enter'),
              save: dispatchComposing('s', { metaKey: true }),
              bold: dispatchComposing('b', { metaKey: true }),
              legacyKeyCode: legacyEvent.keyCode,
              legacy229: legacyEvent.defaultPrevented,
            };
          })()`,
        },
      ],
    });

    expect(result.evaluations[0]).toEqual({
      tab: false,
      space: false,
      enter: false,
      save: false,
      bold: false,
      legacyKeyCode: 229,
      legacy229: false,
    });
    expect(result.focusBoundaries).toEqual([]);
    expect(result.shortcuts).toEqual([]);
    expect(result.patches).toEqual([]);

    const preloadSource = await readFile(
      path.resolve("src/editor-preload.ts"),
      "utf8",
    );
    const compositionGuard = preloadSource.indexOf(
      "event.isComposing || event.keyCode === 229",
    );
    expect(compositionGuard).toBeGreaterThanOrEqual(0);
    expect(compositionGuard).toBeLessThan(
      preloadSource.indexOf('event.key === "Tab"', compositionGuard),
    );
  });

  it("blocks source controls without mutating their selector-visible attributes", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body contenteditable="true">
        <main>
          <p data-hw-island="mapped_one" style="letter-spacing: 1px">Editable <a href="https://example.com" style="color: purple">link label</a></p>
          <form id="form"><label for="name">Readable name</label><input id="name" value="Ada" autofocus>
            <select><option>Readable option</option></select><textarea>Readable note</textarea>
            <button type="submit">Readable action</button></form>
          <details><summary>Readable summary</summary><p>Readable detail</p></details>
          <div id="custom" role="button" tabindex="0">Readable custom action</div>
          <div id="source-editor" contenteditable="true">Readable source editor</div>
          <iframe id="frame" srcdoc="<p>frame</p>"></iframe>
        </main>
      </body></html>`,
      steps: [
        { type: "mode", value: "preview" },
        {
          type: "evaluate",
          value: `(() => {
            const anchor = document.querySelector('a');
            const form = document.querySelector('#form');
            const click = new MouseEvent('click', { bubbles: true, cancelable: true });
            const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
            const submit = new Event('submit', { bubbles: true, cancelable: true });
            anchor.dispatchEvent(click);
            anchor.dispatchEvent(enter);
            form.dispatchEvent(submit);
            return {
              anchor: { tabIndex: anchor.tabIndex, ariaDisabled: anchor.getAttribute('aria-disabled'), href: anchor.getAttribute('href') },
              disabled: [...document.querySelectorAll('button,input,select,textarea')].map((element) => element.disabled),
              custom: { tabIndex: document.querySelector('#custom').tabIndex, ariaDisabled: document.querySelector('#custom').getAttribute('aria-disabled') },
              sourceEditor: {
                tabIndex: document.querySelector('#source-editor').tabIndex,
                ariaDisabled: document.querySelector('#source-editor').getAttribute('aria-disabled'),
                contenteditable: document.querySelector('#source-editor').getAttribute('contenteditable'),
              },
              body: {
                tabIndex: document.body.tabIndex,
                ariaDisabled: document.body.getAttribute('aria-disabled'),
                ariaReadonly: document.body.getAttribute('aria-readonly'),
                contenteditable: document.body.getAttribute('contenteditable'),
              },
              formAriaDisabled: form.getAttribute('aria-disabled'),
              frame: { tabIndex: document.querySelector('#frame').tabIndex, ariaDisabled: document.querySelector('#frame').getAttribute('aria-disabled') },
              labels: document.querySelector('main').textContent.replace(/\\s+/g, ' ').trim(),
              eventsPrevented: [click.defaultPrevented, enter.defaultPrevented, submit.defaultPrevented],
              activeControl: Boolean(document.activeElement && document.activeElement.matches('a,button,input,select,textarea,summary,[role],iframe')),
              islandAttributes: {
                contenteditable: document.querySelector('[data-hw-island]').getAttribute('contenteditable'),
                spellcheck: document.querySelector('[data-hw-island]').getAttribute('spellcheck'),
                editing: document.querySelector('[data-hw-island]').getAttribute('data-hw-editing'),
              },
              tabbable: [...document.querySelectorAll('a,button,input,select,textarea,summary,[tabindex],iframe')]
                .filter((element) => element.tabIndex >= 0 && !element.disabled)
                .map((element) => element.tagName + '#' + element.id),
            };
          })()`,
        },
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => ({
            islandTabIndex: document.querySelector('[data-hw-island]').getAttribute('tabindex'),
            islandEditable: document.querySelector('[data-hw-island]').isContentEditable,
            controlsTabbable: [...document.querySelectorAll('a,button,input,select,textarea,summary,[role="button"],iframe')]
              .some((element) => element.tabIndex >= 0 && !element.disabled),
          }))()`,
        },
        {
          type: "find",
          value: {
            name: "replace-current",
            query: "Editable",
            replacement: "Changed",
            matchCase: true,
          },
        },
        { type: "mode", value: "preview" },
        {
          type: "evaluate",
          value: `(() => ({
            contenteditable: document.querySelector('[data-hw-island]').getAttribute('contenteditable'),
            spellcheck: document.querySelector('[data-hw-island]').getAttribute('spellcheck'),
            editing: document.querySelector('[data-hw-island]').getAttribute('data-hw-editing'),
            tabindex: document.querySelector('[data-hw-island]').getAttribute('tabindex'),
          }))()`,
        },
      ],
    });

    const preview = result.evaluations[0] as Record<string, unknown>;
    expect(preview).toMatchObject({
      anchor: {
        tabIndex: 0,
        ariaDisabled: null,
        href: "https://example.com",
      },
      disabled: [false, false, false, false],
      custom: { tabIndex: 0, ariaDisabled: null },
      sourceEditor: {
        tabIndex: -1,
        ariaDisabled: null,
        contenteditable: "true",
      },
      body: {
        tabIndex: -1,
        ariaDisabled: null,
        ariaReadonly: null,
        contenteditable: "true",
      },
      formAriaDisabled: null,
      frame: { tabIndex: 0, ariaDisabled: null },
      eventsPrevented: [true, true, true],
      activeControl: false,
      islandAttributes: {
        contenteditable: null,
        spellcheck: null,
        editing: null,
      },
      tabbable: [
        "A#",
        "INPUT#name",
        "SELECT#",
        "TEXTAREA#",
        "BUTTON#",
        "SUMMARY#",
        "DIV#custom",
        "IFRAME#frame",
      ],
    });
    expect(preview.labels).toContain("Readable name");
    expect(preview.labels).toContain("Readable action");
    expect(preview.labels).toContain("Readable summary");
    expect(result.evaluations[1]).toEqual({
      islandTabIndex: "0",
      islandEditable: true,
      controlsTabbable: true,
    });
    const patchHtml = result.patches
      .flatMap((envelope) => envelope.patches as Array<{ html: string }>)
      .at(-1)?.html;
    expect(patchHtml).toContain(
      '<p data-hw-island="mapped_one" style="letter-spacing: 1px">Changed <a href="https://example.com" style="color: purple">link label</a></p>',
    );
    expect(patchHtml).not.toMatch(
      /aria-disabled|tabindex|draggable|contenteditable|spellcheck|data-hw-editing|pointer-events/,
    );
    expect(result.evaluations[2]).toEqual({
      contenteditable: null,
      spellcheck: null,
      editing: null,
      tabindex: null,
    });
  });

  it("preserves computed visibility without adding CSS-triggering safety attributes", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head><style>
        button:disabled,
        [aria-disabled="true"],
        [tabindex="-1"] { display: none !important; }
      </style></head><body>
        <button id="locked-action">Readable action</button>
      </body></html>`,
      steps: [
        { type: "mode", value: "preview" },
        {
          type: "find",
          value: { name: "find", query: "Readable action", matchCase: true },
        },
        {
          type: "evaluate",
          value: `(() => {
            const button = document.querySelector('#locked-action');
            return {
              display: getComputedStyle(button).display,
              disabled: button.disabled,
              ariaDisabled: button.getAttribute('aria-disabled'),
              tabindex: button.getAttribute('tabindex'),
            };
          })()`,
        },
      ],
    });

    expect(
      findState(result, (state) => state.query === "Readable action"),
    ).toMatchObject({
      matchCount: 1,
      scopeAvailable: true,
      replaceAllowed: false,
    });
    expect(result.evaluations[0]).toEqual({
      display: "inline-block",
      disabled: false,
      ariaDisabled: null,
      tabindex: null,
    });
  });

  it("preserves relational CSS while blocking control, details, media, and file activation", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head><style>
        #trigger[disabled] + #adjacent { display: none !important; }
        #trigger[aria-disabled="true"] ~ #general { display: none !important; }
        body:has(#trigger[tabindex="-1"]) #has-target { display: none !important; }
      </style></head><body>
        <button id="trigger">Action</button>
        <p id="adjacent" data-hw-island="adjacent_one">Adjacent target</p>
        <input id="check" type="checkbox">
        <input id="file" type="file">
        <details id="details"><summary id="summary">Details</summary><p>Detail text</p></details>
        <audio id="media" controls></audio>
        <p id="general" data-hw-island="general_one">General target</p>
        <p id="has-target" data-hw-island="has_one">Has target</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "preview" },
        {
          type: "find",
          value: { name: "find", query: "target", matchCase: false },
        },
        {
          type: "evaluate",
          value: `(() => {
            const trigger = document.querySelector('#trigger');
            const checkbox = document.querySelector('#check');
            const file = document.querySelector('#file');
            const details = document.querySelector('#details');
            const summary = document.querySelector('#summary');
            const media = document.querySelector('#media');
            const cancelled = (element, type, EventType = Event) =>
              !element.dispatchEvent(new EventType(type, { bubbles: true, cancelable: true }));
            const cancellations = {
              pointer: cancelled(trigger, 'pointerdown', PointerEvent),
              mouse: cancelled(trigger, 'mousedown', MouseEvent),
              click: cancelled(trigger, 'click', MouseEvent),
              file: cancelled(file, 'click', MouseEvent),
              media: cancelled(media, 'click', MouseEvent),
              details: cancelled(summary, 'click', MouseEvent),
              drag: cancelled(trigger, 'dragstart', DragEvent),
            };
            checkbox.click();
            summary.click();
            file.click();
            return {
              displays: ['#adjacent', '#general', '#has-target'].map(
                (selector) => getComputedStyle(document.querySelector(selector)).display,
              ),
              attributes: {
                disabled: trigger.hasAttribute('disabled'),
                ariaDisabled: trigger.getAttribute('aria-disabled'),
                tabindex: trigger.getAttribute('tabindex'),
                style: trigger.getAttribute('style'),
              },
              cancellations,
              checkboxChecked: checkbox.checked,
              detailsOpen: details.open,
              mediaPaused: media.paused,
              activeControl: document.activeElement?.matches('button,input,summary,audio') ?? false,
            };
          })()`,
        },
      ],
    });

    expect(
      findState(result, (state) => state.query === "target"),
    ).toMatchObject({ matchCount: 3, scopeAvailable: true });
    expect(result.evaluations[0]).toEqual({
      displays: ["block", "block", "block"],
      attributes: {
        disabled: false,
        ariaDisabled: null,
        tabindex: null,
        style: null,
      },
      cancellations: {
        pointer: true,
        mouse: true,
        click: true,
        file: true,
        media: true,
        details: true,
        drag: true,
      },
      checkboxChecked: false,
      detailsOpen: false,
      mediaPaused: true,
      activeControl: false,
    });
  });

  it("moves Edit Tab directly between islands instead of entering source controls", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="first_one">First</p>
        <button id="source-button">Source button</button>
        <input id="source-input" value="Source input">
        <p data-hw-island="second_one">Second</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `document.querySelector('[data-hw-island="first_one"]').focus()`,
        },
        { type: "input", value: { type: "rawKeyDown", keyCode: "Tab" } },
        { type: "input", value: { type: "keyUp", keyCode: "Tab" } },
        {
          type: "evaluate",
          value: `document.activeElement?.getAttribute('data-hw-island')`,
        },
        {
          type: "input",
          value: {
            type: "rawKeyDown",
            keyCode: "Tab",
            modifiers: ["shift"],
          },
        },
        {
          type: "input",
          value: { type: "keyUp", keyCode: "Tab", modifiers: ["shift"] },
        },
        {
          type: "evaluate",
          value: `document.activeElement?.getAttribute('data-hw-island')`,
        },
      ],
    });

    expect(result.evaluations.slice(1)).toEqual(["second_one", "first_one"]);
    expect(result.focusBoundaries).toEqual([]);
  });

  it("immediately rejects access-key and direct focus on locked source controls", async () => {
    const accessKeyModifiers =
      process.platform === "darwin" ? ["control", "alt"] : ["alt"];
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Editable text</p>
        <button id="button" accesskey="b">Button</button>
        <input id="input" accesskey="i" value="Input">
        <input id="file" accesskey="f" type="file">
        <details><summary id="summary" accesskey="d">Details</summary></details>
        <audio id="media" accesskey="m" controls></audio>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            window.__lockedFocusEvents = [];
            document.addEventListener('focusin', (event) => {
              if (event.target.id) window.__lockedFocusEvents.push(event.target.id);
            });
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            return document.activeElement === island;
          })()`,
        },
        {
          type: "input",
          value: {
            type: "rawKeyDown",
            keyCode: "B",
            modifiers: accessKeyModifiers,
          },
        },
        {
          type: "input",
          value: {
            type: "keyUp",
            keyCode: "B",
            modifiers: accessKeyModifiers,
          },
        },
        {
          type: "evaluate",
          value: `(() => ({
            activeId: document.activeElement?.id || null,
            activeIsland: document.activeElement?.getAttribute('data-hw-island') || null,
            focusEvents: [...window.__lockedFocusEvents],
          }))()`,
        },
        {
          type: "evaluate",
          value: `(() => {
            const results = [];
            for (const id of ['button', 'input', 'file', 'summary', 'media']) {
              const control = document.getElementById(id);
              control.focus();
              results.push({ id, rejected: document.activeElement !== control });
            }
            const island = document.querySelector('[data-hw-island]');
            island.focus();
            const shortcut = new KeyboardEvent('keydown', {
              key: 's', metaKey: true, bubbles: true, cancelable: true,
            });
            island.dispatchEvent(shortcut);
            return {
              results,
              islandFocused: document.activeElement === island,
              shortcutPrevented: shortcut.defaultPrevented,
              sourceAttributes: ['button', 'input', 'file', 'summary', 'media'].map((id) => {
                const control = document.getElementById(id);
                return {
                  id,
                  disabled: 'disabled' in control ? control.disabled : null,
                  ariaDisabled: control.getAttribute('aria-disabled'),
                  tabindex: control.getAttribute('tabindex'),
                  style: control.getAttribute('style'),
                };
              }),
            };
          })()`,
        },
      ],
    });

    expect(result.evaluations[0]).toBe(true);
    const accessKeyState = result.evaluations[1] as {
      activeId: string | null;
      activeIsland: string | null;
      focusEvents: string[];
    };
    expect(accessKeyState.activeId).not.toBe("button");
    expect(
      accessKeyState.activeIsland === "mapped_one" ||
        accessKeyState.activeId === null,
    ).toBe(true);
    expect(result.evaluations[2]).toEqual({
      results: [
        { id: "button", rejected: true },
        { id: "input", rejected: true },
        { id: "file", rejected: true },
        { id: "summary", rejected: true },
        { id: "media", rejected: true },
      ],
      islandFocused: true,
      shortcutPrevented: true,
      sourceAttributes: [
        { id: "button", disabled: false, ariaDisabled: null, tabindex: null, style: null },
        { id: "input", disabled: false, ariaDisabled: null, tabindex: null, style: null },
        { id: "file", disabled: false, ariaDisabled: null, tabindex: null, style: null },
        { id: "summary", disabled: null, ariaDisabled: null, tabindex: null, style: null },
        { id: "media", disabled: null, ariaDisabled: null, tabindex: null, style: null },
      ],
    });
    expect(result.shortcuts).toContain("save");
  });

  it("overrides hostile interaction CSS in Edit and falls back when no surface is visible", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head><style>
        html body main p[data-hw-island],
        html body main p[data-hw-island] * {
          pointer-events: none !important;
          user-select: none !important;
          -webkit-user-select: none !important;
          -webkit-user-modify: read-only !important;
          caret-color: transparent !important;
          cursor: not-allowed !important;
        }
        [data-hw-island][contenteditable], [data-hw-island][spellcheck] {
          color: rgb(255, 0, 0) !important;
        }
        #hidden-island { display: none !important; }
      </style></head><body><main>
        <p id="visible-island" data-hw-island="visible_one"><span>Editable prose</span></p>
        <p id="hidden-island" data-hw-island="hidden_one">Hidden prose</p>
      </main></body></html>`,
      steps: [
        { type: "mode", value: "preview" },
        {
          type: "evaluate",
          value: `(() => ({
            contenteditable: document.querySelector('#visible-island').getAttribute('contenteditable'),
            spellcheck: document.querySelector('#visible-island').getAttribute('spellcheck'),
            editing: document.querySelector('#visible-island').getAttribute('data-hw-editing'),
            style: document.querySelector('#visible-island').getAttribute('style'),
            color: getComputedStyle(document.querySelector('#visible-island')).color,
          }))()`,
        },
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const visible = document.querySelector('#visible-island');
            const hidden = document.querySelector('#hidden-island');
            const style = getComputedStyle(visible);
            const childStyle = getComputedStyle(visible.querySelector('span'));
            visible.focus();
            return {
              visible: {
                editable: visible.isContentEditable,
                focused: document.activeElement === visible,
                marker: visible.getAttribute('data-hw-editing'),
                pointerEvents: style.pointerEvents,
                userSelect: style.userSelect,
                webkitUserModify: style.getPropertyValue('-webkit-user-modify'),
                caretColor: style.caretColor,
                cursor: style.cursor,
                childPointerEvents: childStyle.pointerEvents,
                childUserSelect: childStyle.userSelect,
                childWebkitUserModify: childStyle.getPropertyValue('-webkit-user-modify'),
              },
              hidden: {
                editable: hidden.isContentEditable,
                marker: hidden.getAttribute('data-hw-editing'),
              },
            };
          })()`,
        },
        { type: "mode", value: "preview" },
        {
          type: "evaluate",
          value: `(() => ({
            contenteditable: document.querySelector('#visible-island').getAttribute('contenteditable'),
            spellcheck: document.querySelector('#visible-island').getAttribute('spellcheck'),
            editing: document.querySelector('#visible-island').getAttribute('data-hw-editing'),
            tabindex: document.querySelector('#visible-island').getAttribute('tabindex'),
            style: document.querySelector('#visible-island').getAttribute('style'),
          }))()`,
        },
      ],
    });

    expect(result.evaluations[0]).toEqual({
      contenteditable: null,
      spellcheck: null,
      editing: null,
      style: null,
      color: "rgb(0, 0, 0)",
    });
    expect(result.evaluations[1]).toEqual({
      visible: {
        editable: true,
        focused: true,
        marker: "true",
        pointerEvents: "auto",
        userSelect: "text",
        webkitUserModify: "read-write",
        caretColor: "rgb(10, 132, 255)",
        cursor: "text",
        childPointerEvents: "auto",
        childUserSelect: "text",
        childWebkitUserModify: "read-write",
      },
      hidden: { editable: false, marker: null },
    });
    expect(result.evaluations[2]).toEqual({
      contenteditable: null,
      spellcheck: null,
      editing: null,
      tabindex: null,
      style: null,
    });
  });

  it("exposes a read-only fallback when every mapped island is non-visible", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head><style>
        #hidden-island { opacity: 0 !important; }
      </style></head><body>
        <p id="hidden-island" data-hw-island="hidden_one">Unavailable prose</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => ({
            fallback: document.documentElement.getAttribute('data-hw-editing-unavailable'),
            editable: document.querySelector('[data-hw-island]').isContentEditable,
            contenteditable: document.querySelector('[data-hw-island]').getAttribute('contenteditable'),
            editing: document.querySelector('[data-hw-island]').getAttribute('data-hw-editing'),
          }))()`,
        },
      ],
    });

    expect(result.evaluations[0]).toEqual({
      fallback: "true",
      editable: false,
      contenteditable: null,
      editing: null,
    });
    expect(result.states.at(-1)).toMatchObject({
      scopeAvailable: false,
      replaceAllowed: false,
      editingUnavailable: true,
    });
  });

  it("distinguishes a suspended editable page from an unavailable editing surface", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one">Editable prose</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        { type: "suspended", value: true },
      ],
    });

    const editable = result.states.find(
      (state) => state.replaceAllowed === true,
    );
    expect(editable).toMatchObject({
      replaceAllowed: true,
      editingUnavailable: false,
    });
    expect(result.states.at(-1)).toMatchObject({
      replaceAllowed: false,
      editingUnavailable: false,
    });
  });

  it("does not serialize editor-only attributes when a command replaces an island root", async () => {
    const result = await runHarness({
      html: `<!doctype html><html><head></head><body>
        <p data-hw-island="mapped_one" style="letter-spacing: 1px">Editable prose</p>
      </body></html>`,
      steps: [
        { type: "mode", value: "edit" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            const range = document.createRange();
            range.selectNodeContents(island);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          })()`,
        },
        {
          type: "command",
          value: { name: "unordered-list" },
        },
        { type: "mode", value: "preview" },
        {
          type: "evaluate",
          value: `(() => {
            const island = document.querySelector('[data-hw-island]');
            return {
              tagName: island.tagName,
              contenteditable: island.getAttribute('contenteditable'),
              spellcheck: island.getAttribute('spellcheck'),
              editing: island.getAttribute('data-hw-editing'),
              tabindex: island.getAttribute('tabindex'),
              style: island.getAttribute('style'),
            };
          })()`,
        },
      ],
    });

    expect(result.evaluations[1]).toEqual({
      tagName: "UL",
      contenteditable: null,
      spellcheck: null,
      editing: null,
      tabindex: null,
      style: "letter-spacing: 1px",
    });
    const patchHtml = result.patches
      .flatMap((envelope) => envelope.patches as Array<{ html: string }>)
      .at(-1)?.html;
    expect(patchHtml).toBe(
      '<ul data-hw-island="mapped_one" style="letter-spacing: 1px"><li>Editable prose</li></ul>',
    );
  });
});
