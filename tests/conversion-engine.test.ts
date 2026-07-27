import { describe, expect, it } from "vitest";

import {
  analyzeHtmlToMarkdown,
  analyzeMarkdownToHtml,
  convertHtmlToMarkdown,
  convertMarkdownToHtml,
} from "../src/main/conversion-engine";

describe("HTML to Markdown conversion", () => {
  it("selects a unique main, emits portable front matter, and preserves the supported GFM subset", () => {
    const result = analyzeHtmlToMarkdown(
      `<!doctype html>
      <html lang="en">
        <head>
          <title>Field Notes</title>
          <meta name="description" content="A portable brief">
          <meta name="author" content="Ada Lovelace">
          <style>.card { color: red }</style>
        </head>
        <body>
          <nav>Do not export this</nav>
          <main id="story" class="layout">
            <h1>Field Notes</h1>
            <p>Hello <strong>bold</strong>, <em>italic</em>, and <del>old</del>.
              <a href="https://example.com">Read more</a>.
            </p>
            <ul>
              <li><input type="checkbox" checked> Finished</li>
              <li><input type="checkbox"> Waiting</li>
            </ul>
            <blockquote><p>A useful quote.</p></blockquote>
            <pre><code class="language-ts">const answer = 42;</code></pre>
            <table>
              <thead><tr><th>Name</th><th>State</th></tr></thead>
              <tbody><tr><td>Alpha</td><td>Ready</td></tr></tbody>
            </table>
            <p><img src="images/chart.png" alt="Chart"></p>
          </main>
        </body>
      </html>`,
      { includeFrontMatter: true },
    );

    expect(result.selectedRoot?.tagName).toBe("main");
    expect(result.rootCandidates.some((candidate) => candidate.selector === "#story")).toBe(true);
    expect(result.content).toMatch(/^---\ntitle: "Field Notes"/m);
    expect(result.content).toContain('description: "A portable brief"');
    expect(result.content).not.toContain("# Field Notes");
    expect(result.content).toContain("**bold**");
    expect(result.content).toContain("*italic*");
    expect(result.content).toContain("~~old~~");
    expect(result.content).toContain("- [x] Finished");
    expect(result.content).toContain("- [ ] Waiting");
    expect(result.content).toContain("| Name");
    expect(result.content).toContain("```ts");
    expect(result.content).toContain("![Chart](images/chart.png)");
    expect(result.content).not.toContain("Do not export this");
    expect(result.content).not.toMatch(/<[^>]+>|class=|style=/);
    expect(result.assets).toContainEqual({
      kind: "content",
      source: "images/chart.png",
      status: "copy",
    });
    expect(result.findings.some((finding) => finding.code === "html-presentation-removed")).toBe(
      true,
    );
  });

  it("accepts a root id override and reports every intentionally lossy construct", () => {
    const result = convertHtmlToMarkdown(
      `<html><body>
        <main><p>Default main</p></main>
        <article id="export-me">
          <p><u>Underlined</u> text</p>
          <table>
            <tr><th rowspan="2">Complex</th><th>Value</th></tr>
            <tr><td><p>Nested block</p></td></tr>
          </table>
          <video src="media/demo.mp4"></video>
          <audio src="javascript:alert(1)"></audio>
        </article>
      </body></html>`,
      { contentRootId: "export-me" },
    );

    expect(result.selectedRoot?.selector).toBe("#export-me");
    expect(result.content).toContain("Underlined text");
    expect(result.content).not.toContain("Default main");
    expect(result.content).toContain("Complex");
    expect(result.content).toContain("[Video](media/demo.mp4)");
    expect(result.assets).toContainEqual({
      kind: "content",
      source: "media/demo.mp4",
      status: "copy",
    });
    expect(result.findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining([
        "underline-flattened",
        "complex-table-flattened",
        "unsafe-media-source",
      ]),
    );
    expect(result.content).not.toMatch(/<[^>]+>/);
  });

  it("fails analysis closed when an explicit content root does not exist", () => {
    const result = analyzeHtmlToMarkdown("<body><main><p>Text</p></main></body>", {
      contentRootSelector: "#missing",
    });

    expect(result.content).toBe("");
    expect(result.selectedRoot).toBeUndefined();
    expect(result.findings).toContainEqual(
      expect.objectContaining({ severity: "blocker", code: "content-root-not-found" }),
    );
  });

  it("offers only nonempty content containers as selectable roots", () => {
    const result = analyzeHtmlToMarkdown(`<body>
      <img id="hero" src="images/hero.png" alt="Hero">
      <meta id="metadata" name="description" content="Not content">
      <div id="empty"></div>
      <div id="story"><p>Eligible story content.</p></div>
    </body>`);

    expect(result.rootCandidates.map((candidate) => candidate.selector)).toEqual(
      expect.arrayContaining(["body", "#story"]),
    );
    expect(result.rootCandidates.map((candidate) => candidate.selector)).not.toEqual(
      expect.arrayContaining(["#hero", "#metadata", "#empty"]),
    );
  });

  it("reports every active or nonportable element that is dropped", () => {
    const result = analyzeHtmlToMarkdown(`<main>
      <p>Portable text</p>
      <button>Action label</button>
      <input value="lost">
      <select><option>Choice</option></select>
      <textarea>Draft</textarea>
      <noscript>Fallback</noscript>
      <math><mi>x</mi></math>
    </main>`);

    expect(result.content).toContain("Portable text");
    expect(result.content).not.toMatch(/Action label|lost|Choice|Draft|Fallback/);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "info",
        code: "html-presentation-removed",
      }),
    );
  });

  it("preserves standard rendered footnotes without exporting backlink chrome", () => {
    const result = analyzeHtmlToMarkdown(`<main>
      <p>Claim.<sup><a href="#user-content-fn-note" id="user-content-fnref-note" data-footnote-ref>1</a></sup></p>
      <section data-footnotes class="footnotes">
        <h2>Footnotes</h2>
        <ol>
          <li id="user-content-fn-note"><p>Supporting note.
            <a href="#user-content-fnref-note" data-footnote-backref>Back</a>
          </p></li>
        </ol>
      </section>
    </main>`);

    expect(result.content).toContain("Claim.[^note]");
    expect(result.content).toContain("[^note]: Supporting note.");
    expect(result.content).not.toContain("Back");
  });

  it("preserves meaningful whitespace inside inline code", () => {
    const result = analyzeHtmlToMarkdown(
      "<main><p>Run <code>a  b\tc</code> exactly.</p></main>",
    );

    expect(result.content).toContain("`a  b\tc`");
  });

  it.each([
    ["strong", "<strong>", "</strong>", "**word**"],
    ["emphasis", "<em>", "</em>", "*word*"],
    ["link", '<a href="https://example.com">', "</a>", "[word](https://example.com)"],
    ["strikethrough", "<del>", "</del>", "~~word~~"],
  ])(
    "preserves leading and trailing separators stored inside %s boundaries",
    (_label, openingTag, closingTag, markdown) => {
      const leading = analyzeHtmlToMarkdown(
        `<main><p>before${openingTag} word${closingTag}</p></main>`,
      );
      const trailing = analyzeHtmlToMarkdown(
        `<main><p>${openingTag}word ${closingTag}after</p></main>`,
      );
      const outer = analyzeHtmlToMarkdown(
        `<main><p> ${openingTag}word${closingTag} </p></main>`,
      );

      expect(leading.content).toBe(`before ${markdown}`);
      expect(trailing.content).toBe(`${markdown} after`);
      expect(outer.content).toBe(markdown);
    },
  );

  it("quotes every portable metadata scalar so its type round-trips through YAML", () => {
    const exported = analyzeHtmlToMarkdown(
      `<!doctype html><html lang="en"><head>
        <title>123</title>
        <meta name="description" content="A: B">
        <meta name="author" content="true">
        <meta name="date" content="2026-07-27">
      </head><body><main><p>Body</p></main></body></html>`,
      { includeFrontMatter: true },
    );
    const imported = analyzeMarkdownToHtml(exported.content, {
      filename: "fallback.md",
    });

    expect(exported.content).toContain('title: "123"');
    expect(exported.content).toContain('description: "A: B"');
    expect(exported.content).toContain('author: "true"');
    expect(imported.metadata).toMatchObject({
      title: "123",
      description: "A: B",
      author: "true",
      date: "2026-07-27",
      lang: "en",
    });
    expect(imported.findings).not.toContainEqual(
      expect.objectContaining({ severity: "blocker" }),
    );
  });
});

describe("Markdown to HTML conversion", () => {
  it("parses portable metadata, removes the duplicate title, assigns stable ids, and sanitizes output", () => {
    const result = analyzeMarkdownToHtml(
      `---
title: Field Notes
description: A portable brief
author: Ada Lovelace
lang: en
campaign: summer
---
# Field Notes

## First Step

Jump to [the first step](#first-step).

- [x] Finished
- [ ] Waiting

| Name | State |
| --- | --- |
| Alpha | Ready |

<script>alert("shown, not run")</script>

[Unsafe](javascript:alert(1))

![Local](images/chart.png)
![Remote](https://example.com/chart.png)
![Parent](../outside.png)
![Blocked](/absolute.png)
`,
      { filename: "fallback-name.md" },
    );

    expect(result.title).toBe("Field Notes");
    expect(result.titleHeadingId).toBe("hw-field-notes");
    expect(result.metadata).toMatchObject({
      title: "Field Notes",
      description: "A portable brief",
      author: "Ada Lovelace",
      lang: "en",
    });
    expect(result.content).not.toContain("<h1");
    expect(result.content).toContain('<h2 id="hw-first-step">First Step</h2>');
    expect(result.content).toContain('href="#hw-first-step"');
    expect(result.content).toContain('data-task-checked="true"');
    expect(result.content).toContain("☑");
    expect(result.content).toContain("<table>");
    expect(result.content).toContain("&lt;script>alert(\"shown, not run\")&lt;/script>");
    expect(result.content).not.toContain("javascript:");
    expect(result.content).toContain("../outside.png");
    expect(result.content).not.toContain("/absolute.png");
    expect(result.content).not.toMatch(/<script|<form|<iframe|on[a-z]+=/i);
    expect(result.findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining(["unknown-front-matter", "raw-html-escaped", "unsafe-link", "unsafe-image"]),
    );
    expect(result.assets).toEqual(
      expect.arrayContaining([
        { kind: "content", source: "images/chart.png", status: "copy" },
        { kind: "content", source: "../outside.png", status: "copy" },
        { kind: "remote", source: "https://example.com/chart.png", status: "reference" },
      ]),
    );
  });

  it("rewrites fragments targeting a duplicate title to the template title id", () => {
    const result = analyzeMarkdownToHtml(`# Field Notes

[Back to the title](#field-notes)

## Field Notes
`);

    expect(result.title).toBe("Field Notes");
    expect(result.titleHeadingId).toBe("hw-field-notes");
    expect(result.content).not.toContain("<h1");
    expect(result.content).toContain('href="#hw-field-notes"');
    expect(result.content).toContain('<h2 id="hw-field-notes-1">Field Notes</h2>');
  });

  it("uses the first H1 and then the filename as title fallbacks", () => {
    const withHeading = convertMarkdownToHtml("# A Heading\n\nBody", {
      filename: "ignored.md",
    });
    const withFilename = convertMarkdownToHtml("Body only", {
      filename: "release-notes.md",
    });

    expect(withHeading.title).toBe("A Heading");
    expect(withHeading.content).not.toContain("<h1");
    expect(withFilename.title).toBe("Release Notes");
    expect(withFilename.content).toBe("<p>Body only</p>");
  });

  it.each([
    ["duplicate keys", "---\ntitle: One\ntitle: Two\n---\nBody", "front-matter-invalid"],
    ["aliases", "---\ntitle: &name One\ndescription: *name\n---\nBody", "front-matter-invalid"],
    [
      "non-scalar portable values",
      "---\ntitle:\n  nested: value\n---\nBody",
      "front-matter-invalid-type",
    ],
  ])("reports hostile %s as a blocker", (_label, source, code) => {
    const result = analyzeMarkdownToHtml(source);

    expect(result.findings).toContainEqual(
      expect.objectContaining({ severity: "blocker", code }),
    );
  });

  it("is deterministic across repeated conversions", () => {
    const markdown = "## Same\n\n## Same\n\n[Second](#same-1)";
    const first = analyzeMarkdownToHtml(markdown);
    const second = analyzeMarkdownToHtml(markdown);

    expect(first).toEqual(second);
    expect(first.content).toContain('id="hw-same"');
    expect(first.content).toContain('id="hw-same-1"');
    expect(first.content).toContain('href="#hw-same-1"');
  });

  it("renders footnotes with intact, sanitized references and definitions", () => {
    const result = analyzeMarkdownToHtml("Claim.[^note]\n\n[^note]: Supporting note.");

    expect(result.content).toContain("data-footnote-ref");
    expect(result.content).toContain("data-footnotes");
    expect(result.content).toMatch(/id="user-content-fn-note"/);
    expect(result.content).toMatch(/href="#user-content-fn-note"/);
    expect(result.content).not.toMatch(/<script|<input|on[a-z]+=/i);
  });

  it("keeps Unicode heading ids and rewrites encoded fragment links", () => {
    const result = analyzeMarkdownToHtml(
      "## Café résumé\n\n[Jump](#Caf%C3%A9%20r%C3%A9sum%C3%A9)",
    );

    expect(result.content).toContain('id="hw-cafe-resume"');
    expect(result.content).toContain('href="#hw-cafe-resume"');
  });

  it("rewrites reference-style fragment links to generated heading ids", () => {
    const result = analyzeMarkdownToHtml(
      "## Target Section\n\n[Jump][target]\n\n[target]: #Target%20Section",
    );

    expect(result.content).toContain('id="hw-target-section"');
    expect(result.content).toContain('href="#hw-target-section"');
  });
});
