import { describe, expect, it } from "vitest";

import {
  CssScanError,
  applyCssReplacements,
  scanCss,
} from "../src/main/css-references";

describe("shared CSS reference scanner", () => {
  it("parses quoted and unquoted URLs while ignoring comments and strings", () => {
    const css = `/* url("ignored.png") */
.a {
  content: "url('also-ignored.png')";
  background: URL( "paper one.png" );
  mask: url(icons/mask.png#shape);
}`;

    const scanned = scanCss(css);

    expect(scanned.imports).toEqual([]);
    expect(scanned.urls.map(({ value }) => value)).toEqual([
      "paper one.png",
      "icons/mask.png#shape",
    ]);
    expect(scanned.urls.map(({ start, end }) => css.slice(start, end))).toEqual([
      'URL( "paper one.png" )',
      "url(icons/mask.png#shape)",
    ]);
  });

  it("parses import comments, url form, media queries, and exact rule spans", () => {
    const css =
      '/* lead */ @IMPORT /* a */ url( /* b */ "./nested.css" /* c */ ) /* d */ screen and (min-width: 40rem) ; .x{}';

    const scanned = scanCss(css);

    expect(scanned.imports).toHaveLength(1);
    expect(scanned.imports[0]).toMatchObject({
      value: "./nested.css",
      media: "screen and (min-width: 40rem)",
    });
    expect(
      css.slice(scanned.imports[0]!.start, scanned.imports[0]!.end),
    ).toBe(
      '@IMPORT /* a */ url( /* b */ "./nested.css" /* c */ ) /* d */ screen and (min-width: 40rem) ;',
    );
    expect(scanned.urls).toEqual([]);
  });

  it("never treats commented imports as active references", () => {
    const css =
      '/* @import "./missing.css"; url("./also-missing.png") */ body { color: black; }';

    expect(scanCss(css)).toEqual({ imports: [], urls: [] });
  });

  it("applies non-overlapping exact-span rewrites deterministically", () => {
    const css =
      '@import "./base.css" print; .x { background: url("./paper.png"); }';
    const scanned = scanCss(css);
    const rewritten = applyCssReplacements(css, [
      {
        start: scanned.urls[0]!.start,
        end: scanned.urls[0]!.end,
        value: 'url("assets/paper.png")',
      },
      {
        start: scanned.imports[0]!.start,
        end: scanned.imports[0]!.end,
        value: "@media print { .base {} }",
      },
    ]);

    expect(rewritten).toBe(
      '@media print { .base {} } .x { background: url("assets/paper.png"); }',
    );
  });

  it.each([
    '@import "./theme.css" layer(theme);',
    '@import url("./theme.css") /* gap */ supports(display: grid);',
    '@import "./theme.css" screen layer(theme);',
    '@import "./theme.css"',
    "@import url(;",
    '.x { background: url("unterminated.png"; }',
    ".x { background: url(one two.png); }",
    "/* unterminated",
  ])("rejects malformed or unsupported syntax: %s", (css) => {
    expect(() => scanCss(css)).toThrow(CssScanError);
  });

  it("can forbid imports for style attributes", () => {
    expect(() =>
      scanCss('@import "./theme.css"; color: black', {
        allowImports: false,
      }),
    ).toThrow(/not allowed in inline CSS/);
  });
});
