#!/usr/bin/env node

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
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
const defaultAppPath = path.join(
  repositoryRoot,
  "out",
  "HTML Writer-darwin-arm64",
  "HTML Writer.app",
);

class FatalSmokeError extends Error {}

function parseArguments(argv) {
  let appPath = process.env.HTML_WRITER_APP ?? defaultAppPath;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--app" && argv[index + 1]) {
      appPath = argv[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`Unknown smoke-test argument: ${argv[index]}`);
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

  const [{ stdout: architectures }, { stdout: archiveListing }] =
    await Promise.all([
      execFileAsync("lipo", ["-archs", executablePath]),
      execFileAsync(process.execPath, [asarCliPath, "list", archivePath], {
        maxBuffer: 10 * 1024 * 1024,
      }),
    ]);
  assert(
    architectures.trim().split(/\s+/).includes("arm64"),
    `The packaged executable is not arm64 (${architectures.trim()}).`,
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
    await mkdir(userDataPath, { recursive: true });
    const canonicalWorkspacePath = await realpath(workspacePath);
    await writeFile(
      path.join(userDataPath, "preferences.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          recentWorkspaces: [
            {
              handle: randomUUID(),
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
    await waitFor("the shell preload API", async () =>
      evaluate(
        shellClient,
        "document.readyState === 'complete' && typeof window.htmlWriter === 'object'",
      ),
    );
    const shellResult = await evaluate(
      shellClient,
      `(async () => {
        const recents = await window.htmlWriter.getRecentWorkspaces();
        if (recents.length !== 1) {
          throw new Error("Expected one isolated recent workspace.");
        }
        const workspace = await window.htmlWriter.openRecentWorkspace(recents[0].handle);
        if (!workspace || workspace.documents.length === 0) {
          throw new Error("The fixture workspace did not expose an HTML document.");
        }
        const opened = await window.htmlWriter.openDocument(workspace.documents[0].id);
        if (!opened) {
          throw new Error("The fixture document did not open.");
        }
        await window.htmlWriter.setDocumentMode("edit");
        const templates = await window.htmlWriter.listTemplates();
        return {
          documentCount: workspace.documents.length,
          documentName: opened.document.name,
          scriptCount: opened.scriptCount,
          readOnlyReason: opened.readOnlyReason ?? null,
          templateIds: templates.map((template) => template.id).sort(),
        };
      })()`,
    );
    assert.equal(shellResult.documentName, "index.html");
    assert.equal(shellResult.scriptCount, 1);
    assert.equal(shellResult.readOnlyReason, null);
    assert.deepEqual(shellResult.templateIds, [
      "builtin.foundry",
      "builtin.plain",
    ]);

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

    console.log(
      `Packaged smoke passed: arm64 app launched, ${documentResult.islandCount} editable islands loaded, and 1 preserved page script remained inert.`,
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
