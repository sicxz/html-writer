import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildDocumentModel } from "../src/main/document-model";

const requireFromTest = createRequire(__filename);
const electronBinary = requireFromTest("electron") as string;
const RESULT_MARKER = "HTML_WRITER_SHADOW_DOM_RESULT=";
const CHROMIUM_INSPECTION_SCRIPT = `(() => {
  const host = document.getElementById("host");
  return {
    hasOpenShadowRoot: Boolean(host.shadowRoot),
    hasLightDomTemplate: Boolean(host.querySelector(":scope > template")),
    hasOpenShadowButton: Boolean(host.shadowRoot && host.shadowRoot.getElementById("shadow-button")),
    lightDomChildCount: host.childNodes.length,
  };
})()`;

interface ChromiumSnapshot {
  readonly hasOpenShadowRoot: boolean;
  readonly hasLightDomTemplate: boolean;
  readonly hasOpenShadowButton: boolean;
  readonly lightDomChildCount: number;
}

let harnessDirectory = "";
let harnessPath = "";

beforeAll(async () => {
  harnessDirectory = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-shadow-dom-test-"),
  );
  harnessPath = path.join(harnessDirectory, "harness.cjs");
  await writeFile(
    harnessPath,
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fixture = JSON.parse(Buffer.from(process.env.HTML_WRITER_SHADOW_DOM_FIXTURE, "base64").toString("utf8"));
const marker = ${JSON.stringify(RESULT_MARKER)};

app.commandLine.appendSwitch("disable-gpu");
app.setPath("userData", path.join(${JSON.stringify(harnessDirectory)}, "user-data-" + process.pid));

async function inspect(window, html) {
  await window.loadURL("data:text/html;base64," + Buffer.from(html, "utf8").toString("base64"));
  return await window.webContents.executeJavaScript(
    ${JSON.stringify(CHROMIUM_INSPECTION_SCRIPT)},
    true,
  );
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  const result = {
    openOriginal: await inspect(window, fixture.open.original),
    openInstrumented: await inspect(window, fixture.open.instrumented),
    closedOriginal: await inspect(window, fixture.closed.original),
    closedInstrumented: await inspect(window, fixture.closed.instrumented),
  };
  process.stdout.write(marker + JSON.stringify(result) + "\\n");
  window.destroy();
  app.quit();
}).catch((error) => {
  process.stderr.write(String(error && error.stack || error) + "\\n");
  app.exit(1);
});
`,
    "utf8",
  );
}, 10_000);

afterAll(async () => {
  if (harnessDirectory) {
    await rm(harnessDirectory, { recursive: true, force: true });
  }
});

async function inspectInChromium(fixture: unknown): Promise<{
  openOriginal: ChromiumSnapshot;
  openInstrumented: ChromiumSnapshot;
  closedOriginal: ChromiumSnapshot;
  closedInstrumented: ChromiumSnapshot;
}> {
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  environment.HTML_WRITER_SHADOW_DOM_FIXTURE = Buffer.from(
    JSON.stringify(fixture),
    "utf8",
  ).toString("base64");
  const needsVirtualDisplay = process.platform === "linux" && !environment.DISPLAY;
  const executable = needsVirtualDisplay ? "xvfb-run" : electronBinary;
  const arguments_ = needsVirtualDisplay
    ? ["-a", electronBinary, harnessPath]
    : [harnessPath];

  return await new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Electron Shadow DOM harness timed out.\n${stderr}`));
    }, 15_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(
          new Error(
            `Electron Shadow DOM harness exited with ${String(code)} (${String(signal)}).\n${stderr}\n${stdout}`,
          ),
        );
        return;
      }
      const line = stdout
        .split(/\r?\n/u)
        .find((candidate) => candidate.startsWith(RESULT_MARKER));
      if (!line) {
        reject(
          new Error(
            `Electron Shadow DOM harness returned no result.\n${stderr}\n${stdout}`,
          ),
        );
        return;
      }
      resolve(JSON.parse(line.slice(RESULT_MARKER.length)));
    });
  });
}

describe("declarative Shadow DOM render boundary", () => {
  it("prevents Chromium from attaching either open or closed source-authored roots", async () => {
    const openSource =
      '<div id="host"><template shadowrootmode="open"><button id="shadow-button">Open</button></template></div>';
    const closedSource =
      '<div id="host"><template shadowrootmode="closed"><button id="shadow-button">Closed</button></template></div>';
    const openModel = buildDocumentModel(openSource);
    const closedModel = buildDocumentModel(closedSource);

    const result = await inspectInChromium({
      open: { original: openSource, instrumented: openModel.instrumentedHtml },
      closed: {
        original: closedSource,
        instrumented: closedModel.instrumentedHtml,
      },
    });

    expect(result.openOriginal).toEqual({
      hasOpenShadowRoot: true,
      hasLightDomTemplate: false,
      hasOpenShadowButton: true,
      lightDomChildCount: 0,
    });
    expect(result.closedOriginal).toEqual({
      hasOpenShadowRoot: false,
      hasLightDomTemplate: false,
      hasOpenShadowButton: false,
      lightDomChildCount: 0,
    });
    expect(result.openInstrumented).toEqual({
      hasOpenShadowRoot: false,
      hasLightDomTemplate: true,
      hasOpenShadowButton: false,
      lightDomChildCount: 1,
    });
    expect(result.closedInstrumented).toEqual(
      result.openInstrumented,
    );
  }, 20_000);
});
