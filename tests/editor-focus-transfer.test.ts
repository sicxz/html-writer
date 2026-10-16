import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import webpack from "webpack";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const requireFromTest = createRequire(__filename);
const electronBinary = requireFromTest("electron") as string;
const RESULT_MARKER = "HTML_WRITER_FOCUS_TRANSFER_RESULT=";

let harnessDirectory = "";
let harnessPath = "";

beforeAll(async () => {
  harnessDirectory = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-focus-transfer-test-"),
  );
  await new Promise<void>((resolve, reject) => {
    webpack(
      {
        mode: "development",
        target: "electron-preload",
        devtool: false,
        entry: path.resolve("src/editor-preload.ts"),
        output: { path: harnessDirectory, filename: "editor-preload.js" },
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
        if (error || !stats || stats.hasErrors()) {
          reject(
            error ??
              new Error(
                stats?.toString({ all: false, errors: true }) ??
                  "Editor preload bundle failed.",
              ),
          );
          return;
        }
        resolve();
      },
    );
  });

  harnessPath = path.join(harnessDirectory, "focus-harness.cjs");
  await writeFile(
    harnessPath,
    `
const { app, BrowserWindow, WebContentsView, ipcMain, protocol } = require("electron");
const path = require("node:path");
const preload = path.join(${JSON.stringify(harnessDirectory)}, "editor-preload.js");
const pause = (milliseconds = 50) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const waitFor = async (predicate, description, timeoutMilliseconds = 2000) => {
  const deadline = Date.now() + timeoutMilliseconds;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for " + description);
    await pause(10);
  }
};
protocol.registerSchemesAsPrivileged([{
  scheme: "html-writer",
  privileges: { standard: true, secure: true, supportFetchAPI: true },
}]);
app.commandLine.appendSwitch("disable-gpu");
app.setPath("userData", path.join(${JSON.stringify(harnessDirectory)}, "user-data-" + process.pid));

app.whenReady().then(async () => {
  protocol.handle("html-writer", () => new Response(
    '<!doctype html><html><body><p data-hw-island="first">First</p><p data-hw-island="last">Last</p></body></html>',
    { headers: { "content-type": "text/html; charset=utf-8" } },
  ));
  const shell = new BrowserWindow({ show: false });
  await shell.loadURL('data:text/html,<button id="entry">Entry</button><button id="exit">Exit</button>');
  const documentView = new WebContentsView({
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  documentView.setBounds({ x: 0, y: 0, width: 640, height: 480 });
  shell.contentView.addChildView(documentView);
  const transfers = [];
  let shellFocusEvents = 0;
  let shellFocusBaseline = 0;
  shell.webContents.on("focus", () => { shellFocusEvents += 1; });
  let ready;
  const readyPromise = new Promise((resolve) => { ready = resolve; });
  ipcMain.on("editor:ready", (event) => {
    if (event.sender.id === documentView.webContents.id) ready();
  });
  ipcMain.on("editor:focus-boundary", async (event, direction) => {
    if (event.sender.id !== documentView.webContents.id) return;
    shell.webContents.focus();
    await waitFor(
      () => shellFocusEvents > shellFocusBaseline,
      "the shell WebContents focus event",
    );
    const target = direction === "backward" ? "entry" : "exit";
    await shell.webContents.executeJavaScript(
      'document.getElementById(' + JSON.stringify(target) + ').focus()',
      true,
    );
    transfers.push({
      direction,
      shellFocusEventDelta: shellFocusEvents - shellFocusBaseline,
      documentFocused: documentView.webContents.isFocused(),
      active: await shell.webContents.executeJavaScript('document.activeElement.id', true),
    });
  });
  await documentView.webContents.loadURL("html-writer://document/session_1234/fixture.html");
  await readyPromise;
  shell.setOpacity(0);
  shell.show();
  shell.focus();

  const sendTab = async (shift = false) => {
    const transferCount = transfers.length;
    documentView.webContents.focus();
    await pause();
    shellFocusBaseline = shellFocusEvents;
    const modifiers = shift ? ["shift"] : [];
    documentView.webContents.sendInputEvent({ type: "rawKeyDown", keyCode: "Tab", modifiers });
    documentView.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab", modifiers });
    await waitFor(
      () => transfers.length === transferCount + 1,
      "the focus-boundary transfer",
    );
  };

  documentView.webContents.send("editor:set-mode", "preview");
  await pause();
  await sendTab();

  documentView.webContents.send("editor:set-mode", "edit");
  await pause();
  await documentView.webContents.executeJavaScript(
    'document.querySelector("[data-hw-island=last]").focus()',
    true,
  );
  await sendTab();
  await documentView.webContents.executeJavaScript(
    'document.querySelector("[data-hw-island=first]").focus()',
    true,
  );
  await sendTab(true);

  process.stdout.write(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(transfers) + "\\n");
  shell.destroy();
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

describe("document and shell focus transfer", () => {
  it("keeps the production bridge sender-checked and targets named shell controls", async () => {
    const [main, renderer] = await Promise.all([
      readFile(path.resolve("src/main.ts"), "utf8"),
      readFile(path.resolve("src/renderer.ts"), "utf8"),
    ]);
    const handlerStart = main.indexOf('ipcMain.on("editor:focus-boundary"');
    const handlerEnd = main.indexOf(
      'ipcMain.on("editor:patches-flushed"',
      handlerStart,
    );
    expect(handlerStart).toBeGreaterThanOrEqual(0);
    const handler = main.slice(handlerStart, handlerEnd);
    expect(handler).toContain("isDocumentSender(event)");
    expect(handler).toContain("mainWindow.webContents.focus()");
    expect(handler).toContain('sendToShell("editor:focus-boundary"');
    expect(renderer).toContain("window.htmlWriter.onEditorFocusBoundary(");
    expect(renderer).toContain("ui.previewMode : ui.editMode");
  });

  it("moves Tab across WebContents boundaries in Preview and at Edit edges", async () => {
    const result = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const environment = { ...process.env };
      delete environment.ELECTRON_RUN_AS_NODE;
      const needsVirtualDisplay = process.platform === "linux" && !environment.DISPLAY;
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
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => (stderr += chunk));
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`Focus harness failed (${String(code)}).\n${stderr}\n${stdout}`));
          return;
        }
        const line = stdout
          .split(/\r?\n/u)
          .find((candidate) => candidate.startsWith(RESULT_MARKER));
        if (!line) {
          reject(new Error(`Focus harness returned no result.\n${stderr}\n${stdout}`));
          return;
        }
        resolve(JSON.parse(line.slice(RESULT_MARKER.length)) as Array<Record<string, unknown>>);
      });
    });

    expect(result).toEqual([
      { direction: "forward", shellFocusEventDelta: 1, documentFocused: false, active: "exit" },
      { direction: "forward", shellFocusEventDelta: 1, documentFocused: false, active: "exit" },
      { direction: "backward", shellFocusEventDelta: 1, documentFocused: false, active: "entry" },
    ]);
  }, 20_000);
});
