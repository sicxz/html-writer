import { open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  isRealPathContained,
  isSafeRelativePath,
} from "../shared/security";

const PROTOCOL_SCHEME = "html-writer";
const BACKUP_DIRECTORY = ".html-writer-backups";
const OPAQUE_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const ENCODED_BYTE = /%[0-9a-f]{2}/i;
const MALFORMED_PERCENT = /%(?![0-9a-f]{2})/i;

const MIME_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".ico", "image/x-icon"],
  [".bmp", "image/bmp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".eot", "application/vnd.ms-fontobject"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".wav", "audio/wav"],
  [".oga", "audio/ogg"],
  [".ogg", "audio/ogg"],
  [".flac", "audio/flac"],
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".ogv", "video/ogg"],
  [".mov", "video/quicktime"],
]);

export interface HtmlWriterDocumentSession {
  workspaceRoot: string;
  documentRelativePath: string;
  documentHtml?: string;
}

type MaybePromise<T> = T | Promise<T>;

/**
 * The protocol owns no filesystem paths supplied by a renderer. Main-process
 * services map opaque session IDs and the active asset workspace to trusted
 * paths through this registry.
 */
export interface HtmlWriterProtocolRegistry {
  getDocumentSession(
    sessionId: string,
  ): MaybePromise<HtmlWriterDocumentSession | undefined>;
  getAssetWorkspaceRoot(): MaybePromise<string | undefined>;
}

export interface ResolvedProtocolResource {
  kind: "document" | "asset";
  filePath: string;
  mimeType: string;
  sessionId?: string;
  content?: string;
}

export type ProtocolRequestHandler = (
  request: Request,
) => Response | Promise<Response>;

export interface ProtocolHandleRegistrar {
  handle(
    scheme: string,
    handler: ProtocolRequestHandler,
  ): void | Promise<void>;
}

interface ParsedProtocolRoute {
  host: "document" | "asset";
  segments: string[];
}

interface ByteRange {
  start: number;
  end: number;
}

export interface DocumentContentSecurityPolicyOptions {
  allowRemotePassiveAssets?: boolean;
}

function joinPolicy(directives: readonly string[]): string {
  return `${directives.join("; ")};`;
}

/**
 * CSP for untrusted HTML documents. Inline styles remain available so existing
 * documents keep their appearance; scripts and all active embedding/navigation
 * capabilities remain disabled.
 */
export function buildDocumentContentSecurityPolicy({
  allowRemotePassiveAssets = true,
}: DocumentContentSecurityPolicyOptions = {}): string {
  const passiveSources = allowRemotePassiveAssets
    ? "'self' html-writer: https:"
    : "'self' html-writer:";

  return joinPolicy([
    "default-src 'none'",
    "script-src 'none'",
    "script-src-attr 'none'",
    `style-src ${passiveSources} 'unsafe-inline'`,
    `img-src ${passiveSources}`,
    `font-src ${passiveSources}`,
    `media-src ${passiveSources}`,
    "connect-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "navigate-to 'none'",
    "sandbox allow-same-origin",
  ]);
}

/**
 * CSP for the trusted application shell. Webpack's style loader needs inline
 * styles, but application scripts and every network-capable directive remain
 * local-only or disabled.
 */
export function buildAppContentSecurityPolicy(): string {
  return joinPolicy([
    "default-src 'self'",
    "script-src 'self'",
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'self'",
    "child-src 'none'",
    "worker-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ]);
}

/**
 * Maps only passive formats plus HTML documents. Scriptable formats such as
 * JavaScript, SVG, XML, XHTML, and PDF deliberately have no mapping.
 */
export function mimeTypeForProtocolPath(filePath: string): string | null {
  return MIME_TYPES.get(path.extname(filePath).toLowerCase()) ?? null;
}

function decodeStrictSegment(rawSegment: string): string | null {
  if (
    rawSegment.length === 0 ||
    MALFORMED_PERCENT.test(rawSegment) ||
    rawSegment.includes("\\")
  ) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }

  if (
    decoded.length === 0 ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    CONTROL_CHARACTER.test(decoded)
  ) {
    return null;
  }

  // A valid encoded byte after one decoding pass is ambiguous: it may become a
  // separator or dot segment on a later pass. Reject it rather than guessing
  // whether the percent characters were intended as a literal filename.
  if (ENCODED_BYTE.test(decoded)) {
    return null;
  }

  return decoded;
}

function parseProtocolRoute(rawUrl: string): ParsedProtocolRoute | null {
  const suffixIndex = rawUrl.search(/[?#]/);
  const lookupUrl =
    suffixIndex === -1 ? rawUrl : rawUrl.slice(0, suffixIndex);
  if (!lookupUrl.startsWith(`${PROTOCOL_SCHEME}://`)) {
    return null;
  }

  const match = /^html-writer:\/\/([^/]+)(\/.*)$/.exec(lookupUrl);
  if (!match) {
    return null;
  }

  const host = match[1];
  if (host !== "document" && host !== "asset") {
    return null;
  }

  const rawPath = match[2];
  if (!rawPath?.startsWith("/") || rawPath.startsWith("//")) {
    return null;
  }

  const rawSegments = rawPath.slice(1).split("/");
  const segments: string[] = [];
  for (const rawSegment of rawSegments) {
    const segment = decodeStrictSegment(rawSegment);
    if (!segment || segment === BACKUP_DIRECTORY) {
      return null;
    }
    segments.push(segment);
  }

  return segments.length > 0 ? { host, segments } : null;
}

async function resolveContainedFile(
  workspaceRoot: string,
  relativeSegments: readonly string[],
): Promise<string | null> {
  const relativePath = relativeSegments.join("/");
  if (!isSafeRelativePath(relativePath)) {
    return null;
  }

  try {
    const rootRealPath = await realpath(workspaceRoot);
    const candidatePath = path.resolve(rootRealPath, ...relativeSegments);
    const candidateRealPath = await realpath(candidatePath);
    if (!isRealPathContained(rootRealPath, candidateRealPath)) {
      return null;
    }

    const metadata = await stat(candidateRealPath);
    return metadata.isFile() ? candidateRealPath : null;
  } catch {
    return null;
  }
}

async function resolveMappedDocument(
  segments: readonly string[],
  registry: HtmlWriterProtocolRegistry,
): Promise<ResolvedProtocolResource | null> {
  const [sessionId, ...relativeSegments] = segments;

  let session: HtmlWriterDocumentSession | undefined;
  if (
    sessionId &&
    OPAQUE_SESSION_ID.test(sessionId) &&
    relativeSegments.length > 0
  ) {
    try {
      session = await registry.getDocumentSession(sessionId);
    } catch {
      return null;
    }
  }

  // A leading slash in document HTML resolves against the fixed `document`
  // host and drops the opaque session path. Route that shape through the
  // active workspace's passive-asset mapping. HTML remains disallowed there.
  if (!session) {
    return resolveMappedAsset(segments, registry);
  }
  if (!isSafeRelativePath(session.documentRelativePath)) {
    return null;
  }

  const [requestedPath, mappedPath] = await Promise.all([
    resolveContainedFile(session.workspaceRoot, relativeSegments),
    resolveContainedFile(
      session.workspaceRoot,
      session.documentRelativePath.split(/[\\/]/),
    ),
  ]);
  if (!requestedPath || !mappedPath) {
    return null;
  }

  const mimeType = mimeTypeForProtocolPath(requestedPath);
  if (requestedPath !== mappedPath) {
    if (!mimeType || mimeType.startsWith("text/html")) {
      return null;
    }
    return {
      kind: "asset",
      filePath: requestedPath,
      mimeType,
      sessionId,
    };
  }

  if (mimeType !== "text/html; charset=utf-8") {
    return null;
  }

  return {
    kind: "document",
    filePath: requestedPath,
    mimeType,
    sessionId,
    content: session.documentHtml,
  };
}

async function resolveMappedAsset(
  segments: readonly string[],
  registry: HtmlWriterProtocolRegistry,
): Promise<ResolvedProtocolResource | null> {
  let workspaceRoot: string | undefined;
  try {
    workspaceRoot = await registry.getAssetWorkspaceRoot();
  } catch {
    return null;
  }
  if (!workspaceRoot) {
    return null;
  }

  const filePath = await resolveContainedFile(workspaceRoot, segments);
  if (!filePath) {
    return null;
  }

  const mimeType = mimeTypeForProtocolPath(filePath);
  if (!mimeType || mimeType.startsWith("text/html")) {
    return null;
  }

  return {
    kind: "asset",
    filePath,
    mimeType,
  };
}

/**
 * Resolves a protocol URL without importing or launching Electron.
 *
 * Parsing happens on the raw URL before the WHATWG URL parser can normalize
 * dot segments. Filesystem real paths are then checked so symlinks cannot
 * escape the trusted workspace root.
 */
export async function resolveHtmlWriterProtocolUrl(
  rawUrl: string,
  registry: HtmlWriterProtocolRegistry,
): Promise<ResolvedProtocolResource | null> {
  const route = parseProtocolRoute(rawUrl);
  if (!route) {
    return null;
  }

  return route.host === "document"
    ? resolveMappedDocument(route.segments, registry)
    : resolveMappedAsset(route.segments, registry);
}

function plainResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

function contentSecurityPolicyFor(resource: ResolvedProtocolResource): string {
  if (resource.kind === "document") {
    return buildDocumentContentSecurityPolicy();
  }
  return "default-src 'none'; sandbox;";
}

function supportsByteRanges(resource: ResolvedProtocolResource): boolean {
  return (
    resource.kind === "asset" &&
    (resource.mimeType.startsWith("audio/") ||
      resource.mimeType.startsWith("video/"))
  );
}

function parseDecimalInteger(value: string): bigint | null {
  if (!/^\d+$/.test(value) || value.length > 128) {
    return null;
  }
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function parseSingleByteRange(
  rangeHeader: string,
  resourceSize: number,
): ByteRange | null {
  if (
    rangeHeader.length > 256 ||
    !Number.isSafeInteger(resourceSize) ||
    resourceSize <= 0
  ) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return null;
  }

  const rawStart = match[1]!;
  const rawEnd = match[2]!;
  if (rawStart.length === 0 && rawEnd.length === 0) {
    return null;
  }

  const size = BigInt(resourceSize);
  if (rawStart.length > 0) {
    const start = parseDecimalInteger(rawStart);
    if (start === null || start >= size) {
      return null;
    }

    let end = size - 1n;
    if (rawEnd.length > 0) {
      const requestedEnd = parseDecimalInteger(rawEnd);
      if (requestedEnd === null || requestedEnd < start) {
        return null;
      }
      if (requestedEnd < end) {
        end = requestedEnd;
      }
    }

    return { start: Number(start), end: Number(end) };
  }

  const suffixLength = parseDecimalInteger(rawEnd);
  if (suffixLength === null || suffixLength === 0n) {
    return null;
  }
  const start = suffixLength >= size ? 0n : size - suffixLength;
  return { start: Number(start), end: resourceSize - 1 };
}

function resourceResponse(
  resource: ResolvedProtocolResource,
  bytes: Uint8Array,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const responseBytes = Uint8Array.from(bytes);
  return new Response(responseBytes, {
    status,
    headers: {
      "Accept-Ranges": supportsByteRanges(resource) ? "bytes" : "none",
      "Cache-Control": "no-store",
      "Content-Length": String(bytes.byteLength),
      "Content-Security-Policy": contentSecurityPolicyFor(resource),
      "Content-Type": resource.mimeType,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

async function readFileRange(
  filePath: string,
  range: ByteRange,
): Promise<Uint8Array> {
  const length = range.end - range.start + 1;
  const bytes = Buffer.allocUnsafe(length);
  const handle = await open(filePath, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        length - offset,
        range.start + offset,
      );
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/**
 * Registers the Electron protocol adapter. Its structural interface keeps the
 * resolver and handler unit-testable without loading Electron in Node.
 */
export async function registerHtmlWriterProtocol(
  protocol: ProtocolHandleRegistrar,
  registry: HtmlWriterProtocolRegistry,
): Promise<void> {
  await protocol.handle(PROTOCOL_SCHEME, async (request) => {
    if (request.method !== "GET") {
      return plainResponse(405, "Method not allowed", { Allow: "GET" });
    }

    const resource = await resolveHtmlWriterProtocolUrl(request.url, registry);
    if (!resource) {
      return plainResponse(404, "Not found");
    }

    const rangeHeader = request.headers.get("range");
    if (rangeHeader !== null && !supportsByteRanges(resource)) {
      return plainResponse(416, "Range not satisfiable", {
        "Accept-Ranges": "none",
        "Content-Range": "bytes */*",
      });
    }

    try {
      if (rangeHeader !== null) {
        const metadata = await stat(resource.filePath);
        const range = parseSingleByteRange(rangeHeader, metadata.size);
        if (!range) {
          return plainResponse(416, "Range not satisfiable", {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${metadata.size}`,
          });
        }
        const rangedBytes = await readFileRange(resource.filePath, range);
        if (rangedBytes.byteLength !== range.end - range.start + 1) {
          return plainResponse(416, "Range not satisfiable", {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${metadata.size}`,
          });
        }
        return resourceResponse(resource, rangedBytes, 206, {
          "Content-Range": `bytes ${range.start}-${range.end}/${metadata.size}`,
        });
      }

      const bytes =
        resource.kind === "document" && resource.content !== undefined
          ? new TextEncoder().encode(resource.content)
          : await readFile(resource.filePath);

      return resourceResponse(resource, bytes);
    } catch {
      return plainResponse(404, "Not found");
    }
  });
}
