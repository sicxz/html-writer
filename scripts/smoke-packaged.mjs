#!/usr/bin/env node

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  cp,
  lstat,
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

import { loadReleaseManifest } from "./lib/release-manifest.mjs";
import { loadNativeBuildProofFiles } from "./lib/native-build-proof.mjs";
import { verifyWebpackBundleLicenseCoverage } from "./production-licenses.mjs";
import {
  assertNativeTarget,
  assertPackagedPreviewVisibility,
  createPackagedAppLaunchInvocation,
  createPackagedAppLaunchEnvironment,
  getPackagedSmokeWindowSizes,
  inspectPreparedApplication,
  parseSmokeArguments,
  prepareReleaseArtifact,
  resolveReleaseArtifacts,
  runCleanupSteps,
  runWithCleanupPreservingFailure,
  snapshotReleaseArtifact,
  terminateWindowsProcessTree,
} from "./lib/smoke-package.mjs";
import {
  createSmokeResult,
  writeSmokeResult,
} from "./lib/smoke-result.mjs";
import { removeSmokeTemporaryTree } from "./lib/smoke-package-launch.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
class FatalSmokeError extends Error {}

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
  if (process.platform !== "darwin") {
    return false;
  }
  const { stdout } = await execFileAsync(
    "/usr/sbin/ioreg",
    ["-n", "Root", "-d1"],
    { timeout: 30_000 },
  );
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

async function stopApplication(child, closed) {
  if (process.platform === "win32") {
    await terminateWindowsProcessTree(child, closed);
    return;
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
  }
  if (
    await Promise.race([
      closed.then(() => true),
      delay(3_000).then(() => false),
    ])
  ) {
    return;
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
  const closedAfterKill = await Promise.race([
    closed.then(() => true),
    delay(3_000).then(() => false),
  ]);
  assert(
    closedAfterKill,
    `The packaged application process did not close (PID ${String(child.pid)}).`,
  );
}

async function runBehaviorSmoke({
  executablePath,
  launchEnvironment = process.env,
  screenshotPath,
  packageLabel,
}) {
  const appLaunchEnvironment =
    createPackagedAppLaunchEnvironment(launchEnvironment);
  const temporaryBase =
    appLaunchEnvironment.TEMP ?? appLaunchEnvironment.TMP ?? os.tmpdir();
  await mkdir(temporaryBase, { recursive: true });
  const temporaryRoot = await mkdtemp(
    path.join(temporaryBase, "html-writer-packaged-smoke-"),
  );
  const workspacePath = path.join(temporaryRoot, "workspace");
  const userDataPath = path.join(temporaryRoot, "user-data");
  const outputPath = path.join(temporaryRoot, "outputs");
  const dialogQueuePath = path.join(
    temporaryRoot,
    ".html-writer-smoke-dialog-queue.json",
  );
  const templateSourcePath = path.join(
    temporaryRoot,
    "template-sources",
    "packaged-smoke.css",
  );
  const customTemplateName = "Packaged Smoke Template";
  const customTemplateWrapper = "smoke-template-content";
  const installedTemplateId = "local.installed-smoke";
  const installedTemplateName = "Installed Smoke Template";
  const installedTemplateSourcePath = path.join(
    temporaryRoot,
    "template-packs",
    installedTemplateId,
  );
  const unicodeDocumentName = "café-文書.html";
  const unicodeDocumentPath = path.join(
    workspacePath,
    "résumé-日本語",
    unicodeDocumentName,
  );
  const longDocumentName = "long-path-document.html";
  let windowsLongPathEvidence = {
    status: process.platform === "win32" ? "pending" : "not-applicable",
    reason:
      process.platform === "win32"
        ? undefined
        : `host platform is ${process.platform}`,
    absoluteLength: 0,
  };
  const dialogCapability = randomBytes(32).toString("hex");
  let child;
  let childClosed;
  let shellClient;
  let documentClient;
  let processOutput = "";

  return runWithCleanupPreservingFailure(
    async () => {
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
        "      <p id=\"smoke-hidden-attribute\" hidden>Hidden token attribute.</p>",
        "      <p id=\"smoke-hidden-style\" style=\"display: none\">Hidden token style.</p>",
        "      <div aria-hidden=\"true\"><p>Accessibility-only ancestor text.</p></div>",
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
    await Promise.all([
      mkdir(userDataPath, { recursive: true }),
      mkdir(outputPath, { recursive: true }),
      mkdir(path.dirname(templateSourcePath), { recursive: true }),
      mkdir(path.dirname(installedTemplateSourcePath), { recursive: true }),
      mkdir(path.dirname(unicodeDocumentPath), { recursive: true }),
    ]);
    await cp(
      path.join(repositoryRoot, "src", "templates", "builtin", "plain"),
      installedTemplateSourcePath,
      { recursive: true },
    );
    const installedTemplateStylePath = path.join(
      installedTemplateSourcePath,
      "styles",
      "document.css",
    );
    const installedTemplateStyle = await readFile(
      installedTemplateStylePath,
      "utf8",
    );
    await Promise.all([
      writeFile(
        templateSourcePath,
        [
          "main.smoke-template-content {",
          "  --html-writer-smoke-template: active;",
          "  border-top: 3px solid rgb(12, 34, 56);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      ),
      writeFile(
        path.join(installedTemplateSourcePath, "html-writer-template.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: installedTemplateId,
            name: installedTemplateName,
            version: "1.0.0",
            entry: "document.html",
            preview: "preview.png",
            styles: ["styles/document.css", "styles/print.css"],
          },
          null,
          2,
        )}\n`,
        "utf8",
      ),
      writeFile(
        installedTemplateStylePath,
        `${installedTemplateStyle}\n.plain-document { --html-writer-installed-template: active; }\n`,
        "utf8",
      ),
      writeFile(
        unicodeDocumentPath,
        [
          "<!doctype html>",
          '<html lang="ja">',
          "<head><meta charset=\"utf-8\"><title>Unicode path smoke</title></head>",
          "<body><main><h1>Unicode path ✓</h1><p>Résumé 日本語 🚀</p></main></body>",
          "</html>",
          "",
        ].join("\n"),
        "utf8",
      ),
    ]);

    if (process.platform === "win32") {
      const longSegments = [];
      let longDocumentPath = path.join(workspacePath, longDocumentName);
      while (longDocumentPath.length <= 280) {
        longSegments.push(
          `segment-${String(longSegments.length + 1).padStart(2, "0")}-${"x".repeat(48)}`,
        );
        longDocumentPath = path.join(
          workspacePath,
          ...longSegments,
          longDocumentName,
        );
      }
      try {
        await mkdir(path.dirname(longDocumentPath), { recursive: true });
        await writeFile(
          longDocumentPath,
          "<!doctype html><meta charset=\"utf-8\"><title>Long path smoke</title><main><h1>Windows long path opened</h1></main>\n",
          "utf8",
        );
        assert.match(
          await readFile(longDocumentPath, "utf8"),
          /Windows long path opened/,
        );
        windowsLongPathEvidence = {
          status: "covered",
          reason: undefined,
          absoluteLength: longDocumentPath.length,
        };
      } catch (error) {
        const detail =
          error instanceof Error
            ? `${error.code ?? error.name}: ${error.message}`
            : String(error);
        throw new Error(
          `Windows long-path coverage is required, but the host rejected the ` +
            `${longDocumentPath.length}-character confined temporary path (${detail}).`,
          { cause: error },
        );
      }
    }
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
              name: "sample-workspace",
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
    await writeFile(
      dialogQueuePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          capability: dialogCapability,
          selections: [
            {
              kind: "open",
              title: "Install HTML Writer template",
              paths: ["template-packs/local.installed-smoke"],
            },
            {
              kind: "open",
              title: "Create Template from CSS",
              paths: ["template-sources/packaged-smoke.css"],
            },
            {
              kind: "save",
              title: "Export PDF",
              path: "outputs/index.pdf",
            },
            {
              kind: "save",
              title: "Create Markdown snapshot",
              path: "workspace/exported.md",
            },
            {
              kind: "open",
              title: "Import Markdown",
              paths: ["workspace/exported.md"],
            },
            {
              kind: "save",
              title: "Create HTML document",
              path: "workspace/index.html",
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const debuggingPort = await reserveLoopbackPort();
    const initialLaunch = createPackagedAppLaunchInvocation({
      inheritedEnvironment: launchEnvironment,
      platform: process.platform,
      temporaryRoot,
      smokeRoot: await realpath(temporaryRoot),
      userDataPath,
      debuggingPort,
      dialogCapability,
    });
    child = spawn(
      executablePath,
      initialLaunch.arguments,
      initialLaunch.options,
    );
    childClosed = new Promise((resolve) => child.once("close", resolve));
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
    const {
      dialog: dialogWindowSize,
      minimum: minimumWindowSize,
    } = getPackagedSmokeWindowSizes(normalWindowSize);
    await waitFor("the recent workspace control", async () =>
      evaluate(
        shellClient,
        `(() => {
          const buttons = [...document.querySelectorAll("#recent-list .recent-button")];
          return buttons.length === 2 && buttons.every((button) => !button.disabled);
        })()`,
      ),
    );
    const idleShell = await waitFor("the idle shell layout", async () => {
      const value = await evaluate(
        shellClient,
        `(() => {
        const brand = document.querySelector("#brand-mark");
        const tile = brand?.querySelector("rect");
        const glyph = brand?.querySelector("path");
        const edit = document.querySelector("#edit-mode-button");
        const preview = document.querySelector("#preview-mode-button");
        const modes = document.querySelector(".segmented-control");
        const state = document.querySelector("#document-state");
        const empty = document.querySelector("#empty-state");
        const emptyOpen = document.querySelector("#empty-open-button");
        const rail = document.querySelector(".document-rail");
        const surface = document.querySelector("#editor-surface");
        const emptyBounds = empty?.getBoundingClientRect();
        const railBounds = rail?.getBoundingClientRect();
        const surfaceBounds = surface?.getBoundingClientRect();
        const serializeBounds = (bounds) =>
          bounds
            ? {
                left: bounds.left,
                top: bounds.top,
                right: bounds.right,
                bottom: bounds.bottom,
                width: bounds.width,
                height: bounds.height,
              }
            : null;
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
          layoutEvidence: {
            viewport: {
              width: window.innerWidth,
              height: window.innerHeight,
              devicePixelRatio: window.devicePixelRatio,
              visualWidth: window.visualViewport?.width ?? null,
              visualHeight: window.visualViewport?.height ?? null,
            },
            emptyBounds: serializeBounds(emptyBounds),
            surfaceBounds: serializeBounds(surfaceBounds),
            railBounds: serializeBounds(railBounds),
            emptyStyle:
              empty instanceof HTMLElement
                ? {
                    display: getComputedStyle(empty).display,
                    position: getComputedStyle(empty).position,
                    transform: getComputedStyle(empty).transform,
                  }
                : null,
            fonts: document.fonts.status,
          },
        };
      })()`,
      );
      if (!value.emptyInBounds) {
        throw new Error(
          `Idle content escaped the viewport: ${JSON.stringify(
            value.layoutEvidence,
          )}`,
        );
      }
      return value;
    });
    assert.equal(idleShell.documentPresentation, "none");
    assert.deepEqual(idleShell.brandSize, { width: 28, height: 28 });
    assert.equal(idleShell.brandTile, "rgb(0, 0, 0)");
    assert.equal(idleShell.brandGlyph, "rgb(255, 255, 255)");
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
    await evaluate(
      shellClient,
      `document.querySelector("#install-template-button").click()`,
    );
    const installedTemplateState = await waitFor(
      "the installed custom template to be selected",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const select = document.querySelector("#template-select");
            const option = [...(select?.options ?? [])].find(
              (candidate) => candidate.value === ${JSON.stringify(installedTemplateId)},
            );
            const status = document.querySelector("#status-message")?.textContent ?? "";
            return {
              ready:
                select instanceof HTMLSelectElement &&
                option instanceof HTMLOptionElement &&
                option.textContent?.includes(${JSON.stringify(installedTemplateName)}) &&
                select.value === option.value &&
                status.includes(${JSON.stringify(`Installed template ${installedTemplateName}.`)}),
              id: option?.value,
              templateCount: select?.options.length ?? 0,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
      40_000,
    );
    assert.equal(installedTemplateState.id, installedTemplateId);
    assert.equal(installedTemplateState.templateCount, 3);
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
            const editableIslands = islands.filter(
              (island) => island.getAttribute("data-hw-editing") === "true",
            );
            const lockedIslands = islands.filter(
              (island) => island.getAttribute("data-hw-editing") !== "true",
            );
            const expectedLockedIslands = [
              document.querySelector("#smoke-hidden-attribute"),
              document.querySelector("#smoke-hidden-style"),
            ];
            return {
              ready: document.readyState === "complete" &&
                document.documentElement.dataset.hwMode === "edit" &&
                islands.length > 0 &&
                editableIslands.length > 0 &&
                editableIslands.every((island) => island.isContentEditable) &&
                lockedIslands.length === expectedLockedIslands.length &&
                lockedIslands.every((island) => !island.isContentEditable) &&
                expectedLockedIslands.every(
                  (island) => island && lockedIslands.includes(island),
                ),
              islandCount: islands.length,
              editableCount: editableIslands.length,
              lockedCount: lockedIslands.length,
              nonEditableIslands: lockedIslands
                .map((island) => ({
                  id: island.id,
                  tag: island.tagName,
                  text: island.textContent?.slice(0, 120),
                  contentEditable: island.contentEditable,
                  isContentEditable: island.isContentEditable,
                  outerHTML: island.outerHTML.slice(0, 300),
                })),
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
        if (!value.ready) {
          throw new Error(
            `Document edit state: ${JSON.stringify(value)}`,
          );
        }
        return value;
      },
    );

    assert(documentResult.editableCount >= 10, "Too few editable islands were mapped.");
    assert.equal(documentResult.lockedCount, 2);
    assert.equal(
      documentResult.editableCount + documentResult.lockedCount,
      documentResult.islandCount,
    );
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
    const activeContentSecurity = await evaluate(
      documentClient,
      `(async () => {
        const popup = window.open("https://example.com/popup", "_blank");
        const permission = await navigator.permissions
          .query({ name: "geolocation" })
          .then((status) => status.state)
          .catch(() => "denied");
        return { popupBlocked: popup === null, permission };
      })()`,
    );
    assert.equal(
      activeContentSecurity.popupBlocked,
      true,
      "Untrusted document content opened a popup.",
    );
    assert.equal(
      activeContentSecurity.permission,
      "denied",
      "Untrusted document content received a browser permission.",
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
          ${process.platform === "darwin" ? "metaKey" : "ctrlKey"}: true,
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
              islands.every((island) => !island.isContentEditable) &&
              islands.every(
                (island) => !island.hasAttribute("data-hw-editing"),
              ),
            mode: document.documentElement.dataset.hwMode,
            editableCount: islands.filter(
              (island) => island.isContentEditable,
            ).length,
            editingMarkerCount: islands.filter(
              (island) => island.hasAttribute("data-hw-editing"),
            ).length,
          };
        })()`,
      );
      return value.ready ? value : null;
    });
    assert.equal(previewResult.mode, "preview");
    assert.equal(previewResult.editableCount, 0);
    assert.equal(previewResult.editingMarkerCount, 0);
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
              viewport: {
                width: window.innerWidth,
                height: window.innerHeight,
              },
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
    let shellVisibility = shellPreviewState.visibility;
    if (
      (previewViewport.visibility !== "visible" ||
        shellVisibility !== "visible") &&
      !screenLocked
    ) {
      await shellClient.call("Page.bringToFront");
      await documentClient.call("Page.bringToFront");
      const foreground = await waitFor(
        "the foreground application shell and Preview document view",
        async () => {
          const [documentState, currentShellVisibility] = await Promise.all([
            evaluate(
              documentClient,
              `({
                width: window.innerWidth,
                height: window.innerHeight,
                visibility: document.visibilityState,
                visibleText: document.body.innerText.trim().length,
              })`,
            ),
            evaluate(shellClient, "document.visibilityState"),
          ]);
          return documentState.visibility === "visible" &&
            currentShellVisibility === "visible"
            ? { documentState, shellVisibility: currentShellVisibility }
            : null;
        },
        5_000,
      ).catch(() => undefined);
      if (foreground) {
        previewViewport = foreground.documentState;
        shellVisibility = foreground.shellVisibility;
      } else {
        shellVisibility = await evaluate(
          shellClient,
          "document.visibilityState",
        );
      }
      screenLocked = await isMacScreenLocked();
    }
    const visibilityEvidence = assertPackagedPreviewVisibility({
      platform: process.platform,
      screenLocked,
      shellVisibility,
      documentVisibility: previewViewport.visibility,
      nativeWindowState: await evaluate(
        shellClient,
        "window.htmlWriterSmoke?.getWindowState()",
      ),
    });
    if (visibilityEvidence.displayVisibility === "visible") {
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
        shellPreviewState.editorSurface.x >= 0 &&
          shellPreviewState.editorSurface.y >= 0 &&
          shellPreviewState.editorSurface.x +
              shellPreviewState.editorSurface.width <=
            shellPreviewState.viewport.width + 1 &&
          shellPreviewState.editorSurface.y +
              shellPreviewState.editorSurface.height <=
            shellPreviewState.viewport.height + 1,
        `The locked-screen Preview canvas escaped the shell viewport: ${JSON.stringify(
          shellPreviewState,
        )}`,
      );
      assert(
        previewViewport.width >= 400 &&
          previewViewport.height >= 300 &&
          previewViewport.height <= shellPreviewState.viewport.height + 1 &&
          Math.abs(
            previewViewport.width - shellPreviewState.editorSurface.width,
          ) <= 1,
        `The locked-screen Preview document was collapsed or detached from its shell canvas: ${JSON.stringify(
          {
            document: previewViewport,
            shell: shellPreviewState.editorSurface,
            shellViewport: shellPreviewState.viewport,
          },
        )}`,
      );
      console.warn(
        `macOS reported ` +
          `the shell as ${shellVisibility} and document view as ` +
          `${previewViewport.visibility} while the screen was locked. ` +
          `The main process independently confirmed that the application window ` +
          `was shown, not minimized, and its Preview view was enabled; contained ` +
          `canvas and non-collapsed Preview DOM geometry were also verified.`,
      );
    }
    if (visibilityEvidence.displayVisibility === "visible") {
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
    }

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
          const editableIslands = islands.filter(
            (island) => island.getAttribute("data-hw-editing") === "true",
          );
          const lockedIslands = islands.filter(
            (island) => island.getAttribute("data-hw-editing") !== "true",
          );
          return {
            ready:
              document.documentElement.dataset.hwMode === "edit" &&
              islands.length > 0 &&
              editableIslands.length > 0 &&
              editableIslands.every((island) => island.isContentEditable) &&
              lockedIslands.every((island) => !island.isContentEditable),
            mode: document.documentElement.dataset.hwMode,
            islandCount: islands.length,
            editableCount: editableIslands.length,
            lockedCount: lockedIslands.length,
          };
        })()`,
      );
      return value.ready ? value : null;
    });
    assert.equal(restoredEditResult.mode, "edit");
    assert.equal(restoredEditResult.islandCount, documentResult.islandCount);
    assert.equal(restoredEditResult.editableCount, documentResult.editableCount);
    assert.equal(restoredEditResult.lockedCount, documentResult.lockedCount);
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
            button.getAttribute("aria-haspopup") === "dialog" &&
            button.getAttribute("aria-label") === "Edit link" &&
            !button.hasAttribute("aria-pressed");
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
        window.resizeTo(
          ${dialogWindowSize.width} + (window.outerWidth - window.innerWidth),
          ${dialogWindowSize.height} + (window.outerHeight - window.innerHeight),
        );
        return true;
      })()`,
    );
    await waitFor("the resized window behind the link dialog", async () => {
      const value = await evaluate(
        shellClient,
        `({
          ready:
            window.innerWidth === ${dialogWindowSize.width} &&
            window.innerHeight === ${dialogWindowSize.height} &&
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
        window.resizeTo(
          ${normalWindowSize.width} + (window.outerWidth - window.innerWidth),
          ${normalWindowSize.height} + (window.outerHeight - window.innerHeight),
        );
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
          saveCommand: document.querySelector("#save-button")?.dataset.command,
          status: document.querySelector("#status-message")?.textContent,
        }))()`,
      );
      if (value.state !== "saved" || value.saveDisabled !== true) {
        throw new Error(`Saved shell state: ${JSON.stringify(value)}`);
      }
      return value;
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
    if (screenshotPath) {
      const documentScreenshot = await documentClient.call(
        "Page.captureScreenshot",
        {
          format: "png",
          captureBeyondViewport: false,
          fromSurface: true,
        },
      );
      assert(
        typeof documentScreenshot.data === "string" &&
          documentScreenshot.data.length > 1_000,
        "DevTools did not return the isolated document screenshot.",
      );
      await evaluate(
        shellClient,
        `(() => {
          const surface = document.querySelector("#editor-surface");
          if (!(surface instanceof HTMLElement)) {
            throw new Error("The editor surface is unavailable for capture.");
          }
          surface.style.backgroundImage = ${JSON.stringify(
            `url(data:image/png;base64,${documentScreenshot.data})`,
          )};
          surface.style.backgroundSize = "100% 100%";
          surface.style.backgroundPosition = "center";
          surface.style.backgroundRepeat = "no-repeat";
          const documentPath = document.querySelector("#document-path");
          const workspacePath = document.querySelector("#workspace-path");
          if (documentPath instanceof HTMLElement) {
            documentPath.dataset.smokeOriginalText = documentPath.textContent ?? "";
            documentPath.textContent = "sample/index.html";
          }
          if (workspacePath instanceof HTMLElement) {
            workspacePath.dataset.smokeOriginalText = workspacePath.textContent ?? "";
            workspacePath.textContent = "sample/index.html";
          }
          return true;
        })()`,
      );
      const screenshot = await shellClient.call("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
        fromSurface: true,
      });
      assert(
        typeof screenshot.data === "string" && screenshot.data.length > 1_000,
        "DevTools did not return a usable packaged-app screenshot.",
      );
      await mkdir(path.dirname(screenshotPath), { recursive: true });
      await writeFile(screenshotPath, Buffer.from(screenshot.data, "base64"));
      await evaluate(
        shellClient,
        `(() => {
          const surface = document.querySelector("#editor-surface");
          surface?.style.removeProperty("background-image");
          surface?.style.removeProperty("background-size");
          surface?.style.removeProperty("background-position");
          surface?.style.removeProperty("background-repeat");
          for (const selector of ["#document-path", "#workspace-path"]) {
            const label = document.querySelector(selector);
            if (label instanceof HTMLElement) {
              label.textContent = label.dataset.smokeOriginalText ?? "";
              delete label.dataset.smokeOriginalText;
            }
          }
          return true;
        })()`,
      );
    }
    await evaluate(
      shellClient,
      `(() => {
        window.resizeTo(
          ${minimumWindowSize.width} + (window.outerWidth - window.innerWidth),
          ${minimumWindowSize.height} + (window.outerHeight - window.innerHeight),
        );
        return true;
      })()`,
    );
    await waitFor("the minimum supported window size", async () => {
      const value = await evaluate(
        shellClient,
        `({ width: window.innerWidth, height: window.innerHeight })`,
      );
      return value.width === minimumWindowSize.width &&
        value.height === minimumWindowSize.height
        ? value
        : null;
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
      `(() => {
        const form = document.querySelector("#template-form");
        const name = document.querySelector("#template-name-input");
        const wrapper = document.querySelector("#template-wrapper-input");
        if (!(form instanceof HTMLFormElement) ||
            !(name instanceof HTMLInputElement) ||
            !(wrapper instanceof HTMLInputElement)) {
          throw new Error("The Create Template from CSS form is unavailable.");
        }
        name.value = ${JSON.stringify(customTemplateName)};
        wrapper.value = ${JSON.stringify(customTemplateWrapper)};
        name.dispatchEvent(new InputEvent("input", { bubbles: true }));
        wrapper.dispatchEvent(new InputEvent("input", { bubbles: true }));
        form.requestSubmit();
        return true;
      })()`,
    );
    const customTemplateId = await waitFor(
      "the custom CSS template to be created and selected",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const dialog = document.querySelector("#template-dialog");
            const select = document.querySelector("#template-select");
            const option = [...(select?.options ?? [])].find(
              (candidate) =>
                candidate.value === "local.packaged-smoke-template" &&
                candidate.textContent?.includes(${JSON.stringify(customTemplateName)}),
            );
            const status = document.querySelector("#status-message")?.textContent ?? "";
            return {
              ready:
                dialog instanceof HTMLDialogElement &&
                !dialog.open &&
                select instanceof HTMLSelectElement &&
                option instanceof HTMLOptionElement &&
                select.value === option.value &&
                status.includes(${JSON.stringify(`Created template ${customTemplateName}.`)}) &&
                document.activeElement ===
                  document.querySelector("#create-template-button"),
              id: option?.value,
              templateCount: select?.options.length ?? 0,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
      40_000,
    );
    assert.equal(customTemplateId.id, "local.packaged-smoke-template");
    assert.equal(customTemplateId.templateCount, 4);

    await evaluate(
      shellClient,
      `(() => {
        const close = document.querySelector("#close-conversion-button");
        const desk = document.querySelector("#conversion-desk");
        if (desk instanceof HTMLElement && !desk.hidden) {
          close?.click();
        }
        window.resizeTo(
          ${normalWindowSize.width} + (window.outerWidth - window.innerWidth),
          ${normalWindowSize.height} + (window.outerHeight - window.innerHeight),
        );
        return true;
      })()`,
    );
    await waitFor("the conversion desk to close", async () =>
      evaluate(
        shellClient,
        `document.querySelector("#conversion-desk")?.hidden === true`,
      ),
    );

    await evaluate(
      shellClient,
      `document.querySelector("#pdf-button").click()`,
    );
    await waitFor("the PDF export", async () =>
      evaluate(
        shellClient,
        `/PDF exported to .*index\.pdf\.?$/.test(
          document.querySelector("#status-message")?.textContent ?? "",
        )`,
      ),
      40_000,
    );
    const pdfBytes = await readFile(path.join(outputPath, "index.pdf"));
    assert(
      pdfBytes.length > 1_000 && pdfBytes.subarray(0, 5).toString("ascii") === "%PDF-",
      "PDF export did not create a valid PDF file.",
    );

    await evaluate(
      shellClient,
      `(() => {
        document.querySelector("#conversion-toggle-button").click();
        document.querySelector("#export-markdown-button").click();
        return true;
      })()`,
    );
    await waitFor("the Markdown export preview", async () =>
      evaluate(
        shellClient,
        `(() => {
          const result = document.querySelector("#conversion-result");
          const preview = document.querySelector("#markdown-preview");
          const commit = document.querySelector("#commit-conversion-button");
          return result instanceof HTMLElement && !result.hidden &&
            preview?.textContent?.includes("Found phrase alpha") &&
            commit instanceof HTMLButtonElement && !commit.disabled;
        })()`,
      ),
      40_000,
    );
    await evaluate(
      shellClient,
      `document.querySelector("#commit-conversion-button").click()`,
    );
    await waitFor("the confirmed Markdown destination", async () =>
      evaluate(
        shellClient,
        `(() => {
          const destination = document.querySelector("#conversion-destination");
          const commit = document.querySelector("#commit-conversion-button");
          return destination?.textContent?.endsWith("exported.md") &&
            commit instanceof HTMLButtonElement && !commit.disabled;
        })()`,
      ),
      40_000,
    );
    await evaluate(
      shellClient,
      `document.querySelector("#commit-conversion-button").click()`,
    );
    const exportedMarkdown = await waitFor(
      "the committed Markdown snapshot",
      async () => {
        try {
          const contents = await readFile(
            path.join(workspacePath, "exported.md"),
            "utf8",
          );
          return contents.includes("Found phrase alpha") ? contents : null;
        } catch {
          return null;
        }
      },
      40_000,
    );
    assert.doesNotMatch(exportedMarkdown, /<script|<style|class=/i);
    assert.match(exportedMarkdown, /^---\n[\s\S]*\n---\n/);

    await waitFor(
      "the Markdown export workflow to settle",
      async () => {
        const exportState = await evaluate(
          shellClient,
          `(() => {
            const desk = document.querySelector("#conversion-desk");
            const progress = document.querySelector("#conversion-progress");
            const importButton = document.querySelector("#import-markdown-button");
            const status = document.querySelector("#status-message");
            return {
              ready:
                desk instanceof HTMLElement && desk.hidden &&
                desk.getAttribute("aria-busy") === "false" &&
                progress instanceof HTMLElement && progress.hidden &&
                importButton instanceof HTMLButtonElement && !importButton.disabled,
              statusMessage: status?.textContent ?? "",
              statusTone:
                status instanceof HTMLElement ? status.dataset.tone ?? null : null,
            };
          })()`,
        );
        if (exportState.statusTone === "error") {
          throw new FatalSmokeError(
            `Markdown export failed before import: ${exportState.statusMessage}`,
          );
        }
        return exportState.ready;
      },
      40_000,
    );

    await evaluate(
      shellClient,
      `(() => {
        const select = document.querySelector("#template-select");
        const importButton = document.querySelector("#import-markdown-button");
        if (!(select instanceof HTMLSelectElement)) {
          throw new Error("The template picker is unavailable.");
        }
        if (!(importButton instanceof HTMLButtonElement) || importButton.disabled) {
          throw new Error("Markdown import is not ready after export settled.");
        }
        select.value = ${JSON.stringify(installedTemplateId)};
        if (select.value !== ${JSON.stringify(installedTemplateId)}) {
          throw new Error("The installed packaged-smoke template is unavailable.");
        }
        importButton.click();
        return true;
      })()`,
    );
    await waitFor(
      "the Markdown import preview",
      async () => {
        const importState = await evaluate(
          shellClient,
          `(() => {
            const result = document.querySelector("#conversion-result");
            const preview = document.querySelector("#html-preview");
            const commit = document.querySelector("#commit-conversion-button");
            const desk = document.querySelector("#conversion-desk");
            const progress = document.querySelector("#conversion-progress");
            const status = document.querySelector("#status-message");
            const template = document.querySelector("#template-select");
            const findingList = document.querySelector("#finding-list");
            const source = document.querySelector("#conversion-source");
            const destination = document.querySelector("#conversion-destination");
            return {
              ready:
                result instanceof HTMLElement && !result.hidden &&
                preview instanceof HTMLIFrameElement && !preview.hidden &&
                commit instanceof HTMLButtonElement && !commit.disabled,
              settled:
                desk instanceof HTMLElement &&
                desk.getAttribute("aria-busy") === "false" &&
                progress instanceof HTMLElement && progress.hidden,
              busy: desk?.getAttribute("aria-busy") ?? null,
              commitDisabled:
                commit instanceof HTMLButtonElement ? commit.disabled : null,
              previewHidden:
                preview instanceof HTMLIFrameElement ? preview.hidden : null,
              progressHidden:
                progress instanceof HTMLElement ? progress.hidden : null,
              resultHidden:
                result instanceof HTMLElement ? result.hidden : null,
              selectedTemplate:
                template instanceof HTMLSelectElement ? template.value : null,
              findings:
                findingList instanceof HTMLElement
                  ? findingList.innerText.replace(/\\s+/g, " ").trim()
                  : "",
              source: source?.textContent?.trim() ?? "",
              destination: destination?.textContent?.trim() ?? "",
              statusMessage: status?.textContent ?? "",
              statusTone:
                status instanceof HTMLElement ? status.dataset.tone ?? null : null,
            };
          })()`,
        );
        if (importState.statusTone === "error") {
          throw new FatalSmokeError(
            `Markdown import failed before preview: ${importState.statusMessage}`,
          );
        }
        if (
          importState.settled &&
          importState.resultHidden === false &&
          importState.commitDisabled === true
        ) {
          throw new FatalSmokeError(
            `Markdown import reached a blocked preview: ${JSON.stringify(importState)}`,
          );
        }
        if (!importState.ready) {
          throw new Error(
            `Markdown import preview is not ready: ${JSON.stringify(importState)}`,
          );
        }
        return true;
      },
      40_000,
    );
    await evaluate(
      shellClient,
      `document.querySelector("#commit-conversion-button").click()`,
    );
    await waitFor("the confirmed HTML destination", async () =>
      evaluate(
        shellClient,
        `(() => {
          const destination = document.querySelector("#conversion-destination");
          const commit = document.querySelector("#commit-conversion-button");
          return destination?.textContent?.endsWith("index.html") &&
            commit instanceof HTMLButtonElement && !commit.disabled;
        })()`,
      ),
      40_000,
    );
    await evaluate(
      shellClient,
      `document.querySelector("#commit-conversion-button").click()`,
    );
    const importedHtml = await waitFor(
      "the committed installed-template HTML document",
      async () => {
        try {
          const contents = await readFile(
            path.join(workspacePath, "index.html"),
            "utf8",
          );
          return contents !== savedDocumentSource &&
            contents.includes("Found phrase alpha")
            ? contents
            : null;
        } catch {
          return null;
        }
      },
      40_000,
    );
    assert.match(importedHtml, /<!doctype html>/i);
    assert.match(importedHtml, /--html-writer-installed-template:\s*active/i);
    assert.match(importedHtml, /class="plain-document"/i);
    assert.doesNotMatch(importedHtml, /<script|\son[a-z]+\s*=/i);
    const conversionBackups = await readdir(backupDirectory);
    assert.equal(
      conversionBackups.length,
      2,
      "Overwriting the HTML document during import did not create a second backup.",
    );
    const importedEditorReady = await waitFor(
      "the imported HTML document to reopen as editable content",
      async () =>
        evaluate(
          documentClient,
          `(() => {
            const islands = [...document.querySelectorAll("[data-hw-island]")];
            return document.body.innerText.includes("Found phrase alpha") &&
              document.documentElement.dataset.hwMode === "edit" &&
              islands.length > 0 &&
              islands.every((island) => island.contentEditable === "true");
          })()`,
        ),
      40_000,
    );
    assert.equal(importedEditorReady, true);

    documentClient.close();
    shellClient.close();
    documentClient = undefined;
    shellClient = undefined;
    await stopApplication(child, childClosed);
    child = undefined;
    childClosed = undefined;

    await writeFile(
      dialogQueuePath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          capability: dialogCapability,
          selections: [
            {
              kind: "save",
              title: "Save HTML document as",
              path: "outputs/workspace-escape.html",
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const restartPort = await reserveLoopbackPort();
    const restartLaunch = createPackagedAppLaunchInvocation({
      inheritedEnvironment: launchEnvironment,
      platform: process.platform,
      temporaryRoot,
      smokeRoot: await realpath(temporaryRoot),
      userDataPath,
      debuggingPort: restartPort,
      dialogCapability,
    });
    child = spawn(
      executablePath,
      restartLaunch.arguments,
      restartLaunch.options,
    );
    childClosed = new Promise((resolve) => child.once("close", resolve));
    child.stdout.on("data", rememberOutput);
    child.stderr.on("data", rememberOutput);
    const restartTargetsUrl = `http://127.0.0.1:${restartPort}/json/list`;
    const restartedShellTarget = await waitFor(
      "the restarted application shell",
      async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new FatalSmokeError(
            `HTML Writer exited during restart.\n${processOutput.trim()}`,
          );
        }
        const targets = await fetchJson(restartTargetsUrl);
        return targets.find(
          (target) =>
            target.type === "page" &&
            target.title === "HTML Writer" &&
            typeof target.webSocketDebuggerUrl === "string",
        );
      },
    );
    shellClient = await CdpClient.connect(
      restartedShellTarget.webSocketDebuggerUrl,
    );
    await shellClient.call("Runtime.enable");
    const persistedTemplates = await waitFor(
      "the installed and CSS-created templates after restart",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const select = document.querySelector("#template-select");
            const options = [...(select?.options ?? [])].map((option) => ({
              id: option.value,
              label: option.textContent ?? "",
            }));
            return options.some(
              (option) =>
                option.id === ${JSON.stringify(installedTemplateId)} &&
                option.label.includes(${JSON.stringify(installedTemplateName)}),
            ) && options.some(
              (option) =>
                option.id === "local.packaged-smoke-template" &&
                option.label.includes(${JSON.stringify(customTemplateName)}),
            )
              ? options
              : null;
          })()`,
        );
        return value;
      },
      30_000,
    );
    assert(
      persistedTemplates.length >= 4,
      "Custom templates did not persist alongside the built-in packs.",
    );
    await waitFor("the persisted recent file", async () =>
      evaluate(
        shellClient,
        `(() => {
          const button = [...document.querySelectorAll(
            "#recent-list .recent-button[data-kind='file']",
          )].find((candidate) => candidate.textContent?.includes("index.html"));
          if (!(button instanceof HTMLButtonElement) || button.disabled) {
            return false;
          }
          button.click();
          return true;
        })()`,
      ),
    );
    await waitFor("the imported document after restart", async () =>
      evaluate(
        shellClient,
        `document.querySelector("#header-document")?.textContent === "index.html" &&
          document.querySelector("#edit-mode-button")?.getAttribute("aria-pressed") === "true"`,
      ),
      30_000,
    );
    const restartedDocumentTarget = await waitFor(
      "the restarted isolated document view",
      async () => {
        const targets = await fetchJson(restartTargetsUrl);
        return targets.find(
          (target) =>
            target.type === "page" &&
            typeof target.url === "string" &&
            target.url.startsWith("html-writer://document/") &&
            typeof target.webSocketDebuggerUrl === "string",
        );
      },
    );
    documentClient = await CdpClient.connect(
      restartedDocumentTarget.webSocketDebuggerUrl,
    );
    await documentClient.call("Runtime.enable");
    const persistedEditor = await waitFor(
      "editable imported content after restart",
      async () => {
        const value = await evaluate(
          documentClient,
          `(() => ({
            text: document.body.innerText,
            mode: document.documentElement.dataset.hwMode,
            islands: [...document.querySelectorAll("[data-hw-island]")].length,
            editable: [...document.querySelectorAll("[data-hw-island]")]
              .every((island) => island.contentEditable === "true"),
          }))()`,
        );
        return value.text.includes("Found phrase alpha") &&
          value.mode === "edit" && value.islands > 0 && value.editable
          ? value
          : null;
      },
      30_000,
    );
    assert(persistedEditor.islands > 0);

    await evaluate(
      shellClient,
      `(() => {
        const button = document.querySelector(
          "#recent-list .recent-button[data-kind='folder']",
        );
        if (!(button instanceof HTMLButtonElement) || button.disabled) {
          throw new Error("The recent folder workspace is unavailable.");
        }
        button.click();
        return true;
      })()`,
    );
    await waitFor(
      "the folder workspace with its Unicode and long-path fixtures",
      async () => {
        const value = await evaluate(
          shellClient,
          `(() => {
            const names = [...document.querySelectorAll(
              "#document-list .document-name",
            )].map((element) => element.textContent);
            return {
              ready:
                document.querySelector("#workspace-kind-label")?.textContent ===
                  "Workspace" &&
                names.includes(${JSON.stringify(unicodeDocumentName)}) &&
                (${windowsLongPathEvidence.status === "covered"} === false ||
                  names.includes(${JSON.stringify(longDocumentName)})),
              names,
            };
          })()`,
        );
        return value.ready ? value : null;
      },
      30_000,
    );

    await evaluate(
      shellClient,
      `(() => {
        const button = [...document.querySelectorAll(
          "#document-list .document-button",
        )].find(
          (candidate) =>
            candidate.querySelector(".document-name")?.textContent ===
              ${JSON.stringify(unicodeDocumentName)},
        );
        if (!(button instanceof HTMLButtonElement)) {
          throw new Error("The Unicode document is unavailable.");
        }
        button.click();
        return true;
      })()`,
    );
    await waitFor(
      "the Unicode-path document to open",
      async () => {
        const [shellState, documentState] = await Promise.all([
          evaluate(
            shellClient,
            `({
              name: document.querySelector("#header-document")?.textContent,
              relativePath: document.querySelector("#document-path")?.textContent,
              mode: document.querySelector("#edit-mode-button")?.getAttribute("aria-pressed"),
            })`,
          ),
          evaluate(
            documentClient,
            `({
              text: document.body.innerText,
              mode: document.documentElement.dataset.hwMode,
              islands: document.querySelectorAll("[data-hw-island]").length,
              editable: [...document.querySelectorAll("[data-hw-island]")]
                .every((island) => island.contentEditable === "true"),
            })`,
          ),
        ]);
        return shellState.name === unicodeDocumentName &&
          shellState.relativePath.includes(unicodeDocumentName) &&
          shellState.mode === "true" &&
          documentState.text.includes("Résumé 日本語 🚀") &&
          documentState.mode === "edit" &&
          documentState.islands > 0 &&
          documentState.editable
          ? { shellState, documentState }
          : null;
      },
      30_000,
    );

    let activeFixtureName = unicodeDocumentName;
    if (windowsLongPathEvidence.status === "covered") {
      await evaluate(
        shellClient,
        `(() => {
          const button = [...document.querySelectorAll(
            "#document-list .document-button",
          )].find(
            (candidate) =>
              candidate.querySelector(".document-name")?.textContent ===
                ${JSON.stringify(longDocumentName)},
          );
          if (!(button instanceof HTMLButtonElement)) {
            throw new Error("The Windows long-path document is unavailable.");
          }
          button.click();
          return true;
        })()`,
      );
      await waitFor(
        "the Windows long-path document to open",
        async () => {
          const [shellName, documentState] = await Promise.all([
            evaluate(
              shellClient,
              `document.querySelector("#header-document")?.textContent`,
            ),
            evaluate(
              documentClient,
              `({
                text: document.body.innerText,
                mode: document.documentElement.dataset.hwMode,
                islands: document.querySelectorAll("[data-hw-island]").length,
                editable: [...document.querySelectorAll("[data-hw-island]")]
                  .every((island) => island.contentEditable === "true"),
              })`,
            ),
          ]);
          return shellName === longDocumentName &&
            documentState.text.includes("Windows long path opened") &&
            documentState.mode === "edit" &&
            documentState.islands > 0 &&
            documentState.editable
            ? documentState
            : null;
        },
        30_000,
      );
      activeFixtureName = longDocumentName;
    } else if (process.platform === "win32") {
      assert.equal(
        windowsLongPathEvidence.status,
        "covered",
        "Windows long-path coverage is required for every Windows package.",
      );
    }

    const escapeOutcome = await evaluate(
      shellClient,
      `window.htmlWriter.saveDocumentAs()`,
    );
    assert.equal(escapeOutcome.status, "failed");
    assert.match(
      escapeOutcome.message ?? "",
      /Save As must stay inside the active workspace/i,
    );
    await assert.rejects(
      lstat(path.join(outputPath, "workspace-escape.html")),
      (error) => error?.code === "ENOENT",
      "The rejected workspace escape unexpectedly created a file.",
    );
    await waitFor("the editor to resume after rejecting Save As", async () =>
      evaluate(
        shellClient,
        `document.querySelector("#header-document")?.textContent ===
          ${JSON.stringify(activeFixtureName)} &&
          document.querySelector("#edit-mode-button")?.getAttribute("aria-pressed") === "true"`,
      ),
    );

    const windowsLongPathSummary =
      windowsLongPathEvidence.status === "covered"
        ? `${windowsLongPathEvidence.absoluteLength}-character Windows path opened, `
        : "";
    const previewVisibilitySummary =
      visibilityEvidence.displayVisibility === "visible"
        ? "Preview stayed visible"
        : "Preview native surfaces stayed visible while the host screen was locked";

    console.log(
      `Packaged smoke passed for ${packageLabel}: ${previewVisibilitySummary}, ` +
        `single-file mode isolated index.html, ${documentResult.editableCount} editable ` +
        `and ${documentResult.lockedCount} hidden mapped islands loaded, ` +
        `Find/Replace stayed source-safe, link safety held, formatting saved with a backup, ` +
        `PDF and Markdown round-trip outputs passed, restart persistence held, ` +
        `installed and CSS-created templates persisted, the installed template rendered ` +
        `converted HTML, and the Unicode path passed, ${windowsLongPathSummary}` +
        `workspace escape was rejected, ` +
        `compact panels, overlays, and dialog focus held, ` +
        `and 1 preserved ` +
        `page script remained inert.`,
    );
    return visibilityEvidence;
      } catch (error) {
        if (processOutput.trim()) {
          console.error("Packaged application output:");
          console.error(processOutput.trim());
        }
        throw error;
      }
    },
    () =>
      runCleanupSteps([
        async () => {
          if (child && childClosed) {
            await stopApplication(child, childClosed);
          }
        },
        () => {
          documentClient?.close();
        },
        () => {
          shellClient?.close();
        },
        () => removeSmokeTemporaryTree(temporaryRoot),
      ]),
  );
}

async function run() {
  const arguments_ = parseSmokeArguments(
    process.argv.slice(2),
    repositoryRoot,
  );
  const manifest = await loadReleaseManifest(
    path.join(repositoryRoot, "release-manifest.json"),
  );
  const requestedTarget = manifest.targets.find(
    (candidate) => candidate.id === arguments_.targetId,
  );
  assert(requestedTarget, `Unsupported release target ${arguments_.targetId}.`);
  const { buildProof, nativeTreeManifest } =
    await loadNativeBuildProofFiles({
      buildProofPath: arguments_.compilerProofPath,
      buildProofSha256: arguments_.compilerProofSha256,
      nativeTreePath: arguments_.nativeTreePath,
      nativeTreeSha256: arguments_.nativeTreeSha256,
      expectedTarget: requestedTarget,
      expectedProduct: manifest.product,
      confinementRoot: repositoryRoot,
    });
  const compilationProof = {
    schemaVersion: buildProof.compiler.schemaVersion,
    assets: buildProof.compiler.assets,
  };
  const webpackProof = await verifyWebpackBundleLicenseCoverage({
    root: repositoryRoot,
    bundleRoot: arguments_.webpackBundleDirectory,
    compilationProof,
    compilationProofFiles: buildProof.compiler.carriers,
  });
  const launchEnvironment = createPackagedAppLaunchEnvironment(process.env);
  const { target, artifacts } = await resolveReleaseArtifacts(
    manifest,
    arguments_.targetId,
    arguments_.artifactDirectory,
  );
  assertNativeTarget(target);
  await rm(arguments_.resultPath, { force: true });
  const packageResults = [];

  for (const [index, artifact] of artifacts.entries()) {
    const artifactRoot = await mkdtemp(
      path.join(os.tmpdir(), `html-writer-${artifact.kind}-smoke-`),
    );
    let prepared;
    let inspections;
    let artifactFacts;
    await runWithCleanupPreservingFailure(
      async () => {
        const snapshot = await snapshotReleaseArtifact(
          artifact,
          artifactRoot,
        );
        const snapshottedArtifact = snapshot.artifact;
        artifactFacts = {
          sha256: snapshot.sha256,
          sizeBytes: snapshot.sizeBytes,
        };
        prepared = await prepareReleaseArtifact({
          artifact: snapshottedArtifact,
          target,
          manifest,
          temporaryRoot: artifactRoot,
        });
        inspections = await inspectPreparedApplication({
          prepared,
          artifact: snapshottedArtifact,
          target,
          manifest,
          webpackProof,
          nativeTreeManifest,
        });
        const visibilityEvidence = await runBehaviorSmoke({
          executablePath: prepared.executablePath,
          launchEnvironment: {
            ...launchEnvironment,
            ...prepared.launchEnvironment,
          },
          screenshotPath: index === 0 ? arguments_.screenshotPath : undefined,
          packageLabel: artifact.fileName,
        });
        artifactFacts.visibilityEvidence = visibilityEvidence;
      },
      () =>
        runCleanupSteps([
          async () => {
            await prepared?.cleanup();
          },
          () => removeSmokeTemporaryTree(artifactRoot),
        ]),
    );
    assert(prepared && inspections && artifactFacts);
    packageResults.push({
      fileName: artifact.fileName,
      kind: artifact.kind,
      ...artifactFacts,
      smokeStatus: "passed",
      verificationResults: [
        "canonical-name",
        "artifact-digest",
        ...prepared.verificationResults,
        ...inspections,
        "exact-package-launch",
        "behavior-suite",
      ],
    });
  }

  const result = createSmokeResult({
    targetId: target.id,
    packages: packageResults,
  }, manifest);
  await writeSmokeResult(arguments_.resultPath, result, manifest);
  console.log(
    `Native packaged smoke passed for ${target.id}; receipt written to ${arguments_.resultPath}.`,
  );
}

await run();
