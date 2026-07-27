/**
 * A deliberately small, fail-closed CSS reference scanner.
 *
 * Template CSS is not executed by HTML Writer, but it is copied into generated
 * documents and its local references are rewritten.  Using one scanner for
 * validation and rewriting keeps those two operations from disagreeing about
 * comments, whitespace, imports, or url() values.
 *
 * This is not a general CSS parser. Unsupported or ambiguous syntax is rejected
 * instead of being passed through.
 */

export class CssScanError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message} (at CSS offset ${offset})`);
    this.name = "CssScanError";
    this.offset = offset;
  }
}

export interface CssUrlReference {
  kind: "url";
  /** Exact half-open span of the complete url(...) expression. */
  start: number;
  end: number;
  value: string;
}

export interface CssImportReference {
  kind: "import";
  /** Exact half-open span of the complete @import rule, including semicolon. */
  start: number;
  end: number;
  value: string;
  /**
   * Comment-free media query used when an import is inlined into @media.
   * Empty means the import applies to all media.
   */
  media: string;
  /** Original media-query spelling, excluding surrounding whitespace. */
  mediaRaw: string;
}

export interface CssScanResult {
  imports: CssImportReference[];
  /** url() references outside @import rules. */
  urls: CssUrlReference[];
}

export interface CssReplacement {
  start: number;
  end: number;
  value: string;
}

export interface ScanCssOptions {
  allowImports?: boolean;
}

const UNSAFE_RAW_SYNTAX =
  /{{|}}|{%|%}|<%|%>|\$\{|<\?|<!--#|<\/style\b|expression\s*\(|(?:-moz-binding|behavior)\s*:/i;
const IDENTIFIER_CHARACTER = /[A-Za-z0-9_-]/;
const WHITESPACE = /[\t\n\f\r ]/;

function fail(message: string, offset: number): never {
  throw new CssScanError(message, offset);
}

function isIdentifierCharacter(value: string | undefined): boolean {
  return value !== undefined && IDENTIFIER_CHARACTER.test(value);
}

function isWhitespace(value: string | undefined): boolean {
  return value !== undefined && WHITESPACE.test(value);
}

function commentEnd(css: string, start: number): number {
  const end = css.indexOf("*/", start + 2);
  if (end === -1) {
    fail("CSS contains an unterminated comment", start);
  }
  return end + 2;
}

function skipTrivia(css: string, initial: number): number {
  let cursor = initial;
  while (cursor < css.length) {
    if (isWhitespace(css[cursor])) {
      cursor += 1;
      continue;
    }
    if (css.startsWith("/*", cursor)) {
      cursor = commentEnd(css, cursor);
      continue;
    }
    break;
  }
  return cursor;
}

function stringEnd(css: string, start: number): number {
  const quote = css[start];
  if (quote !== '"' && quote !== "'") {
    fail("Internal CSS string scanner error", start);
  }
  let cursor = start + 1;
  while (cursor < css.length) {
    const value = css[cursor];
    if (value === quote) {
      return cursor + 1;
    }
    if (value === "\n" || value === "\r" || value === "\f") {
      fail("CSS contains an unterminated string", start);
    }
    cursor += 1;
  }
  fail("CSS contains an unterminated string", start);
}

function removeComments(value: string, sourceOffset: number): string {
  let cursor = 0;
  let output = "";
  while (cursor < value.length) {
    if (value.startsWith("/*", cursor)) {
      const end = value.indexOf("*/", cursor + 2);
      if (end === -1) {
        fail("CSS contains an unterminated comment", sourceOffset + cursor);
      }
      output += " ";
      cursor = end + 2;
      continue;
    }
    if (value[cursor] === '"' || value[cursor] === "'") {
      const end = stringEnd(value, cursor);
      output += value.slice(cursor, end);
      cursor = end;
      continue;
    }
    output += value[cursor];
    cursor += 1;
  }
  return output;
}

interface ParsedUrl {
  end: number;
  value: string;
}

function parseUrl(css: string, start: number, openParenthesis: number): ParsedUrl {
  let cursor = skipTrivia(css, openParenthesis + 1);
  if (cursor >= css.length) {
    fail("CSS contains an unterminated url()", start);
  }

  let value = "";
  if (css[cursor] === '"' || css[cursor] === "'") {
    const valueStart = cursor + 1;
    const end = stringEnd(css, cursor);
    value = css.slice(valueStart, end - 1);
    cursor = skipTrivia(css, end);
    if (css[cursor] !== ")") {
      fail("Quoted CSS url() must end after its closing quote", cursor);
    }
    return { end: cursor + 1, value };
  }

  const valueStart = cursor;
  let meaningfulEnd = cursor;
  let sawTrailingTrivia = false;
  while (cursor < css.length) {
    if (css[cursor] === ")") {
      value = css.slice(valueStart, meaningfulEnd).trim();
      return { end: cursor + 1, value };
    }
    if (css.startsWith("/*", cursor)) {
      sawTrailingTrivia = true;
      cursor = commentEnd(css, cursor);
      continue;
    }
    const current = css[cursor];
    if (isWhitespace(current)) {
      sawTrailingTrivia = true;
      cursor += 1;
      continue;
    }
    if (
      sawTrailingTrivia ||
      current === '"' ||
      current === "'" ||
      current === "(" ||
      current === "{" ||
      current === "}"
    ) {
      fail("CSS contains an unsafe or malformed unquoted url()", cursor);
    }
    meaningfulEnd = cursor + 1;
    cursor += 1;
  }
  fail("CSS contains an unterminated url()", start);
}

function startsKeyword(css: string, start: number, keyword: string): boolean {
  if (css.slice(start, start + keyword.length).toLowerCase() !== keyword) {
    return false;
  }
  return (
    !isIdentifierCharacter(css[start - 1]) &&
    !isIdentifierCharacter(css[start + keyword.length])
  );
}

function urlOpenParenthesis(css: string, start: number): number | undefined {
  if (!startsKeyword(css, start, "url")) {
    return undefined;
  }
  const cursor = skipTrivia(css, start + 3);
  return css[cursor] === "(" ? cursor : undefined;
}

function parseImport(css: string, start: number): CssImportReference {
  let cursor = skipTrivia(css, start + "@import".length);
  let value: string;

  if (css[cursor] === '"' || css[cursor] === "'") {
    const valueStart = cursor + 1;
    const end = stringEnd(css, cursor);
    value = css.slice(valueStart, end - 1);
    cursor = end;
  } else {
    const openParenthesis = urlOpenParenthesis(css, cursor);
    if (openParenthesis === undefined) {
      fail("@import must use a quoted string or url()", cursor);
    }
    const parsed = parseUrl(css, cursor, openParenthesis);
    value = parsed.value;
    cursor = parsed.end;
  }

  const mediaStart = cursor;
  const delimiters: string[] = [];
  while (cursor < css.length) {
    if (css.startsWith("/*", cursor)) {
      cursor = commentEnd(css, cursor);
      continue;
    }
    if (css[cursor] === '"' || css[cursor] === "'") {
      cursor = stringEnd(css, cursor);
      continue;
    }
    const current = css[cursor]!;
    if (current === "(" || current === "[") {
      delimiters.push(current);
      cursor += 1;
      continue;
    }
    if (current === ")" || current === "]") {
      const expected = current === ")" ? "(" : "[";
      if (delimiters.pop() !== expected) {
        fail("@import contains mismatched media-query delimiters", cursor);
      }
      cursor += 1;
      continue;
    }
    if (current === "{" || current === "}") {
      fail("@import must end with a semicolon", cursor);
    }
    if (current === ";" && delimiters.length === 0) {
      const mediaRaw = css.slice(mediaStart, cursor).trim();
      const media = removeComments(mediaRaw, mediaStart).trim();
      if (
        /(?:^|[\s,(])(?:layer(?:\s*\(|\b)|supports\s*\()/i.test(media)
      ) {
        fail("@import layer() and supports() modifiers are not supported", mediaStart);
      }
      if (media.includes("@")) {
        fail("@import contains an unsupported modifier", mediaStart);
      }
      return {
        kind: "import",
        start,
        end: cursor + 1,
        value,
        media,
        mediaRaw,
      };
    }
    cursor += 1;
  }
  fail("@import must end with a semicolon", start);
}

function assertSafeRawSyntax(css: string): void {
  const unsafe = UNSAFE_RAW_SYNTAX.exec(css);
  if (unsafe) {
    fail("CSS contains executable, helper, or style-breaking syntax", unsafe.index);
  }
  const escape = css.indexOf("\\");
  if (escape !== -1) {
    // CSS escapes make keywords and URL tokens ambiguous without a full CSS
    // tokenizer. Template packs intentionally reject them.
    fail("CSS escapes are not supported in template CSS", escape);
  }
  const nul = css.indexOf("\0");
  if (nul !== -1) {
    fail("CSS contains a NUL character", nul);
  }
}

export function scanCss(
  css: string,
  options: ScanCssOptions = {},
): CssScanResult {
  assertSafeRawSyntax(css);
  const imports: CssImportReference[] = [];
  const urls: CssUrlReference[] = [];
  const delimiters: string[] = [];
  let cursor = 0;

  while (cursor < css.length) {
    if (css.startsWith("/*", cursor)) {
      cursor = commentEnd(css, cursor);
      continue;
    }
    if (css[cursor] === '"' || css[cursor] === "'") {
      cursor = stringEnd(css, cursor);
      continue;
    }
    if (startsKeyword(css, cursor + 1, "import") && css[cursor] === "@") {
      if (options.allowImports === false) {
        fail("@import is not allowed in inline CSS", cursor);
      }
      if (delimiters.length > 0) {
        fail("@import is only allowed at the top level", cursor);
      }
      const imported = parseImport(css, cursor);
      imports.push(imported);
      cursor = imported.end;
      continue;
    }

    for (const functionName of ["image-set", "-webkit-image-set"]) {
      if (
        startsKeyword(css, cursor, functionName) &&
        css[skipTrivia(css, cursor + functionName.length)] === "("
      ) {
        fail(
          "CSS image-set() is not supported in portable template packs; use url() instead",
          cursor,
        );
      }
    }

    const openParenthesis = urlOpenParenthesis(css, cursor);
    if (openParenthesis !== undefined) {
      const parsed = parseUrl(css, cursor, openParenthesis);
      urls.push({
        kind: "url",
        start: cursor,
        end: parsed.end,
        value: parsed.value,
      });
      cursor = parsed.end;
      continue;
    }

    const current = css[cursor]!;
    if (current === "{" || current === "(" || current === "[") {
      delimiters.push(current);
    } else if (current === "}" || current === ")" || current === "]") {
      const expected = current === "}" ? "{" : current === ")" ? "(" : "[";
      if (delimiters.pop() !== expected) {
        fail("CSS contains mismatched delimiters", cursor);
      }
    }
    cursor += 1;
  }

  if (delimiters.length > 0) {
    fail("CSS contains an unterminated block or function", css.length);
  }
  return { imports, urls };
}

export function applyCssReplacements(
  css: string,
  replacements: readonly CssReplacement[],
): string {
  const ordered = [...replacements].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  let cursor = 0;
  let output = "";
  for (const replacement of ordered) {
    if (
      replacement.start < cursor ||
      replacement.end < replacement.start ||
      replacement.end > css.length
    ) {
      throw new Error("CSS replacements overlap or contain an invalid span.");
    }
    output += css.slice(cursor, replacement.start);
    output += replacement.value;
    cursor = replacement.end;
  }
  return output + css.slice(cursor);
}
