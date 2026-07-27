import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildAppContentSecurityPolicy,
  buildDocumentContentSecurityPolicy,
  mimeTypeForProtocolPath,
  registerHtmlWriterProtocol,
  resolveHtmlWriterProtocolUrl,
  type HtmlWriterProtocolRegistry,
  type ProtocolRequestHandler,
} from "../src/main/protocol";

const fixtureRoots: string[] = [];

async function fixtureRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  fixtureRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    fixtureRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

async function createFixture(): Promise<{
  registry: HtmlWriterProtocolRegistry;
  root: string;
  sessionId: string;
}> {
  const root = await fixtureRoot("html-writer-protocol-");
  await mkdir(path.join(root, "pages"), { recursive: true });
  await mkdir(path.join(root, "assets"), { recursive: true });
  await writeFile(path.join(root, "pages", "guide.html"), "<h1>Guide</h1>");
  await writeFile(path.join(root, "assets", "cover image.png"), "image-bytes");
  await writeFile(path.join(root, "assets", "document.css"), "body { color: black; }");
  await writeFile(path.join(root, "assets", "demo.mp4"), "0123456789");
  await writeFile(path.join(root, "assets", "interview.mp3"), "abcdefghij");
  await writeFile(path.join(root, "assets", "unsafe.js"), "alert(1)");
  const sessionId = "session_01-safe";
  const registry: HtmlWriterProtocolRegistry = {
    getDocumentSession: (requestedId) =>
      requestedId === sessionId
        ? {
            documentRelativePath: "pages/guide.html",
            documentHtml: '<h1 data-hw-island="hw-guide">Guide</h1>',
            workspaceRoot: root,
          }
        : undefined,
    getAssetWorkspaceRoot: () => root,
  };
  return { registry, root, sessionId };
}

describe("mimeTypeForProtocolPath", () => {
  it.each([
    ["document.html", "text/html; charset=utf-8"],
    ["styles/main.css", "text/css; charset=utf-8"],
    ["images/photo.JPG", "image/jpeg"],
    ["fonts/reader.woff2", "font/woff2"],
    ["media/interview.mp3", "audio/mpeg"],
    ["media/demo.mp4", "video/mp4"],
  ])("maps a passive file type: %s", (filePath, mimeType) => {
    expect(mimeTypeForProtocolPath(filePath)).toBe(mimeType);
  });

  it.each([
    "scripts/editor.js",
    "icons/active.svg",
    "payload.xml",
    "document.xhtml",
    "archive.zip",
    "no-extension",
  ])("does not map active or unsupported content: %s", (filePath) => {
    expect(mimeTypeForProtocolPath(filePath)).toBeNull();
  });
});

describe("content security policies", () => {
  it("prevents document-authored code, forms, frames, and navigation", () => {
    const policy = buildDocumentContentSecurityPolicy();

    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-src 'none'");
    expect(policy).toContain("worker-src 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("img-src 'self' html-writer: https:");
    expect(policy).not.toContain("script-src 'self'");
    expect(policy).not.toContain("'unsafe-eval'");
  });

  it("allows only packaged app code and local app resources in the shell", () => {
    const policy = buildAppContentSecurityPolicy();

    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-src 'self'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).not.toContain("https:");
    expect(policy).not.toContain("'unsafe-eval'");
  });
});

describe("resolveHtmlWriterProtocolUrl", () => {
  it("resolves a mapped document session and a workspace asset", async () => {
    const { registry, root, sessionId } = await createFixture();
    const canonicalRoot = await realpath(root);

    await expect(
      resolveHtmlWriterProtocolUrl(
        `html-writer://document/${sessionId}/pages/guide.html`,
        registry,
      ),
    ).resolves.toMatchObject({
      filePath: path.join(canonicalRoot, "pages", "guide.html"),
      kind: "document",
      mimeType: "text/html; charset=utf-8",
      sessionId,
    });

    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://asset/assets/cover%20image.png",
        registry,
      ),
    ).resolves.toMatchObject({
      filePath: path.join(canonicalRoot, "assets", "cover image.png"),
      kind: "asset",
      mimeType: "image/png",
    });
  });

  it("allows relative and root-relative passive assets while denying unknown HTML documents", async () => {
    const { registry, root, sessionId } = await createFixture();

    await expect(
      resolveHtmlWriterProtocolUrl(
        `html-writer://unknown/${sessionId}/pages/guide.html`,
        registry,
      ),
    ).resolves.toBeNull();
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/not-a-session/pages/guide.html",
        registry,
      ),
    ).resolves.toBeNull();
    await expect(
      resolveHtmlWriterProtocolUrl(
        `html-writer://document/${sessionId}/assets/document.css`,
        registry,
      ),
    ).resolves.toMatchObject({
      kind: "asset",
      mimeType: "text/css; charset=utf-8",
    });
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/assets/document.css",
        registry,
      ),
    ).resolves.toMatchObject({
      filePath: path.join(await realpath(root), "assets", "document.css"),
      kind: "asset",
      mimeType: "text/css; charset=utf-8",
    });
    await writeFile(path.join(root, "pages", "other.html"), "<p>Other</p>");
    await expect(
      resolveHtmlWriterProtocolUrl(
        `html-writer://document/${sessionId}/pages/other.html`,
        registry,
      ),
    ).resolves.toBeNull();
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/pages/other.html",
        registry,
      ),
    ).resolves.toBeNull();
  });

  it.each([
    "html-writer://asset/../outside.png",
    "html-writer://asset/%2e%2e/outside.png",
    "html-writer://asset/%252e%252e/outside.png",
    "html-writer://asset/assets%2f..%2foutside.png",
    "html-writer://asset/assets%5c..%5coutside.png",
    "html-writer://asset/assets/%E0%A4%A.png",
    "html-writer://asset//assets/cover.png",
    "html-writer://document/../outside.png?cache=1",
    "html-writer://document/%2e%2e/outside.png#preview",
    "html-writer://document/assets%2f..%2foutside.png?cache=1",
  ])("rejects ambiguous, malformed, or traversing paths: %s", async (url) => {
    const { registry } = await createFixture();
    await expect(resolveHtmlWriterProtocolUrl(url, registry)).resolves.toBeNull();
  });

  it("strips query strings and fragments before resolving safe resources", async () => {
    const { registry, sessionId } = await createFixture();

    await expect(
      resolveHtmlWriterProtocolUrl(
        `html-writer://document/${sessionId}/pages/guide.html?raw=1`,
        registry,
      ),
    ).resolves.toMatchObject({
      kind: "document",
      mimeType: "text/html; charset=utf-8",
    });
    await expect(
      resolveHtmlWriterProtocolUrl(
        `html-writer://document/${sessionId}/pages/guide.html#section`,
        registry,
      ),
    ).resolves.toMatchObject({
      kind: "document",
      mimeType: "text/html; charset=utf-8",
    });
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/assets/cover%20image.png?width=640#preview",
        registry,
      ),
    ).resolves.toMatchObject({
      kind: "asset",
      mimeType: "image/png",
    });
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://asset/assets/document.css?v=2#theme",
        registry,
      ),
    ).resolves.toMatchObject({
      kind: "asset",
      mimeType: "text/css; charset=utf-8",
    });
  });

  it("still rejects malformed or ambiguous encoded paths with query strings", async () => {
    const { registry } = await createFixture();

    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/assets/%E0%A4%A.png?cache=1",
        registry,
      ),
    ).resolves.toBeNull();
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/assets/%252e%252e/outside.png#preview",
        registry,
      ),
    ).resolves.toBeNull();
  });

  it("rejects directories and active file types across direct and root-relative routes", async () => {
    const { registry } = await createFixture();

    await expect(
      resolveHtmlWriterProtocolUrl("html-writer://asset/assets", registry),
    ).resolves.toBeNull();
    await expect(
      resolveHtmlWriterProtocolUrl("html-writer://asset/assets/unsafe.js", registry),
    ).resolves.toBeNull();
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/assets/unsafe.js?cache=1",
        registry,
      ),
    ).resolves.toBeNull();
  });

  it("rejects symlinks that resolve outside the workspace", async () => {
    const { registry, root } = await createFixture();
    const outsideRoot = await fixtureRoot("html-writer-protocol-outside-");
    const outsideFile = path.join(outsideRoot, "outside.png");
    await writeFile(outsideFile, "outside");
    await symlink(outsideFile, path.join(root, "assets", "linked.png"));

    await expect(
      resolveHtmlWriterProtocolUrl("html-writer://asset/assets/linked.png", registry),
    ).resolves.toBeNull();
    await expect(
      resolveHtmlWriterProtocolUrl(
        "html-writer://document/assets/linked.png?cache=1",
        registry,
      ),
    ).resolves.toBeNull();
  });
});

describe("registerHtmlWriterProtocol", () => {
  it("registers a GET-only handler with defensive response headers", async () => {
    const { registry, sessionId } = await createFixture();
    let handler: ProtocolRequestHandler | undefined;
    const protocol = {
      handle: async (scheme: string, registeredHandler: ProtocolRequestHandler) => {
        expect(scheme).toBe("html-writer");
        handler = registeredHandler;
      },
    };

    await registerHtmlWriterProtocol(protocol, registry);
    expect(handler).toBeDefined();

    const response = await handler!(
      new Request("html-writer://asset/assets/document.css"),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(response.headers.get("accept-ranges")).toBe("none");
    expect(await response.text()).toBe("body { color: black; }");

    const documentResponse = await handler!(
      new Request(`html-writer://document/${sessionId}/pages/guide.html`),
    );
    expect(documentResponse.status).toBe(200);
    expect(await documentResponse.text()).toContain('data-hw-island="hw-guide"');

    const postResponse = await handler!(
      new Request("html-writer://asset/assets/document.css", { method: "POST" }),
    );
    expect(postResponse.status).toBe(405);
  });

  it.each([
    ["bytes=2-5", "bytes 2-5/10", "2345"],
    ["bytes=7-", "bytes 7-9/10", "789"],
    ["bytes=-3", "bytes 7-9/10", "789"],
    ["bytes=4-4", "bytes 4-4/10", "4"],
    ["bytes=0-999", "bytes 0-9/10", "0123456789"],
  ])(
    "serves one local media byte range: %s",
    async (range, contentRange, expectedBody) => {
      const { registry } = await createFixture();
      let handler: ProtocolRequestHandler | undefined;
      await registerHtmlWriterProtocol(
        {
          handle: (_scheme, registeredHandler) => {
            handler = registeredHandler;
          },
        },
        registry,
      );

      const response = await handler!(
        new Request("html-writer://document/assets/demo.mp4?cache=1#clip", {
          headers: { Range: range },
        }),
      );

      expect(response.status).toBe(206);
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect(response.headers.get("content-range")).toBe(contentRange);
      expect(response.headers.get("content-length")).toBe(
        String(expectedBody.length),
      );
      expect(response.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-type")).toBe("video/mp4");
      expect(await response.text()).toBe(expectedBody);
    },
  );

  it("serves byte ranges for local audio", async () => {
    const { registry } = await createFixture();
    let handler: ProtocolRequestHandler | undefined;
    await registerHtmlWriterProtocol(
      {
        handle: (_scheme, registeredHandler) => {
          handler = registeredHandler;
        },
      },
      registry,
    );

    const response = await handler!(
      new Request("html-writer://asset/assets/interview.mp3", {
        headers: { Range: "bytes=1-2" },
      }),
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(response.headers.get("content-range")).toBe("bytes 1-2/10");
    expect(await response.text()).toBe("bc");
  });

  it.each([
    "bytes=10-11",
    "bytes=5-4",
    "bytes=-0",
    "items=0-1",
    "bytes=0-1,3-4",
    "bytes=one-two",
    "bytes=9007199254740992-",
  ])("rejects an invalid or multiple media range safely: %s", async (range) => {
    const { registry } = await createFixture();
    let handler: ProtocolRequestHandler | undefined;
    await registerHtmlWriterProtocol(
      {
        handle: (_scheme, registeredHandler) => {
          handler = registeredHandler;
        },
      },
      registry,
    );

    const response = await handler!(
      new Request("html-writer://asset/assets/demo.mp4", {
        headers: { Range: range },
      }),
    );

    expect(response.status).toBe(416);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-range")).toBe("bytes */10");
    expect(await response.text()).toBe("Range not satisfiable");
  });

  it("advertises media ranges while continuing to reject ranges for non-media", async () => {
    const { registry } = await createFixture();
    let handler: ProtocolRequestHandler | undefined;
    await registerHtmlWriterProtocol(
      {
        handle: (_scheme, registeredHandler) => {
          handler = registeredHandler;
        },
      },
      registry,
    );

    const mediaResponse = await handler!(
      new Request("html-writer://asset/assets/demo.mp4"),
    );
    expect(mediaResponse.status).toBe(200);
    expect(mediaResponse.headers.get("accept-ranges")).toBe("bytes");

    const rangeResponse = await handler!(
      new Request("html-writer://asset/assets/document.css", {
        headers: { Range: "bytes=0-10" },
      }),
    );
    expect(rangeResponse.status).toBe(416);
    expect(rangeResponse.headers.get("accept-ranges")).toBe("none");
    expect(rangeResponse.headers.get("content-range")).toBe("bytes */*");
  });

  it("returns a generic not-found response without exposing filesystem paths", async () => {
    const { registry, root } = await createFixture();
    let handler: ProtocolRequestHandler | undefined;
    await registerHtmlWriterProtocol(
      {
        handle: (_scheme, registeredHandler) => {
          handler = registeredHandler;
        },
      },
      registry,
    );

    const response = await handler!(
      new Request("html-writer://asset/assets/missing.png"),
    );
    const body = await response.text();
    expect(response.status).toBe(404);
    expect(body).toBe("Not found");
    expect(body).not.toContain(root);
  });
});
