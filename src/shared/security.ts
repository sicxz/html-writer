/**
 * Small, side-effect-free security policies shared by the main process,
 * preloads, and conversion workers.
 *
 * Keep these checks conservative. A caller may normalize user-facing input
 * (for example by trimming it) before validation, but validation itself never
 * silently changes the value that will be used.
 */

const URL_SCHEME = /^([a-z][a-z\d+.-]*):/i;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_ABSOLUTE = /^[a-z]:[\\/]/i;
const WINDOWS_UNC = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/;
const MAX_PERCENT_DECODE_PASSES = 16;

export type RealPathResolver = (path: string) => Promise<string>;

interface CanonicalRealPath {
  flavor: 'posix' | 'windows';
  root: string;
  segments: string[];
}

function isStrictNonEmptyValue(value: string): boolean {
  return value.length > 0 && value === value.trim() && !CONTROL_CHARACTER.test(value);
}

function parseAbsoluteUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function hasNetworkPathPrefix(value: string): boolean {
  return value.startsWith('//') || value.startsWith('\\\\');
}

/**
 * Link policy used by the link editor and conversion sanitizers.
 *
 * Relative references intentionally include parent references. Whether a
 * local link resolves inside a workspace is enforced separately by the
 * root-confined protocol. Protocol-relative references are rejected because
 * they do not make their transport explicit.
 */
export function isSafeLinkHref(href: string): boolean {
  if (!isStrictNonEmptyValue(href) || hasNetworkPathPrefix(href)) {
    return false;
  }

  const scheme = URL_SCHEME.exec(href)?.[1]?.toLowerCase();
  if (!scheme) {
    return !href.includes('\\');
  }

  if (scheme === 'http' || scheme === 'https') {
    const parsed = parseAbsoluteUrl(href);
    return parsed !== null && parsed.protocol === `${scheme}:` && parsed.hostname.length > 0;
  }

  if (scheme === 'mailto' || scheme === 'tel') {
    return href.slice(href.indexOf(':') + 1).trim().length > 0;
  }

  return false;
}

/**
 * Passive remote resources may only use explicit HTTPS URLs and may not carry
 * URL credentials. This is suitable for remote images, styles, fonts, and
 * media loaded by a document view.
 */
export function isSafePassiveRemoteAssetUrl(value: string): boolean {
  if (!isStrictNonEmptyValue(value)) {
    return false;
  }

  const parsed = parseAbsoluteUrl(value);
  return (
    parsed !== null &&
    parsed.protocol === 'https:' &&
    parsed.hostname.length > 0 &&
    parsed.username.length === 0 &&
    parsed.password.length === 0
  );
}

function repeatedlyDecodePercentEncoding(value: string): string | null {
  let decoded = value;

  for (let pass = 0; pass < MAX_PERCENT_DECODE_PASSES; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }

    if (next === decoded) {
      return decoded;
    }

    decoded = next;
  }

  // Arbitrarily nested encoding is not useful for a local asset path. Failing
  // closed also prevents a traversal sequence from being hidden past a fixed
  // decoding depth.
  try {
    return decodeURIComponent(decoded) === decoded ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Returns true for a portable relative filesystem path with no traversal.
 *
 * Both slash styles are treated as separators so a path cannot be validated on
 * macOS and later become a traversal when a template is moved to Windows.
 * Percent encoding is decoded repeatedly to catch encoded and double-encoded
 * `..` segments.
 */
export function isSafeRelativePath(value: string): boolean {
  if (!isStrictNonEmptyValue(value)) {
    return false;
  }

  const decoded = repeatedlyDecodePercentEncoding(value);
  if (
    decoded === null ||
    !isStrictNonEmptyValue(decoded) ||
    URL_SCHEME.test(decoded) ||
    WINDOWS_DRIVE_ABSOLUTE.test(decoded) ||
    WINDOWS_UNC.test(decoded)
  ) {
    return false;
  }

  const portablePath = decoded.replaceAll('\\', '/');
  if (portablePath.startsWith('/')) {
    return false;
  }

  const segments = portablePath.split('/');
  if (segments.some((segment) => segment === '..')) {
    return false;
  }

  return segments.some((segment) => segment.length > 0 && segment !== '.');
}

/**
 * Image policy for conversion and template content: an image may be a safe,
 * contained relative reference or a credential-free HTTPS URL.
 */
export function isSafeImageSource(source: string): boolean {
  if (!isStrictNonEmptyValue(source) || hasNetworkPathPrefix(source)) {
    return false;
  }

  if (URL_SCHEME.test(source)) {
    return isSafePassiveRemoteAssetUrl(source);
  }

  const pathEnd = source.search(/[?#]/);
  const rawPath = pathEnd === -1 ? source : source.slice(0, pathEnd);
  const decodedPath = repeatedlyDecodePercentEncoding(rawPath);
  if (
    decodedPath === null ||
    decodedPath.length === 0 ||
    decodedPath.startsWith("/") ||
    decodedPath.includes("\\") ||
    CONTROL_CHARACTER.test(decodedPath) ||
    WINDOWS_DRIVE_ABSOLUTE.test(decodedPath) ||
    WINDOWS_UNC.test(decodedPath) ||
    URL_SCHEME.test(decodedPath)
  ) {
    return false;
  }
  // Parent segments are allowed here because the conversion coordinator
  // resolves the source against its document and then enforces a real-path
  // containment root. Template paths use the stricter isSafeRelativePath.
  return decodedPath.split("/").some((segment) => segment.length > 0);
}

function collapseSegments(rawSegments: string[]): string[] | null {
  const segments: string[] = [];

  for (const segment of rawSegments) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }

    if (segment === '..') {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }

    segments.push(segment);
  }

  return segments;
}

function canonicalizeWindowsRealPath(value: string): CanonicalRealPath | null {
  const driveMatch = /^([a-z]):[\\/](.*)$/i.exec(value);
  if (driveMatch) {
    const segments = collapseSegments((driveMatch[2] ?? '').split(/[\\/]+/));
    if (!segments) {
      return null;
    }

    return {
      flavor: 'windows',
      root: `${driveMatch[1]?.toLowerCase()}:`,
      segments: segments.map((segment) => segment.toLowerCase()),
    };
  }

  const uncMatch = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]+(.*))?$/.exec(value);
  if (!uncMatch) {
    return null;
  }

  const segments = collapseSegments((uncMatch[3] ?? '').split(/[\\/]+/));
  if (!segments) {
    return null;
  }

  return {
    flavor: 'windows',
    root: `//${uncMatch[1]?.toLowerCase()}/${uncMatch[2]?.toLowerCase()}`,
    segments: segments.map((segment) => segment.toLowerCase()),
  };
}

function canonicalizePosixRealPath(value: string): CanonicalRealPath | null {
  if (!value.startsWith('/')) {
    return null;
  }

  const segments = collapseSegments(value.split('/'));
  if (!segments) {
    return null;
  }

  return {
    flavor: 'posix',
    root: '/',
    segments,
  };
}

function canonicalizeRealPath(value: string): CanonicalRealPath | null {
  if (!isStrictNonEmptyValue(value)) {
    return null;
  }

  if (WINDOWS_DRIVE_ABSOLUTE.test(value) || WINDOWS_UNC.test(value)) {
    return canonicalizeWindowsRealPath(value);
  }

  return canonicalizePosixRealPath(value);
}

/**
 * Checks containment between canonical paths returned by a real-path resolver.
 *
 * Segment comparison avoids the classic `/workspace` versus
 * `/workspace-backup` prefix bug. Windows paths are compared
 * case-insensitively; POSIX paths retain their case semantics.
 */
export function isRealPathContained(rootRealPath: string, candidateRealPath: string): boolean {
  const root = canonicalizeRealPath(rootRealPath);
  const candidate = canonicalizeRealPath(candidateRealPath);

  if (!root || !candidate || root.flavor !== candidate.flavor || root.root !== candidate.root) {
    return false;
  }

  if (root.segments.length > candidate.segments.length) {
    return false;
  }

  return root.segments.every((segment, index) => candidate.segments[index] === segment);
}

/**
 * Resolves both sides before checking containment, so a symlink that lexically
 * appears to be inside the workspace cannot point outside it.
 *
 * Resolution errors fail closed. Callers doing a sensitive read or write
 * should resolve and validate again immediately before that operation to limit
 * symlink time-of-check/time-of-use races.
 */
export async function resolveContainedRealPath(
  rootPath: string,
  candidatePath: string,
  resolveRealPath: RealPathResolver,
): Promise<string | null> {
  try {
    const [rootRealPath, candidateRealPath] = await Promise.all([
      resolveRealPath(rootPath),
      resolveRealPath(candidatePath),
    ]);

    return isRealPathContained(rootRealPath, candidateRealPath) ? candidateRealPath : null;
  } catch {
    return null;
  }
}
