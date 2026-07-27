import { readFile } from "node:fs/promises";
import path from "node:path";

import { isRealPathContained } from "../shared/security";
import { buildAppContentSecurityPolicy } from "./protocol";

export const APP_PROTOCOL_SCHEME = "html-writer-app";
export const APP_SHELL_URL =
  `${APP_PROTOCOL_SCHEME}://renderer/main_window/index.html`;

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MIME_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
]);

export interface AppProtocolRegistrar {
  handle(
    scheme: string,
    handler: (request: Request) => Response | Promise<Response>,
  ): void | Promise<void>;
}

export interface ResolvedAppResource {
  filePath: string;
  mimeType: string;
}

export function resolveAppProtocolUrl(
  requestUrl: string,
  rendererRoot: string,
): ResolvedAppResource | undefined {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== `${APP_PROTOCOL_SCHEME}:` ||
    parsed.hostname !== "renderer" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search
  ) {
    return undefined;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return undefined;
  }
  if (
    !decodedPath.startsWith("/") ||
    decodedPath.includes("\0") ||
    decodedPath.includes("\\") ||
    decodedPath.includes("%")
  ) {
    return undefined;
  }
  const segments = decodedPath.slice(1).split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        !SAFE_SEGMENT.test(segment),
    )
  ) {
    return undefined;
  }

  const canonicalRoot = path.resolve(rendererRoot);
  const filePath = path.resolve(canonicalRoot, ...segments);
  if (!isRealPathContained(canonicalRoot, filePath)) {
    return undefined;
  }
  const mimeType = MIME_TYPES.get(path.extname(filePath).toLowerCase());
  return mimeType ? { filePath, mimeType } : undefined;
}

function plainResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function registerHtmlWriterAppProtocol(
  registrar: AppProtocolRegistrar,
  rendererRoot: string,
): Promise<void> {
  await registrar.handle(APP_PROTOCOL_SCHEME, async (request) => {
    if (request.method !== "GET") {
      return plainResponse(405, "Method not allowed");
    }
    const resource = resolveAppProtocolUrl(request.url, rendererRoot);
    if (!resource) {
      return plainResponse(404, "Not found");
    }
    try {
      const bytes = await readFile(resource.filePath);
      const headers: Record<string, string> = {
        "Cache-Control": "no-store",
        "Content-Length": bytes.byteLength.toString(),
        "Content-Type": resource.mimeType,
        "X-Content-Type-Options": "nosniff",
      };
      if (resource.mimeType.startsWith("text/html")) {
        headers["Content-Security-Policy"] = buildAppContentSecurityPolicy();
      }
      return new Response(new Uint8Array(bytes), { status: 200, headers });
    } catch {
      return plainResponse(404, "Not found");
    }
  });
}
