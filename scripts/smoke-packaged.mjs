#!/usr/bin/env node

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  FuseV1Options,
  getCurrentFuseWire,
} from "@electron/fuses";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
class FatalSmokeError extends Error {}

function parseArguments(argv) {
  let appPath = process.env.HTML_WRITER_APP;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--app" && argv[index + 1]) {
      appPath = argv[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`Unknown smoke-test argument: ${argv[index]}`);
  }
  if (!appPath) {
    throw new Error(
      "Pass --app with an app mounted from the DMG or extracted from the package ZIP.",
    );
  }
  return { appPath: path.resolve(appPath) };
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(description, operation, timeoutMilliseconds = 20_000) {
  const deadline = Date.now() + timeoutMilliseconds;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      if (result) {
        return result;
      }
    } catch (error) {
      if (error instanceof FatalSmokeError) {
        throw error;
      }
      lastError = error;
    }
    await delay(100);
  }
  const detail =
    lastError instanceof Error ? ` Last error: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${description}.${detail}`);
}

async function reserveLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object", "Could not reserve a debugging port.");
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

async function fetchJson(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(1_000),
  });
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}.`);
  }
  return response.json();
}

async function isMacScreenLocked() {
  const { stdout } = await execFileAsync("ioreg", ["-n", "Root", "-d1"]);
  return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(stdout);
}

class CdpClient {
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out opening a DevTools WebSocket.")),
        5_000,
      );
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timeout);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timeout);
          reject(new Error("Could not open a DevTools WebSocket."));
        },
        { once: true },
      );
    });
    return new CdpClient(socket);
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.addEventListener("message", (event) => {
      void this.handleMessage(event.data);
    });
    socket.addEventListener("close", () => {
      for (const { reject, timeout } of this.pending.values()) {
        clearTimeout(timeout);
        reject(new Error("The DevTools WebSocket closed."));
      }
      this.pending.clear();
    });
  }

  async handleMessage(data) {
    const text =
      typeof data === "string"
        ? data
        : data instanceof Blob
          ? await data.text()
          : Buffer.from(data).toString("utf8");
    const message = JSON.parse(text);
    if (typeof message.id !== "number") {
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.error) {
      pending.reject(
        new Error(
          `DevTools ${pending.method} failed: ${
            message.error.message ?? JSON.stringify(message.error)
          }`,
        ),
      );
      return;
    }
    pending.resolve(message.result);
  }

  call(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for DevTools ${method}.`));
      }, 5_000);
      this.pending.set(id, { method, resolve, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.socket.close();
  }
}

async function evaluate(client, expression) {
  const response = await client.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    const description =
      response.exceptionDetails.exception?.description ??
      response.exceptionDetails.text ??
      "Unknown evaluation error";
    throw new Error(description);
  }
  return response.result?.value;
}

async function verifyPackageContents(appPath) {
  const packageVersion = JSON.parse(
    await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
  ).version;
  const executablePath = path.join(
    appPath,
    "Contents",
    "MacOS",
    "HTML Writer",
  );
  const archivePath = path.join(
    appPath,
    "Contents",
    "Resources",
    "app.asar",
  );
  const asarCliPath = path.join(
    repositoryRoot,
    "node_modules",
    "@electron",
    "asar",
    "bin",
    "asar.js",
  );
  await Promise.all([
    access(executablePath),
    access(archivePath),
    access(asarCliPath),
    access(
      path.join(
        appPath,
        "Contents",
        "Resources",
        "templates",
        "builtin",
        "foundry",
        "html-writer-template.json",
      ),
    ),
    access(
      path.join(
        appPath,
        "Contents",
        "Resources",
        "templates",
        "builtin",
        "plain",
        "html-writer-template.json",
      ),
    ),
  ]);

  const [
    { stdout: architectures },
    { stdout: archiveListing },
    { stdout: shortVersion },
    { stdout: buildVersion },
    fuseWire,
  ] =
    await Promise.all([
      execFileAsync("lipo", ["-archs", executablePath]),
      execFileAsync(process.execPath, [asarCliPath, "list", archivePath], {
        maxBuffer: 10 * 1024 * 1024,
      }),
      execFileAsync("plutil", [
        "-extract",
        "CFBundleShortVersionString",
        "raw",
        path.join(appPath, "Contents", "Info.plist"),
      ]),
      execFileAsync("plutil", [
        "-extract",
        "CFBundleVersion",
        "raw",
        path.join(appPath, "Contents", "Info.plist"),
      ]),
      getCurrentFuseWire(appPath),
      execFileAsync("codesign", [
        "--verify",
        "--deep",
        "--strict",
        appPath,
      ]),
    ]);
  assert(
    architectures.trim().split(/\s+/).includes("arm64"),
    `The packaged executable is not arm64 (${architectures.trim()}).`,
  );
  assert.equal(
    shortVersion.trim(),
    packageVersion,
    "The packaged app marketing version does not match package.json.",
  );
  assert.equal(
    buildVersion.trim(),
    packageVersion,
    "The packaged app build version does not match package.json.",
  );
  const fuseState = Array.from(
    { length: 9 },
    (_value, index) => String.fromCharCode(fuseWire[index] ?? 0),
  ).join("");
  assert.equal(
    fuseState,
    "010011001",
    "The packaged Electron security fuses do not match the reviewed release configuration.",
  );
  assert.equal(
    fuseWire[FuseV1Options.LoadBrowserProcessSpecificV8Snapshot],
    "0".charCodeAt(0),
    "The browser-specific V8 snapshot fuse must stay disabled because this package uses Electron's standard snapshot.",
  );

  const entries = new Set(archiveListing.split(/\r?\n/));
  for (const requiredEntry of [
    "/.webpack/main/index.js",
    "/.webpack/main/conversionWorker.js",
    "/.webpack/renderer/main_window/index.html",
    "/.webpack/renderer/main_window/preload.js",
    "/.webpack/renderer/document_view/preload.js",
  ]) {
    assert(
      entries.has(requiredEntry),
      `The package is missing ${requiredEntry}.`,
    );
  }
  return executablePath;
}

async function stopApplication(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await Promise.race([exited, delay(3_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

async function run() {
  assert.equal(
    process.platform,
    "darwin",
    "The packaged-app smoke test must run on macOS.",
  );
  const { appPath } = parseArguments(process.argv.slice(2));
  const executablePath = await verifyPackageContents(appPath);
  const temporaryRoot = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-packaged-smoke-"),
  );
  const workspacePath = path.join(temporaryRoot, "workspace");
  const userDataPath = path.join(temporaryRoot, "user-data");
  let child;
  let shellClient;
  let documentClient;
  let processOutput = "";

  try {
    await cp(
      path.join(repositoryRoot, "fixtures", "sample-workspace"),
      workspacePath,
      { recursive: true },
    );
    const fixtureDocumentSource = await readFile(
      path.join(workspacePath, "index.html"),
      "utf8",
    );
    const originalDocumentSource = fixtureDocumentSource.replace(
      "    </main>",
      [
        "      <p>Search token alpha. Current token alpha. Loop token alpha.</p>",
        "      <p>Search token beta. Current token beta. Loop token beta.</p>",
        "      <p hidden>Hidden token attribute.</p>",
        "      <p style=\"display: none\">Hidden token style.</p>",
        "      <div aria-hidden=\"true\"><p>Hidden token ancestor.</p></div>",
        "    </main>",
      ].join("\n"),
    );
    await writeFile(
      path.join(workspacePath, "index.html"),
      originalDocumentSource,
      "utf8",
    );
    await writeFile(
      path.join(workspacePath, "sibling.html"),
      "<!doctype html><title>Sibling must stay hidden</title><p>Sibling</p>\n",
      "utf8",
    );
    await mkdir(userDataPath, { recursive: true });
    const canonicalWorkspacePath = await realpath(workspacePath);
    const canonicalDocumentPath = await realpath(
      path.join(workspacePath, "index.html"),
    );
    await writeFile(
      path.join(userDataPath, "preferences.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          recentWorkspaces: [
            {
              handle: randomUUID(),
              kind: "file",
              name: "index.html",
              displayPath: canonicalDocumentPath,
              lastOpenedAt: new Date().toISOString(),
              path: canonicalDocumentPath,
              lastDocumentRelativePath: "index.html",
            },
            {
              handle: randomUUID(),
              kind: "folder",
              name: "packaged-smoke-workspace",
              displayPath: canonicalWorkspacePath,
              lastOpenedAt: new Date().toISOString(),
              path: canonicalWorkspacePath,
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const debuggingPort = await reserveLoopbackPort();
    child = spawn(
      executablePath,
      [
        `--user-data-dir=${userDataPath}`,
        `--remote-debugging-port=${debuggingPort}`,
        "--remote-debugging-address=127.0.0.1",
        `--remote-allow-origins=http://127.0.0.1:${debuggingPort}`,
        "--enable-logging=stderr",
      ],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          ELECTRON_ENABLE_LOGGING: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const rememberOutput = (chunk) => {
      processOutput = `${processOutput}${chunk.toString("utf8")}`.slice(-16_000);
    };
    child.stdout.on("data", rememberOutput);
    child.stderr.on("data", rememberOutput);

    const targetsUrl = `http://127.0.0.1:${debuggingPort}/json/list`;
    const shellTarget = await waitFor("the packaged application shell", async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new FatalSmokeError(
          `HTML Writer exited before the shell loaded.\n${processOutput.trim()}`,
        );
      }
      const targets = await fetchJson(targetsUrl);
      return targets.find(
        (target) =>
          target.type === "page" &&
          target.title === "HTML Writer" &&
          typeof target.webSocketDebuggerUrl === "string",
      );
    });

    shellClient = await CdpClient.connect(shellTarget.webSocketDebuggerUrl);
    await shellClient.call("Runtime.enable");
    await shellClient.call("Page.bringToFront");
    await waitFor("the shell preload API", async () =>
      evaluate(
        shellClient,
        "document.readyState === 'complete' && typeof window.htmlWriter === 'object'",
      ),
    );
    const normalWindowSize = await evaluate(
      shellClient,
      `({ width: window.innerWidth, height: window.innerHeight })`,
    );
    assert(
      normalWindowSize.width >= 1200 && normalWindowSize.height >= 760,
      `The launch window was unexpectedly small (${JSON.stringify(
        normalWindowSize,
      )}).`,
    );
    await waitFor("the recent workspace control", async () =>
      evaluate(
        shellClient,
        `(() => {
          const buttons = [...document.querySelectorAll("#recent-list .recent-button")];
          return buttons.length === 2 && buttons.every((button) => !button.disabled);
        })()`,
      ),
    );
    const idleShell = await evaluate(
      shellClient,
      `(() => {
        const brand = document.querySelector("#brand-mark");
        const tile = brand?.querySelector("rect");
        const glyph = brand?.querySelector("path");
        const caret = brand?.querySelector("[data-brand-caret]");
        const edit = document.querySelector("#edit-mode-button");
        const preview = document.querySelector("#preview-mode-button");
        const modes = document.querySelector(".segmented-control");
        const state = document.querySelector("#document-state");
        const empty = document.querySelector("#empty-state");
        const emptyOpen = document.querySelector("#empty-open-button");
        const rail = document.querySelector(".document-rail");
        const emptyBounds = empty?.getBoundingClientRect();
        const railBounds = rail?.getBoundingClientRect();
        return {
          documentPresentation: document.body.dataset.document,
          brandSize: brand
            ? {
                width: Math.round(brand.getBoundingClientRect().width),
                height: Math.round(brand.getBoundingClientRect().height),
              }
            : null,
          brandTile: tile ? getComputedStyle(tile).fill : null,
          brandGlyph: glyph ? getComputedStyle(glyph).fill : null,
          brandCaret: caret ? getComputedStyle(caret).fill : null,
          editDisabled: edit instanceof HTMLButtonElement && edit.disabled,
          previewDisabled: preview instanceof HTMLButtonElement && preview.disabled,
          editPressed: edit?.getAttribute("aria-pressed"),
          previewPressed: preview?.getAttribute("aria-pressed"),
          modesHidden: modes ? getComputedStyle(modes).display === "none" : false,
          state: state instanceof HTMLElement ? state.dataset.state : null,
          stateHidden: state ? getComputedStyle(state).display === "none" : false,
          emptyInBounds:
            Boolean(emptyBounds) &&
            emptyBounds.left >= 0 &&
            emptyBounds.top >= 0 &&
            emptyBounds.right <= window.innerWidth &&
            emptyBounds.bottom <= window.innerHeight,
          emptyOpenHeight:
            emptyOpen instanceof HTMLElement
              ? Math.round(emptyOpen.getBoundingClientRect().height)
              : 0,
          railInBounds:
            Boolean(railBounds) &&
            railBounds.left >= 0 &&
            railBounds.right <= window.innerWidth,
        };
      })()`,
    );
    assert.equal(idleShell.documentPresentation, "none");
    assert.deepEqual(idleShell.brandSize, { width: 28, height: 28 });
    assert(
      typeof idleShell.brandTile === "string" &&
        idleShell.brandTile.includes("#brand-tile-header"),
      `Unexpected brand tile fill: ${idleShell.brandTile}`,
    );
    assert.equal(idleShell.brandGlyph, "rgb(241, 101, 41)");
    assert.equal(idleShell.brandCaret, "rgb(255, 255, 255)");
    assert.equal(idleShell.editDisabled, true);
    assert.equal(idleShell.previewDisabled, true);
    assert.equal(idleShell.editPressed, "false");
    assert.equal(idleShell.previewPressed, "false");
    assert.equal(
      idleShell.modesHidden,
      true,
      "Idle mode controls must not imply that disabled Preview is active.",
    );
    assert.equal(idleShell.state, "idle");
    assert.equal(idleShell.stateHidden, true);
    assert.equal(idleShell.emptyInBounds, true);
    assert(idleShell.emptyOpenHeight >= 28, "The empty-state action is too small.");
    assert.equal(idleShell.railInBounds, true);
    await evaluate(
      shellClient,
      `(() => {
        const button = document.querySelector(
          "#recent-list .recent-button[data-kind='file']",
        );
        if (!(button instanceof HTMLButtonElement)) {
          throw new Error("The recent HTML file button is unavailable.");
        }
        button.click();
        return true;
      })()`,
    );
    const shellResult = await waitFor("the single HTML file to open in Edit mode", async () => {
      const value = await evaluate(
        shellClient,
        `(() => {
          const editButton = document.querySelector("#edit-mode-button");
          const previewButton = document.querySelector("#preview-mode-button");
          const templateIds = [
            ...document.querySelectorAll("#template-select option"),
          ].map((option) => option.value).sort();
          const editPressed = editButton?.getAttribute("aria-pressed");
          const previewPressed = previewButton?.getAttribute("aria-pressed");
          return {
            ready:
              document.querySelector("#header-document")?.textContent === "index.html" &&
              editButton instanceof HTMLButtonElement &&
              previewButton instanceof HTMLButtonElement &&
              !editButton.disabled &&
              !previewButton.disabled &&
              editPressed === "true" &&
              previewPressed === "false" &&
              templateIds.length === 2,
            documentCount:
              document.querySelectorAll("#document-list .document-button").length,
            documentName:
              document.querySelector("#header-document")?.textContent,
            workspaceKind:
              document.querySelector("#workspace-kind-label")?.textContent,
            documentMode:
              editPressed === "true"
                ? "edit"
                : previewPressed === "true"
                  ? "preview"
                  : "unknown",
            safetyMessage:
              document.querySelector("#safety-message")?.textContent,
            templateIds,
          };
        })()`,
      );
      return value.ready ? value : null;
    });
    assert.equal(
      shellResult.documentCount,
      1,
      "Direct-file mode exposed sibling HTML documents.",
    );
    assert.equal(shellResult.documentName, "index.html");
    assert.equal(shellResult.workspaceKind, "File");
    assert.equal(
      shellResult.documentMode,
      "edit",
      "An editable document must open in Edit mode.",
    );
    assert.match(
      shellResult.safetyMessage ?? "",
      /1 page script preserved but disabled/i,
    );
    assert.deepEqual(shellResult.templateIds, [
      "builtin.foundry",
      "builtin.plain",
    ]);
    const normalChrome = await evaluate(
      shellClient,
      `(() => {
        const header = document.querySelector(".app-header");
        const rail = document.querySelector(".document-rail");
        const toolbar = document.querySelector("#formatting-toolbar");
        const surface = document.querySelector("#editor-surface");
        const status = document.querySelector(".status-bar");
        const visibleControls = [
          ...document.querySelectorAll("button, select"),
        ].filter((control) => {
          const style = getComputedStyle(control);
          const bounds = control.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" &&
            bounds.width > 0 && bounds.height > 0;
        });
        const overlaps = [];
        const headerControls = visibleControls.filter((control) =>
          control.closest(".app-header"),
        );
        for (let index = 1; index < headerControls.length; index += 1) {
          const previous = headerControls[index - 1].getBoundingClientRect();
          const current = headerControls[index].getBoundingClientRect();
          if (previous.right > current.left + 0.5) {
            overlaps.push([
              headerControls[index - 1].id,
              headerControls[index].id,
            ]);
          }
        }
        return {
          bodyState: document.body.dataset.document,
          headerHeight: Math.round(header?.getBoundingClientRect().height ?? 0),
          railWidth: Math.round(rail?.getBoundingClientRect().width ?? 0),
          toolbarHeight: Math.round(toolbar?.getBoundingClientRect().height ?? 0),
          statusHeight: Math.round(status?.getBoundingClientRect().height ?? 0),
          headerFits: (header?.scrollWidth ?? 1) <= (header?.clientWidth ?? 0),
          toolbarFits: (toolbar?.scrollWidth ?? 1) <= (toolbar?.clientWidth ?? 0),
          surfaceWidth: Math.round(surface?.getBoundingClientRect().width ?? 0),
          clippedControls: visibleControls
            .filter(
              (control) =>
                control.scrollWidth > control.clientWidth + 1 ||
                control.scrollHeight > control.clientHeight + 1,
            )
            .map((control) => control.id || control.getAttribute("aria-label")),
          undersizedControls: visibleControls
            .filter((control) => control.getBoundingClientRect().height < 28)
            .map((control) => control.id || control.getAttribute("aria-label")),
          overlaps,
        };
      })()`,
    );
    assert.equal(normalChrome.bodyState, "open");
    assert.equal(normalChrome.headerHeight, 56);
    assert.equal(normalChrome.railWidth, 252);
    assert.equal(normalChrome.toolbarHeight, 40);
    assert.equal(normalChrome.statusHeight, 28);
    assert.equal(normalChrome.headerFits, true);
    assert.equal(normalChrome.toolbarFits, true);
    assert(normalChrome.surfaceWidth >= 500, "The normal document canvas is too narrow.");
    assert.deepEqual(
      normalChrome.clippedControls,
      [],
      `Visible controls clipped: ${normalChrome.clippedControls.join(", ")}`,
    );
    assert.deepEqual(
      normalChrome.undersizedControls,
      [],
      `Visible controls are below 28px: ${normalChrome.undersizedControls.join(", ")}`,
    );
    assert.deepEqual(normalChrome.overlaps, []);

    const documentTarget = await waitFor("the isolated document view", async () => {
      const targets = await fetchJson(targetsUrl);
      return targets.find(
        (target) =>
          target.type === "page" &&
          typeof target.url === "string" &&
          target.url.startsWith("html-writer://document/") &&
          typeof target.webSocketDebuggerUrl === "string",
      );
    });
    documentClient = await CdpClient.connect(documentTarget.webSocketDebuggerUrl);
    await documentClient.call("Runtime.enable");
    const documentResult = await waitFor(
      "editable source-mapped islands",
      async () => {
        const value = await evaluate(
          documentClient,
          `(() => {
            const islands = [...document.querySelectorAll("[data-hw-island]")];
            return {
              ready: document.readyState === "complete" &&
                document.documentElement.dataset.hwMode === "edit" &&
                islands.length > 0 &&
                islands.every((island) => island.contentEditable === "true"),
              islandCount: islands.length,
              editableCount: islands.filter(
                (island) => island.contentEditable === "true",
              ).length,
              scriptElementCount: document.scripts.length,
              scriptSentinelWasSet: window.thisMustNeverRun === true,
              nodeGlobalsExposed:
                typeof window.process !== "undefined" ||
                typeof window.require !== "undefined",
              formControlsEditable: [...document.querySelectorAll("form input, form button")]
                .some((control) =>
                  control.isContentEditable ||
                  control.closest("[data-hw-island]") !== null,
                ),
            };
          })()`,
        );
        return value.ready ? value : null;
      },
    );

    assert(documentResult.islandCount >= 10, "Too few editable islands were mapped.");
    assert.equal(documentResult.editableCount, documentResult.islandCount);
    assert.equal(documentResult.scriptElementCount, 1);
    assert.equal(
      documentResult.scriptSentinelWasSet,
      false,
      "A page-authored script executed in the document view.",
    );
    assert.equal(
      documentResult.nodeGlobalsExposed,
      false,
      "The untrusted document could access Node globals.",
    );
    assert.equal(
      documentResult.formControlsEditable,
      false,
      "A form control was included in an editable island.",
    );

    const islandsBeforeFind = await evaluate(
      documentClient,
      `[...document.querySelectorAll("[data-hw-island]")].map(
        (island) => island.outerHTML,
      )`,
    );
    await evaluate(
      shellClient,
      `window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          metaKey: true,
          bubbles: true,
        }),
      )`,
    );
    await waitFor("the Find and Replace panel", async () =>
      evaluate(
        shellClient,
        `(() => {
          const panel = document.querySelector("#find-panel");
          const input = document.querySelector("#find-input");
          return panel instanceof HTMLElement &&
            !panel.hidden &&
            input instanceof HTMLInputElement &&
            document.activeElement === input;
        })()`,
      ),
    );
    await evaluate(
      shellClient,
      `(() => {
        const input = document.querySelector("#find-input");
        if (!(input instanceof HTMLInputElement)) {
          throw new Error("The Find field is unavailable.");
        }
        input.value = "Hidden token";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        return true;
      })()`,
    );
    await waitFor("hidden text to stay outside Find", async () =>
      evaluate(
        shellClient,
        `document.querySelector("#find-result")?.textContent?.trim() ===
          "No matches"`,
      ),
    );
    await evaluate(
      shellClient,
      `(() => {
        const input = document.querySelector("#find-input");
        if (!(input instanceof HTMLInputElement)) {
          throw new Error("The Find field is unavailable.");
        }
        input.value = "Search token";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        return true;
      })()`,
    );
    const findShellState = await waitFor("two safe Find matches", async () => {
      const value = await evaluate(
        shellClient,
        `(() => ({
          result: document.querySelector("#find-result")?.textContent?.trim(),
          previousDisabled: document.querySelector("#find-previous-button")?.disabled,
          nextDisabled: document.querySelector("#find-next-button")?.disabled,
        }))()`,
      );
      return value.result === "1 of 2" ? value : null;
    });
    assert.equal(findShellState.previousDisabled, false);
    assert.equal(findShellState.nextDisabled, false);
    const findDocumentState = await evaluate(
      documentClient,
      `(() => {
        const all = CSS.highlights.get("html-writer-find");
        const active = CSS.highlights.get("html-writer-find-active");
        return {
          allCount: all ? [...all].length : 0,
          activeCount: active ? [...active].length : 0,
          markCount: document.querySelectorAll("mark").length,
          islands: [...document.querySelectorAll("[data-hw-island]")].map(
            (island) => island.outerHTML,
          ),
        };
      })()`,
    );
    assert.equal(findDocumentState.allCount, 2);
    assert.equal(findDocumentState.activeCount, 1);
    assert.equal(
      findDocumentState.markCount,
      0,
      "Find inserted markup into the source-mapped document.",
    );
    assert.deepEqual(
      findDocumentState.islands,
      islandsBeforeFind,
      "Find highlighting mutated source-mapped HTML.",
    );

    await evaluate(
      shellClient,
      `(() => {
        const button = document.querySelector("#preview-mode-button");
        if (!(button instanceof HTMLButtonElement) || button.disabled) {
          throw new Error("The Preview button is unavailable.");
        }
        button.click();
        return true;
      })()`,
    );
    const previewResult = await waitFor("Preview mode", async () => {
      const value = await evaluate(
        documentClient,
        `(() => {
          const islands = [...document.querySelectorAll("[data-hw-island]")];
          return {
            ready:
              document.documentElement.dataset.hwMode === "preview" &&
              islands.length > 0 &&
              islands.every((island) => island.contentEditable === "false"),
            mode: document.documentElement.dataset.hwMode,
            editableCount: islands.filter(
              (island) => island.contentEditable === "true",
            ).length,
          };
        })()`,
      );
      return value.ready ? value : null;
    });
    assert.equal(previewResult.mode, "preview");
    assert.equal(previewResult.editableCount, 0);
    const shellPreviewState = await waitFor(
      "the shell Preview presentation",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const surface = document.querySelector("#editor-surface");
            const bounds = surface?.getBoundingClientRect();
            const editPressed =
              document.querySelector("#edit-mode-button")?.getAttribute("aria-pressed");
            const previewPressed =
              document.querySelector("#preview-mode-button")?.getAttribute("aria-pressed");
            const toolbarHidden =
              document.querySelector("#formatting-toolbar")?.hidden;
            return {
              ready:
                editPressed === "false" &&
                previewPressed === "true" &&
                toolbarHidden === true,
              editPressed,
              previewPressed,
              toolbarHidden,
              visibility: document.visibilityState,
              editorSurface: bounds
                ? {
                    x: Math.round(bounds.x),
                    y: Math.round(bounds.y),
                    width: Math.round(bounds.width),
                    height: Math.round(bounds.height),
                  }
                : null,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
    );
    assert.equal(shellPreviewState.editPressed, "false");
    assert.equal(shellPreviewState.previewPressed, "true");
    assert.equal(shellPreviewState.toolbarHidden, true);
    const previewFindState = await waitFor(
      "Preview Find to remain available without replacement",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const panel = document.querySelector("#find-panel");
            const replace = document.querySelector("#replace-button");
            const note = document.querySelector("#find-mode-note");
            return {
              ready:
                panel instanceof HTMLElement &&
                !panel.hidden &&
                document.querySelector("#find-result")?.textContent?.trim() ===
                  "1 of 2" &&
                replace instanceof HTMLButtonElement &&
                replace.hidden &&
                note instanceof HTMLElement &&
                !note.hidden,
              note: note?.textContent?.trim(),
            };
          })()`,
        );
        return value.ready ? value : null;
      },
    );
    assert.match(previewFindState.note ?? "", /Preview.*find only/i);
    const previewReplacementAccepted = await evaluate(
      shellClient,
      `window.htmlWriter.runEditorFindCommand({
        name: "replace-current",
        query: "Search token",
        replacement: "Unsafe replacement",
        matchCase: false,
      })`,
    );
    assert.equal(
      previewReplacementAccepted,
      false,
      "Preview mode accepted a replacement command.",
    );
    assert(
      shellPreviewState.editorSurface?.width >= 400 &&
        shellPreviewState.editorSurface?.height >= 300,
      `Preview collapsed the document canvas (${JSON.stringify(
        shellPreviewState.editorSurface,
      )}).`,
    );
    let previewViewport = await evaluate(
      documentClient,
      `({
        width: window.innerWidth,
        height: window.innerHeight,
        visibility: document.visibilityState,
        visibleText: document.body.innerText.trim().length,
      })`,
    );
    assert(
      previewViewport.visibleText > 0,
      "Preview rendered no visible document text.",
    );
    let screenLocked = await isMacScreenLocked();
    if (previewViewport.visibility !== "visible" && !screenLocked) {
      await shellClient.call("Page.bringToFront");
      previewViewport = await waitFor(
        "the foreground Preview document view",
        async () => {
          const value = await evaluate(
            documentClient,
            `({
              width: window.innerWidth,
              height: window.innerHeight,
              visibility: document.visibilityState,
              visibleText: document.body.innerText.trim().length,
            })`,
          );
          return value.visibility === "visible" ? value : null;
        },
        5_000,
      ).catch(() => previewViewport);
      screenLocked = await isMacScreenLocked();
    }
    if (previewViewport.visibility === "visible") {
      previewViewport = await waitFor(
        "the Preview document viewport to match its shell canvas",
        async () => {
          const value = await evaluate(
            documentClient,
            `({
              width: window.innerWidth,
              height: window.innerHeight,
              visibility: document.visibilityState,
              visibleText: document.body.innerText.trim().length,
            })`,
          );
          return value.visibility === "visible" &&
            value.width >= 400 &&
            value.height >= 300 &&
            Math.abs(value.width - shellPreviewState.editorSurface.width) <= 1 &&
            Math.abs(value.height - shellPreviewState.editorSurface.height) <= 1
            ? value
            : null;
        },
      );
    } else {
      assert(
        screenLocked || shellPreviewState.visibility !== "visible",
        "The application shell was visible while its Preview document view was hidden.",
      );
      console.warn(
        `Waiving only the Preview visibility check because macOS ` +
          `reported the packaged document view as ${previewViewport.visibility}` +
          `${screenLocked ? " while the screen was locked" : ""}. ` +
          `Document geometry and Preview DOM state were still verified.`,
      );
    }
    assert(
      previewViewport.width >= 400 &&
        previewViewport.height >= 300 &&
        Math.abs(
          previewViewport.width - shellPreviewState.editorSurface.width,
        ) <= 1 &&
        Math.abs(
          previewViewport.height - shellPreviewState.editorSurface.height,
        ) <= 1,
      `Preview document geometry did not match its shell canvas: ${JSON.stringify({
        document: previewViewport,
        shell: shellPreviewState.editorSurface,
      })}`,
    );

    await evaluate(
      shellClient,
      `(() => {
        const button = document.querySelector("#edit-mode-button");
        if (!(button instanceof HTMLButtonElement) || button.disabled) {
          throw new Error("The Edit button is unavailable.");
        }
        button.click();
        return true;
      })()`,
    );
    const restoredEditResult = await waitFor("restored Edit mode", async () => {
      const value = await evaluate(
        documentClient,
        `(() => {
          const islands = [...document.querySelectorAll("[data-hw-island]")];
          return {
            ready:
              document.documentElement.dataset.hwMode === "edit" &&
              islands.length > 0 &&
              islands.every((island) => island.contentEditable === "true"),
            mode: document.documentElement.dataset.hwMode,
            editableCount: islands.filter(
              (island) => island.contentEditable === "true",
            ).length,
          };
        })()`,
      );
      return value.ready ? value : null;
    });
    assert.equal(restoredEditResult.mode, "edit");
    assert.equal(restoredEditResult.editableCount, documentResult.islandCount);
    await evaluate(
      shellClient,
      `(() => {
        const input = document.querySelector("#find-input");
        if (!(input instanceof HTMLInputElement)) {
          throw new Error("The Find input is unavailable.");
        }
        input.value = "Current token";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`,
    );
    await waitFor("two current-replacement matches", async () =>
      evaluate(
        shellClient,
        `document.querySelector("#find-result")?.textContent?.trim() === "1 of 2"`,
      ),
    );
    await waitFor("Replace to become available in Edit mode", async () =>
      evaluate(
        shellClient,
        `(() => {
          const button = document.querySelector("#replace-button");
          return button instanceof HTMLButtonElement &&
            !button.hidden &&
            !button.disabled;
        })()`,
      ),
    );
    await evaluate(
      shellClient,
      `(() => {
        const input = document.querySelector("#replace-input");
        const button = document.querySelector("#replace-button");
        if (
          !(input instanceof HTMLInputElement) ||
          !(button instanceof HTMLButtonElement)
        ) {
          throw new Error("Replace controls are unavailable.");
        }
        input.value = "Single change";
        button.click();
        return true;
      })()`,
    );
    const currentReplacementResult = await waitFor(
      "one literal current replacement",
      async () => {
        const value = await evaluate(
          documentClient,
          `(() => {
            const text = document.body.innerText;
            return {
              ready:
                (text.match(/Current token/g) ?? []).length === 1 &&
                (text.match(/Single change/g) ?? []).length === 1,
              currentCount: (text.match(/Current token/g) ?? []).length,
              replacementCount: (text.match(/Single change/g) ?? []).length,
              hasActiveHighlight:
                CSS.highlights.has("html-writer-find-active"),
            };
          })()`,
        );
        return value.ready && value.hasActiveHighlight ? value : null;
      },
    );
    assert.equal(currentReplacementResult.currentCount, 1);
    assert.equal(currentReplacementResult.replacementCount, 1);
    await waitFor("the single replacement count and dirty state", async () =>
      evaluate(
        shellClient,
        `(() => {
          const status = document.querySelector("#status-message")?.textContent ?? "";
          const state = document.querySelector("#document-state")?.dataset.state;
          return /Replaced 1 occurrence/.test(status) && state === "dirty";
        })()`,
      ),
    );
    await evaluate(
      shellClient,
      `(() => {
        const find = document.querySelector("#find-input");
        const replace = document.querySelector("#replace-input");
        if (
          !(find instanceof HTMLInputElement) ||
          !(replace instanceof HTMLInputElement)
        ) {
          throw new Error("Find and Replace inputs are unavailable.");
        }
        find.value = "Loop token";
        find.dispatchEvent(new Event("input", { bubbles: true }));
        replace.value = "Loop token changed";
        return true;
      })()`,
    );
    await waitFor("two self-containing replacement matches", async () =>
      evaluate(
        shellClient,
        `document.querySelector("#find-result")?.textContent?.trim() === "1 of 2"`,
      ),
    );
    await evaluate(
      shellClient,
      `document.querySelector("#replace-button").click()`,
    );
    await waitFor("Replace Current to advance past inserted matching text", async () => {
      const shellState = await evaluate(
        shellClient,
        `document.querySelector("#find-result")?.textContent?.trim()`,
      );
      const documentState = await evaluate(
        documentClient,
        `(() => {
          const text = document.body.innerText;
          return {
            changed: (text.match(/Loop token changed/g) ?? []).length,
            doubled: text.includes("Loop token changed changed"),
          };
        })()`,
      );
      return shellState === "2 of 2" &&
        documentState.changed === 1 &&
        !documentState.doubled;
    });
    await evaluate(
      shellClient,
      `document.querySelector("#replace-button").click()`,
    );
    await waitFor("both self-containing replacement matches", async () =>
      evaluate(
        documentClient,
        `(() => {
          const text = document.body.innerText;
          return (text.match(/Loop token changed/g) ?? []).length === 2 &&
            !text.includes("Loop token changed changed");
        })()`,
      ),
    );
    await evaluate(
      shellClient,
      `(() => {
        const input = document.querySelector("#find-input");
        if (!(input instanceof HTMLInputElement)) {
          throw new Error("The Find input is unavailable.");
        }
        input.value = "Search token";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`,
    );
    await waitFor("two Replace All matches", async () =>
      evaluate(
        shellClient,
        `document.querySelector("#find-result")?.textContent?.trim() === "1 of 2"`,
      ),
    );
    await waitFor("Replace All to become available in Edit mode", async () =>
      evaluate(
        shellClient,
        `(() => {
          const button = document.querySelector("#replace-all-button");
          return button instanceof HTMLButtonElement &&
            !button.hidden &&
            !button.disabled;
        })()`,
      ),
    );
    await evaluate(
      shellClient,
      `(() => {
        const input = document.querySelector("#replace-input");
        const button = document.querySelector("#replace-all-button");
        if (
          !(input instanceof HTMLInputElement) ||
          !(button instanceof HTMLButtonElement)
        ) {
          throw new Error("Replace All controls are unavailable.");
        }
        input.value = "Found phrase";
        button.click();
        return true;
      })()`,
    );
    const replacementResult = await waitFor(
      "literal replacement across mapped islands",
      async () => {
        const value = await evaluate(
          documentClient,
          `(() => {
            const text = document.body.innerText;
            return {
              ready:
                !text.includes("Search token") &&
                (text.match(/Found phrase/g) ?? []).length === 2,
              foundCount: (text.match(/Found phrase/g) ?? []).length,
              scriptSentinelWasSet: window.thisMustNeverRun === true,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
    );
    assert.equal(replacementResult.foundCount, 2);
    assert.equal(replacementResult.scriptSentinelWasSet, false);
    const replacementShellState = await waitFor(
      "the replacement count and dirty state",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => ({
            status: document.querySelector("#status-message")?.textContent ?? "",
            state: document.querySelector("#document-state")?.dataset.state,
          }))()`,
        );
        return /Replaced 2 occurrences/.test(value.status) &&
          value.state === "dirty"
          ? value
          : null;
      },
    );
    assert.equal(replacementShellState.state, "dirty");
    await evaluate(
      shellClient,
      `document.querySelector("#close-find-button").click()`,
    );
    await waitFor("Find highlights to clear", async () => {
      const panelClosed = await evaluate(
        shellClient,
        `document.querySelector("#find-panel")?.hidden === true`,
      );
      const highlightsCleared = await evaluate(
        documentClient,
        `!CSS.highlights.has("html-writer-find") &&
          !CSS.highlights.has("html-writer-find-active")`,
      );
      return panelClosed && highlightsCleared;
    });

    await evaluate(
      documentClient,
      `(() => {
        const link = document.querySelector("a[href='https://example.com']");
        const island = link?.closest("[data-hw-island]");
        if (!(link instanceof HTMLAnchorElement) || !(island instanceof HTMLElement)) {
          throw new Error("The fixture link is unavailable.");
        }
        const text = link.firstChild;
        if (!(text instanceof Text)) {
          throw new Error("The fixture link has no selectable text.");
        }
        island.focus();
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, text.data.length);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return true;
      })()`,
    );
    await waitFor("the link formatting control", async () =>
      evaluate(
        shellClient,
        `(() => {
          const button = document.querySelector("[data-command='link']");
          return button instanceof HTMLButtonElement &&
            !button.disabled &&
            button.getAttribute("aria-pressed") === "true";
        })()`,
      ),
    );
    await evaluate(
      shellClient,
      `document.querySelector("[data-command='link']").click()`,
    );
    const linkDialogState = await waitFor("the prefilled link dialog", async () => {
      const value = await evaluate(
        shellClient,
        `(() => {
          const dialog = document.querySelector("#link-dialog");
          const input = document.querySelector("#link-input");
          const remove = document.querySelector("#remove-link-button");
          return {
            ready:
              dialog instanceof HTMLDialogElement &&
              dialog.open &&
              input instanceof HTMLInputElement &&
              input.value === "https://example.com" &&
              remove instanceof HTMLButtonElement &&
              !remove.hidden,
            open: dialog instanceof HTMLDialogElement && dialog.open,
            href: input instanceof HTMLInputElement ? input.value : null,
            removeHidden:
              remove instanceof HTMLButtonElement ? remove.hidden : null,
          };
        })()`,
      );
      return value.ready ? value : null;
    });
    assert.equal(linkDialogState.href, "https://example.com");
    assert.equal(linkDialogState.removeHidden, false);
    await evaluate(
      shellClient,
      `(() => {
        window.resizeTo(1200, 760);
        return true;
      })()`,
    );
    await waitFor("the resized window behind the link dialog", async () => {
      const value = await evaluate(
        shellClient,
        `({
          ready:
            window.innerWidth === 1200 &&
            window.innerHeight === 760 &&
            document.querySelector("#link-dialog")?.open === true,
          width: window.innerWidth,
          height: window.innerHeight,
        })`,
      );
      return value.ready ? value : null;
    });
    const suspendedEditorView = await waitFor(
      "the native document view to stay suspended behind the resized dialog",
      async () =>
        evaluate(
          shellClient,
          `document.body.dataset.editorView === "suspended"`,
        ),
    );
    assert.equal(suspendedEditorView, true);
    await evaluate(
      shellClient,
      `(() => {
        const input = document.querySelector("#link-input");
        const form = document.querySelector("#link-form");
        if (!(input instanceof HTMLInputElement) || !(form instanceof HTMLFormElement)) {
          throw new Error("The link form is unavailable.");
        }
        input.value = "javascript:alert(1)";
        form.requestSubmit();
        return true;
      })()`,
    );
    const rejectedLinkState = await evaluate(
      shellClient,
      `(() => {
        const dialog = document.querySelector("#link-dialog");
        return {
          open: dialog instanceof HTMLDialogElement && dialog.open,
          error: document.querySelector("#link-error")?.textContent ?? "",
          invalid:
            document.querySelector("#link-input")?.getAttribute("aria-invalid"),
        };
      })()`,
    );
    assert.equal(rejectedLinkState.open, true);
    assert.match(rejectedLinkState.error, /http\(s\)|relative path/i);
    assert.equal(rejectedLinkState.invalid, "true");
    await evaluate(
      shellClient,
      `document.querySelector("#link-dialog [data-dialog-cancel]").click()`,
    );
    const cancelledLinkState = await waitFor("the link dialog to close", async () => {
      const value = await evaluate(
        shellClient,
        `(() => {
          const dialog = document.querySelector("#link-dialog");
          return dialog instanceof HTMLDialogElement && !dialog.open
            ? { open: dialog.open, returnValue: dialog.returnValue }
            : null;
        })()`,
      );
      return value;
    });
    assert.equal(cancelledLinkState.returnValue, "cancel");
    await evaluate(
      shellClient,
      `(() => {
        window.resizeTo(${normalWindowSize.width}, ${normalWindowSize.height});
        return true;
      })()`,
    );
    await waitFor("the normal window size after closing the link dialog", async () => {
      const value = await evaluate(
        shellClient,
        `({ width: window.innerWidth, height: window.innerHeight })`,
      );
      return value.width === normalWindowSize.width &&
        value.height === normalWindowSize.height
        ? value
        : null;
    });
    const restoredEditorView = await waitFor(
      "the native document view after closing the link dialog",
      async () =>
        evaluate(shellClient, `document.body.dataset.editorView === "visible"`),
    );
    assert.equal(restoredEditorView, true);
    const linkFocusReturned = await waitFor(
      "focus to return to the link control",
      async () =>
        evaluate(
          shellClient,
          `document.activeElement === document.querySelector("[data-command='link']")`,
        ),
    );
    assert.equal(linkFocusReturned, true);

    await evaluate(
      documentClient,
      `(() => {
        const heading = document.querySelector("h1[data-hw-island]");
        if (!(heading instanceof HTMLElement) || !heading.firstChild) {
          throw new Error("The fixture heading is unavailable.");
        }
        heading.focus();
        const range = document.createRange();
        range.selectNodeContents(heading);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return true;
      })()`,
    );
    await waitFor("the Bold formatting control", async () =>
      evaluate(
        shellClient,
        `(() => {
          const button = document.querySelector("[data-command='bold']");
          return button instanceof HTMLButtonElement && !button.disabled;
        })()`,
      ),
    );
    await evaluate(
      shellClient,
      `document.querySelector("[data-command='bold']").click()`,
    );
    const formattedHeading = await waitFor("the formatted fixture heading", async () => {
      const value = await evaluate(
        documentClient,
        `(() => {
          const heading = document.querySelector("h1[data-hw-island]");
          return heading instanceof HTMLElement &&
            /<(?:b|strong)>Field Notes<\\/(?:b|strong)>/.test(heading.innerHTML)
            ? {
                html: heading.innerHTML,
                active: document.activeElement === heading,
              }
            : null;
        })()`,
      );
      return value;
    });
    assert.equal(
      formattedHeading.active,
      true,
      "Formatting did not return the active editing region to the document view.",
    );
    const dirtyShellState = await waitFor("the unsaved document state", async () => {
      const value = await evaluate(
        shellClient,
        `(() => ({
          state: document.querySelector("#document-state")?.dataset.state,
          saveDisabled: document.querySelector("#save-button")?.disabled,
        }))()`,
      );
      return value.state === "dirty" && value.saveDisabled === false
        ? value
        : null;
    });
    assert.equal(dirtyShellState.state, "dirty");
    await evaluate(
      shellClient,
      `document.querySelector("#preview-mode-button").click()`,
    );
    const dirtyPreviewState = await waitFor(
      "the dirty document to remain saveable in Preview",
      async () => {
        const shellValue = await evaluate(
          shellClient,
          `(() => ({
            preview:
              document.querySelector("#preview-mode-button")?.getAttribute("aria-pressed"),
            state: document.querySelector("#document-state")?.dataset.state,
            saveDisabled: document.querySelector("#save-button")?.disabled,
          }))()`,
        );
        const documentValue = await evaluate(
          documentClient,
          `document.documentElement.dataset.hwMode`,
        );
        return shellValue.preview === "true" &&
          shellValue.state === "dirty" &&
          shellValue.saveDisabled === false &&
          documentValue === "preview"
          ? shellValue
          : null;
      },
    );
    assert.equal(dirtyPreviewState.saveDisabled, false);
    await evaluate(
      shellClient,
      `document.querySelector("#save-button").click()`,
    );
    const savedShellState = await waitFor("the saved document state", async () => {
      const value = await evaluate(
        shellClient,
        `(() => ({
          state: document.querySelector("#document-state")?.dataset.state,
          label: document.querySelector("#document-state")?.textContent,
          revision: document.querySelector("#document-revision")?.textContent,
          saveDisabled: document.querySelector("#save-button")?.disabled,
        }))()`,
      );
      return value.state === "saved" && value.saveDisabled === true
        ? value
        : null;
    });
    assert.equal(savedShellState.label, "Saved");
    assert.match(savedShellState.revision, /^Revision [A-F0-9]{7}$/);
    const savedDocumentSource = await readFile(
      path.join(workspacePath, "index.html"),
      "utf8",
    );
    const expectedSavedSources = ["strong", "b"].map((tag) =>
      originalDocumentSource
        .replace(
          "<h1>Field Notes</h1>",
          `<h1><${tag}>Field Notes</${tag}></h1>`,
        )
        .replace(
          "Search token alpha. Current token alpha. Loop token alpha.",
          "Found phrase alpha. Single change alpha. Loop token changed alpha.",
        )
        .replace(
          "Search token beta. Current token beta. Loop token beta.",
          "Found phrase beta. Current token beta. Loop token changed beta.",
        ),
    );
    assert(
      expectedSavedSources.includes(savedDocumentSource),
      "Saving changed source bytes outside the formatting and replacement ranges.",
    );
    assert.match(
      savedDocumentSource,
      /<h1><(?:b|strong)>Field Notes<\/(?:b|strong)><\/h1>/,
      "The Bold command was not persisted to the HTML source.",
    );
    assert.equal(
      (savedDocumentSource.match(/Found phrase/g) ?? []).length,
      2,
      "Replace All was not persisted across both mapped text islands.",
    );
    assert.equal(
      (savedDocumentSource.match(/Single change/g) ?? []).length,
      1,
      "Replace Current was not persisted exactly once.",
    );
    assert.equal(
      (savedDocumentSource.match(/Current token/g) ?? []).length,
      1,
      "Replace Current changed more than the active occurrence.",
    );
    assert.doesNotMatch(
      savedDocumentSource,
      /Search token/,
      "Replace All left a mapped source occurrence unchanged.",
    );
    const backupDirectory = path.join(
      workspacePath,
      ".html-writer-backups",
      "index.html",
    );
    const backupNames = await readdir(backupDirectory);
    assert.equal(backupNames.length, 1, "The save did not create one pre-save backup.");
    assert.equal(
      await readFile(path.join(backupDirectory, backupNames[0]), "utf8"),
      originalDocumentSource,
      "The pre-save backup does not match the original HTML source.",
    );

    await evaluate(
      shellClient,
      `document.querySelector("#edit-mode-button").click()`,
    );
    await waitFor("Edit mode before the responsive audit", async () =>
      evaluate(
        documentClient,
        `document.documentElement.dataset.hwMode === "edit"`,
      ),
    );
    await evaluate(
      shellClient,
      `(() => {
        window.resizeTo(760, 560);
        return true;
      })()`,
    );
    await waitFor("the minimum supported window size", async () => {
      const value = await evaluate(
        shellClient,
        `({ width: window.innerWidth, height: window.innerHeight })`,
      );
      return value.width === 760 && value.height === 560 ? value : null;
    });
    const narrowChrome = await evaluate(
      shellClient,
      `(() => {
        const header = document.querySelector(".app-header");
        const toolbar = document.querySelector("#formatting-toolbar");
        const convert = document.querySelector("#conversion-toggle-button");
        const save = document.querySelector("#save-button");
        const wordmarkName = document.querySelector(".wordmark-name");
        const modeHelper = document.querySelector("#mode-helper");
        const brand = document.querySelector("#brand-mark");
        const visibleHeaderControls = [
          ...document.querySelectorAll(".app-header button"),
        ].filter((control) => {
          const bounds = control.getBoundingClientRect();
          return getComputedStyle(control).display !== "none" &&
            bounds.width > 0 && bounds.height > 0;
        });
        return {
          headerFits: header.scrollWidth <= header.clientWidth,
          toolbarFits: toolbar.scrollWidth <= toolbar.clientWidth,
          convertVisible:
            convert instanceof HTMLButtonElement &&
            getComputedStyle(convert).display !== "none" &&
            convert.getBoundingClientRect().width > 0,
          saveVisible:
            save instanceof HTMLButtonElement &&
            getComputedStyle(save).display !== "none" &&
            save.getBoundingClientRect().width > 0,
          wordmarkNameHidden:
            wordmarkName instanceof HTMLElement &&
            getComputedStyle(wordmarkName).display === "none",
          modeHelperVisible:
            modeHelper instanceof HTMLElement &&
            getComputedStyle(modeHelper).display !== "none" &&
            modeHelper.getBoundingClientRect().width > 0,
          brandSize: brand
            ? {
                width: Math.round(brand.getBoundingClientRect().width),
                height: Math.round(brand.getBoundingClientRect().height),
              }
            : null,
          undersizedHeaderControls: visibleHeaderControls
            .filter((control) => control.getBoundingClientRect().height < 28)
            .map((control) => control.id),
        };
      })()`,
    );
    assert.equal(narrowChrome.headerFits, true, "The minimum-width header overflowed.");
    assert.equal(
      narrowChrome.toolbarFits,
      true,
      "The minimum-width formatting toolbar overflowed.",
    );
    assert.equal(
      narrowChrome.convertVisible,
      true,
      "Convert disappeared at the minimum supported width.",
    );
    assert.equal(
      narrowChrome.saveVisible,
      true,
      "Save disappeared at the minimum supported width.",
    );
    assert.equal(
      narrowChrome.wordmarkNameHidden,
      true,
      "The compact header did not collapse to the pixel brand mark.",
    );
    assert.equal(
      narrowChrome.modeHelperVisible,
      true,
      "The compact header hid the meaning of Edit/Preview.",
    );
    assert.deepEqual(narrowChrome.brandSize, { width: 28, height: 28 });
    assert.deepEqual(narrowChrome.undersizedHeaderControls, []);
    await evaluate(
      shellClient,
      `(() => {
        const button = document.querySelector("#find-button");
        if (!(button instanceof HTMLButtonElement) || button.disabled) {
          throw new Error("The compact Find control is unavailable.");
        }
        button.click();
        const input = document.querySelector("#find-input");
        if (!(input instanceof HTMLInputElement)) {
          throw new Error("The compact Find field is unavailable.");
        }
        input.value = "Found phrase";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        return true;
      })()`,
    );
    const narrowFind = await waitFor(
      "the Find panel at minimum window size",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const panel = document.querySelector("#find-panel");
            const surface = document.querySelector("#editor-surface");
            const panelBounds = panel?.getBoundingClientRect();
            const surfaceBounds = surface?.getBoundingClientRect();
            const controls = [
              ...document.querySelectorAll("#find-panel button, #find-panel input"),
            ].filter((control) => getComputedStyle(control).display !== "none");
            return {
              ready:
                panel instanceof HTMLElement &&
                !panel.hidden &&
                document.querySelector("#find-result")?.textContent?.trim() ===
                  "1 of 2" &&
                panel.scrollWidth <= panel.clientWidth &&
                panelBounds &&
                surfaceBounds &&
                surfaceBounds.top >= panelBounds.bottom - 0.5 &&
                controls.every(
                  (control) => control.getBoundingClientRect().height >= 28,
                ),
              panelRight: panelBounds?.right,
              viewportWidth: window.innerWidth,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
    );
    assert(
      narrowFind.panelRight <= narrowFind.viewportWidth + 1,
      "The Find panel overflowed the minimum-width window.",
    );
    await evaluate(
      shellClient,
      `document.querySelector("#close-find-button").click()`,
    );
    await evaluate(
      shellClient,
      `document.querySelector("#conversion-toggle-button").click()`,
    );
    const narrowDesk = await waitFor(
      "the narrow conversion desk to use its overlay inspector layout",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const surface = document.querySelector("#editor-surface");
            const desk = document.querySelector("#conversion-desk");
            const surfaceBounds = surface?.getBoundingClientRect();
            const deskBounds = desk?.getBoundingClientRect();
            const stageBounds = document
              .querySelector(".editor-and-desk")
              ?.getBoundingClientRect();
            return {
              ready:
                desk instanceof HTMLElement &&
                !desk.hidden &&
                surfaceBounds &&
                deskBounds &&
                stageBounds &&
                getComputedStyle(desk).position === "absolute" &&
                deskBounds.left >= stageBounds.left &&
                deskBounds.right <= stageBounds.right &&
                deskBounds.top >= stageBounds.top &&
                deskBounds.bottom <= stageBounds.bottom,
              position:
                desk instanceof HTMLElement ? getComputedStyle(desk).position : null,
              surfaceWidth: surfaceBounds?.width,
              deskLeft: deskBounds?.left,
              deskRight: deskBounds?.right,
              viewportWidth: window.innerWidth,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
    );
    assert(
      narrowDesk.deskRight <= narrowDesk.viewportWidth + 1,
      "The conversion desk overflowed the minimum-width window.",
    );
    assert.equal(narrowDesk.position, "absolute");
    assert(
      narrowDesk.surfaceWidth >= 300,
      `The compact document surface collapsed to ${narrowDesk.surfaceWidth}px.`,
    );
    await evaluate(
      shellClient,
      `document.querySelector("#create-template-button").click()`,
    );
    const templateDialogState = await waitFor(
      "the compact template dialog",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const dialog = document.querySelector("#template-dialog");
            const input = document.querySelector("#template-name-input");
            const bounds = dialog?.getBoundingClientRect();
            const actions = [
              ...document.querySelectorAll("#template-dialog .dialog-actions button"),
            ];
            return {
              ready:
                dialog instanceof HTMLDialogElement &&
                dialog.open &&
                input instanceof HTMLInputElement &&
                document.activeElement === input &&
                bounds &&
                bounds.left >= 0 &&
                bounds.top >= 0 &&
                bounds.right <= window.innerWidth &&
                bounds.bottom <= window.innerHeight &&
                actions.every(
                  (button) => button.getBoundingClientRect().height >= 28,
                ),
              open: dialog instanceof HTMLDialogElement && dialog.open,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
    );
    assert.equal(templateDialogState.open, true);
    await evaluate(
      shellClient,
      `document.querySelector("#template-dialog [data-dialog-cancel]").click()`,
    );
    const templateFocusReturned = await waitFor(
      "template focus to return to its trigger",
      async () =>
        evaluate(
          shellClient,
          `document.activeElement === document.querySelector("#create-template-button")`,
        ),
    );
    assert.equal(templateFocusReturned, true);

    console.log(
      `Packaged smoke passed: arm64 app launched, Preview stayed visible, ` +
        `single-file mode isolated index.html, ${documentResult.islandCount} editable islands loaded, ` +
        `Find/Replace stayed source-safe, link safety held, formatting saved with a backup, ` +
        `compact panels, overlays, and dialog focus held, ` +
        `and 1 preserved ` +
        `page script remained inert.`,
    );
  } catch (error) {
    if (processOutput.trim()) {
      console.error("Packaged application output:");
      console.error(processOutput.trim());
    }
    throw error;
  } finally {
    documentClient?.close();
    shellClient?.close();
    if (child) {
      await stopApplication(child);
    }
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

await run();
