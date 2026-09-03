import { describe, expect, it } from "vitest";

import { findLiteralMatches } from "../src/shared/find-replace";

describe("findLiteralMatches", () => {
  it("finds every non-overlapping literal match", () => {
    expect(findLiteralMatches("one two one", "one", true)).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
    ]);
  });

  it("treats regular-expression punctuation as literal text", () => {
    expect(findLiteralMatches("a.b a+b a.b", "a.b", true)).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
    ]);
  });

  it("supports case-insensitive and case-sensitive search", () => {
    expect(findLiteralMatches("HTML html Html", "html", false)).toHaveLength(3);
    expect(findLiteralMatches("HTML html Html", "html", true)).toEqual([
      { start: 5, end: 9 },
    ]);
  });

  it("preserves UTF-16 offsets used by DOM Range", () => {
    expect(findLiteralMatches("A😀 café 😀", "😀", true)).toEqual([
      { start: 1, end: 3 },
      { start: 9, end: 11 },
    ]);
  });

  it("returns no matches for an empty query", () => {
    expect(findLiteralMatches("document", "", false)).toEqual([]);
  });

  it("does not report overlapping matches", () => {
    expect(findLiteralMatches("aaaa", "aa", true)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it("stops at the requested match limit", () => {
    expect(findLiteralMatches("x".repeat(20_000), "x", true, 10_000)).toHaveLength(
      10_000,
    );
  });
});
