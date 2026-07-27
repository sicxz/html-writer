import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  APP_PROTOCOL_SCHEME,
  registerHtmlWriterAppProtocol,
  resolveAppProtocolUrl,
  type AppProtocolRegistrar,
} from "../src/main/app-protocol";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("resolveAppProtocolUrl", () => {
  it("maps only known renderer assets beneath the bundled root", () => {
    const root = path.resolve("/Applications/HTML Writer.app/renderer");

    expect(
      resolveAppProtocolUrl(
        "html-writer-app://renderer/main_window/index.html",
        root,
      ),
    ).toEqual({
      filePath: path.join(root, "main_window", "index.html"),
      mimeType: "text/html; charset=utf-8",
    });
    expect(
      resolveAppProtocolUrl("html-writer-app://renderer/font.woff2", root),
    ).toEqual({
      filePath: path.join(root, "font.woff2"),
      mimeType: "font/woff2",
    });
  });

  it.each([
    "html-writer-app://other/main_window/index.html",
    "html-writer-app://renderer/main_window/index.html?debug=true",
    "html-writer-app://renderer/main_window/%252e%252e/secret.js",
    "html-writer-app://renderer/main_window/file.map",
    "https://renderer/main_window/index.html",
  ])("rejects an untrusted app resource URL: %s", (url) => {
    expect(resolveAppProtocolUrl(url, "/Applications/App/renderer")).toBeUndefined();
  });
});

describe("registerHtmlWriterAppProtocol", () => {
  it("serves bundled bytes with a restrictive CSP and rejects non-GET requests", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "html-writer-app-protocol-"));
    roots.push(root);
    await writeFile(path.join(root, "index.html"), "<h1>HTML Writer</h1>");
    let handler:
      | ((request: Request) => Response | Promise<Response>)
      | undefined;
    const registrar: AppProtocolRegistrar = {
      handle(scheme, nextHandler) {
        expect(scheme).toBe(APP_PROTOCOL_SCHEME);
        handler = nextHandler;
      },
    };
    await registerHtmlWriterAppProtocol(registrar, root);

    const response = await handler!(
      new Request("html-writer-app://renderer/index.html"),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<h1>HTML Writer</h1>");
    expect(response.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    const rejected = await handler!(
      new Request("html-writer-app://renderer/index.html", { method: "POST" }),
    );
    expect(rejected.status).toBe(405);
  });
});
