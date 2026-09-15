import { Buffer } from "node:buffer";

import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import {
  applyChangedSourceRanges,
  applyIslandPatches,
  buildDocumentModel,
  sanitizeIslandSubmission,
} from "../src/main/document-model";

function activeDeclarativeShadowRootModes(html: string): string[] {
  const modes: string[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = [parse(html)];

  while (pending.length > 0) {
    const node = pending.pop()!;
    if (
      "tagName" in node &&
      node.namespaceURI === "http://www.w3.org/1999/xhtml" &&
      node.tagName === "template"
    ) {
      const mode = node.attrs
        .find((attribute) => attribute.name === "shadowrootmode")
        ?.value.toLowerCase();
      if (mode === "open" || mode === "closed") {
        modes.push(mode);
      }
      if ("content" in node) {
        pending.push(...node.content.childNodes);
      }
    }
    if ("childNodes" in node) {
      pending.push(...node.childNodes);
    }
  }

  return modes;
}

describe("buildDocumentModel", () => {
  it("fails closed to read-only when the source is not valid UTF-8", () => {
    const bytes = Buffer.from([
      0x3c, 0x70, 0x3e, 0x66, 0x6f, 0x6f, 0xc3, 0x28, 0x3c, 0x2f, 0x70, 0x3e,
    ]);

    const model = buildDocumentModel(bytes);

    expect(model.readOnly).toBe(true);
    expect(model.readOnlyReason).toMatch(/UTF-8/i);
    expect(model.islands).toEqual([]);
    expect(model.instrumentedHtml).toBe(model.source);
  });

  it.each(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "td", "th", "blockquote"])(
    "source-maps a safe <%s> text island",
    (tagName) => {
      const content =
        tagName === "td" || tagName === "th"
          ? `<table><tbody><tr><${tagName}>Editable <strong>text</strong></${tagName}></tr></tbody></table>`
          : `<${tagName}>Editable <strong>text</strong></${tagName}>`;
      const model = buildDocumentModel(
        `<!doctype html><html><body>${content}</body></html>`,
      );

      expect(model.readOnly).toBe(false);
      expect(model.islands).toHaveLength(1);
      expect(model.islands[0]).toMatchObject({
        tagName,
        originalOuterHtml: `<${tagName}>Editable <strong>text</strong></${tagName}>`,
      });
      expect(model.islands[0]!.startOffset).toBeLessThan(model.islands[0]!.endOffset);
    },
  );

  it("source-maps visible text in a custom element", () => {
    const model = buildDocumentModel(
      "<!doctype html><html><body><author-note>Remember <em>this</em>.</author-note></body></html>",
    );

    expect(model.islands).toHaveLength(1);
    expect(model.islands[0]?.tagName).toBe("author-note");
  });

  it("keeps a safe inline custom descendant inside its surrounding prose island", () => {
    const model = buildDocumentModel(
      '<p>Remember <author-note data-tone="quiet">this</author-note> tomorrow.</p>',
    );

    expect(model.islands).toHaveLength(1);
    expect(model.islands[0]?.tagName).toBe("p");
    expect(model.instrumentedHtml).toMatch(
      /<author-note data-tone="quiet" data-hw-source-node="[^"]+">/,
    );
  });

  it("uses non-overlapping leaf islands when editable elements are nested", () => {
    const model = buildDocumentModel(
      "<blockquote><p>First</p><p>Second</p></blockquote><table><tr><td><p>Cell</p></td></tr></table>",
    );

    expect(model.islands.map((island) => island.originalOuterHtml)).toEqual([
      "<p>First</p>",
      "<p>Second</p>",
      "<p>Cell</p>",
    ]);
  });

  it.each(["ul", "ol"])(
    "maps a safe outer <%s> as one island, including nested list content",
    (tagName) => {
      const source =
        `<${tagName} class="steps"><li>First</li><li>Second` +
        `<ol><li>Nested</li></ol></li></${tagName}>`;
      const model = buildDocumentModel(source);

      expect(model.islands).toHaveLength(1);
      expect(model.islands[0]).toMatchObject({
        tagName,
        originalOuterHtml: source,
      });
      expect(model.instrumentedHtml).toMatch(
        new RegExp(`^<${tagName} class="steps" data-hw-island="[^"]+">`),
      );
      expect(model.instrumentedHtml.match(/data-hw-source-node=/g)).toHaveLength(4);
    },
  );

  it("excludes active, form-owned, foreign, and unsafe nested content", () => {
    const model = buildDocumentModel(`<!doctype html>
      <html><body>
        <p>Safe</p>
        <form><p>Form text</p></form>
        <button><author-note>Button text</author-note></button>
        <template><p>Template text</p></template>
        <svg><foreignObject><p>SVG text</p></foreignObject></svg>
        <p>Unsafe <iframe src="https://example.com"></iframe></p>
        <author-note>Unsafe <input value="x"></author-note>
        <script><p>Script text</p></script>
      </body></html>`);

    expect(model.islands.map((island) => island.originalOuterHtml)).toEqual(["<p>Safe</p>"]);
  });

  it("maps standalone visible editorial containers without splitting nested prose", () => {
    const model = buildDocumentModel(`<body>
      <div class="standalone">Standalone <span>copy</span></div>
      <figure><figcaption>Figure caption</figcaption></figure>
      <cite>Source title</cite>
      <span class="label">Loose label</span>
      <div><p>Nested paragraph</p><span>Not a second island</span></div>
    </body>`);

    expect(model.islands.map((island) => island.tagName)).toEqual([
      "div",
      "figcaption",
      "cite",
      "span",
      "p",
    ]);
  });

  it.each([
    ["img", '<img src="/hero.png" class="hero" title="Hero">'],
    [
      "picture",
      '<picture class="hero"><source media="(min-width: 40rem)" srcset="/wide.png"><img src="/hero.png"></picture>',
    ],
    [
      "audio",
      '<audio controls title="Listen"><source src="/clip.mp3" type="audio/mpeg">Fallback</audio>',
    ],
    [
      "video",
      '<video controls poster="/poster.png"><source src="/clip.mp4" type="video/mp4">Fallback</video>',
    ],
  ])(
    "keeps source-owned passive <%s> content locked inside an editable prose island",
    (tagName, mediaMarkup) => {
      const source = `<p>Hello ${mediaMarkup} world.</p>`;
      const model = buildDocumentModel(source);

      expect(model.islands).toHaveLength(1);
      expect(model.islands[0]?.tagName).toBe("p");
      const instrumentedTag = new RegExp(`<${tagName}\\b[^>]*>`).exec(
        model.instrumentedHtml,
      )?.[0];
      expect(instrumentedTag).toContain("data-hw-source-node=");
      expect(instrumentedTag).toContain('contenteditable="false"');
      expect(model.source).toBe(source);
    },
  );

  it("instruments islands deterministically without changing the source model", () => {
    const source = '<p class="lede">One</p>\n<p>Two</p>';
    const first = buildDocumentModel(source);
    const second = buildDocumentModel(source);

    expect(first.instrumentedHtml).toBe(second.instrumentedHtml);
    expect(first.islands.map(({ id }) => id)).toEqual(second.islands.map(({ id }) => id));
    expect(first.instrumentedHtml).toContain(
      `<p class="lede" data-hw-island="${first.islands[0]!.id}">One</p>`,
    );
    expect(first.instrumentedHtml).toContain(
      `<p data-hw-island="${first.islands[1]!.id}">Two</p>`,
    );
    expect(first.source).toBe(source);
    expect(first.source).not.toContain("data-hw-island");
  });

  it.each([
    [
      "unquoted open mode",
      "<div><template shadowrootmode=open><button>Hidden control</button></template></div>",
    ],
    [
      "mixed-case quoted closed mode",
      '<section><TEMPLATE ShAdOwRoOtMoDe = "CLOSED"><input value="Hidden"></TEMPLATE></section>',
    ],
    [
      "character-reference mode value",
      "<article><template shadowrootmode='op&#101;n'><p>Hidden copy</p></template></article>",
    ],
  ])(
    "fails closed and neutralizes declarative Shadow DOM for %s",
    (_description, source) => {
      const model = buildDocumentModel(source);

      expect(model.readOnly).toBe(true);
      expect(model.readOnlyReason).toMatch(/declarative Shadow DOM/i);
      expect(model.islands).toEqual([]);
      expect(model.source).toBe(source);
      expect(model.instrumentedHtml).not.toBe(source);
      expect(activeDeclarativeShadowRootModes(model.instrumentedHtml)).toEqual([]);
    },
  );

  it("neutralizes nested declarative shadow roots, including discarded duplicate attributes", () => {
    const source =
      '<div><template shadowrootmode=open SHADOWROOTMODE=closed data-shell="outer">' +
      '<section><template data-shell="inner" SHADOWROOTMODE="closed">' +
      "<button>Hidden control</button></template></section></template></div>";

    const model = buildDocumentModel(source);

    expect(model.readOnly).toBe(true);
    expect(model.readOnlyReason).toMatch(/declarative Shadow DOM/i);
    expect(model.source).toBe(source);
    expect(model.instrumentedHtml).toContain('<template data-shell="outer">');
    expect(model.instrumentedHtml).toContain('<template data-shell="inner">');
    expect(activeDeclarativeShadowRootModes(model.instrumentedHtml)).toEqual([]);
  });

  it("preserves the original UTF-8 bytes while neutralizing only the rendered copy", () => {
    const source =
      '\uFEFF<!doctype html><div><template shadowrootmode="open">Hidden</template></div>';
    const bytes = Buffer.from(source, "utf8");

    const model = buildDocumentModel(bytes);

    expect(model.readOnly).toBe(true);
    expect(Buffer.from(model.source, "utf8")).toEqual(bytes);
    expect(model.instrumentedHtml).not.toBe(model.source);
    expect(activeDeclarativeShadowRootModes(model.instrumentedHtml)).toEqual([]);
  });

  it("does not mistake comments, script data, or escaped visible text for Shadow DOM", () => {
    const source =
      '<script>const example = "<template shadowrootmode=open>";</script>' +
      "<!-- <template shadowrootmode=closed> -->" +
      "<p>&lt;template shadowrootmode='open'&gt; is documentation.</p>";

    const model = buildDocumentModel(source);

    expect(model.readOnly).toBe(false);
    expect(model.readOnlyReason).toBeUndefined();
    expect(model.islands).toHaveLength(1);
    expect(model.source).toBe(source);
    expect(model.instrumentedHtml).toContain(
      '<script>const example = "<template shadowrootmode=open>";</script>',
    );
    expect(model.instrumentedHtml).toContain(
      "<!-- <template shadowrootmode=closed> -->",
    );
    expect(activeDeclarativeShadowRootModes(model.instrumentedHtml)).toEqual([]);
  });

  it("leaves non-activating template attributes byte-for-byte unchanged", () => {
    const source =
      '<template shadowrootmode="manual" data-example="safe"><p>Inert</p></template>';

    const model = buildDocumentModel(source);

    expect(model.readOnly).toBe(false);
    expect(model.readOnlyReason).toBeUndefined();
    expect(model.islands).toEqual([]);
    expect(model.source).toBe(source);
    expect(model.instrumentedHtml).toBe(source);
    expect(activeDeclarativeShadowRootModes(model.instrumentedHtml)).toEqual([]);
  });
});

describe("sanitizeIslandSubmission", () => {
  it("keeps supported formatting and a safe href while stripping pasted attributes and embeds", () => {
    const source = '<p id="intro" class="lead">Original</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const submitted = `<p data-hw-island="${island.id}" class="pasted" style="color:red" onclick="alert(1)">
      Hello <strong class="loud">bold</strong> <em style="x">italic</em>
      <u onmouseover="x">underlined</u>
      <a href="https://example.com/path" target="_blank" onclick="x">safe link</a>
      <span class="pasted">plain span</span>
      <iframe src="https://example.com">embedded text</iframe>
      <script>alert(1)</script>
    </p>`;

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      '<p id="intro" class="lead">\n' +
        "      Hello <strong>bold</strong> <em>italic</em>\n" +
        "      <u>underlined</u>\n" +
        '      <a href="https://example.com/path">safe link</a>\n' +
        "      plain span\n" +
        "      \n" +
        "      \n" +
        "    </p>",
    );
    expect(patch.replacement).not.toMatch(/style=|onclick=|class="pasted"|iframe|script|target=/);
  });

  it("preserves matched descendant source markup while sanitizing renderer additions", () => {
    const source =
      `<p>Lead <span class='pill' style = "color:red" title="A &amp; B" data-kind='source'>` +
      `Old <author-note data-tone = 'quiet'>note</author-note></span> and ` +
      `<a  class='ref' target="_blank" rel=noopener title="Go" ` +
      `href = "/old?x=1&amp;y=2">old link</a>.</p>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;

    expect(model.instrumentedHtml).toMatch(/<span[^>]+data-hw-source-node=/);
    expect(model.instrumentedHtml).toMatch(/<author-note[^>]+data-hw-source-node=/);
    expect(model.instrumentedHtml).toMatch(/<a[^>]+data-hw-source-node=/);

    const submitted = model.instrumentedHtml
      .replace("<span ", `<span class="pasted" style="background:url(javascript:bad)" onclick="bad()" `)
      .replace("<author-note ", `<author-note class="pasted" onmouseover="bad()" `)
      .replace("<a  ", `<a style="color:expression(bad)" onclick="bad()" data-new="drop"  `)
      .replace(
        "Old ",
        `New <strong class="pasted" style="color:red" onclick="bad()">bold</strong> `,
      )
      .replace("note</author-note>", "updated note</author-note>")
      .replace('href = "/old?x=1&amp;y=2"', 'href="https://example.com/new"')
      .replace(
        ".</p>",
        ` <span class="pasted" style="color:red" onclick="bad()">fresh</span>.</p>`,
      );

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      `<p>Lead <span class='pill' style = "color:red" title="A &amp; B" data-kind='source'>` +
        `New <strong>bold</strong> <author-note data-tone = 'quiet'>updated note</author-note>` +
        `</span> and <a  class='ref' target="_blank" rel=noopener title="Go" ` +
        `href="https://example.com/new">old link</a> fresh.</p>`,
    );
    expect(patch.replacement).not.toMatch(
      /data-hw-source-node|class="pasted"|javascript:bad|expression\(|onclick|onmouseover|data-new/,
    );
  });

  it("keeps the original href when a matched link receives an unsafe replacement", () => {
    const source =
      '<p>Read <a class="source" target="_blank" href="/safe">the guide</a>.</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const submitted = model.instrumentedHtml
      .replace('href="/safe"', 'href="javascript:alert(1)"')
      .replace("<a ", '<a onclick="alert(1)" ');

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(source);
    expect(patch.replacement).not.toMatch(/javascript:|onclick/);
  });

  it("rejects an edit that loses a locked descendant source identity", () => {
    const model = buildDocumentModel(
      '<p>Before <span class="source"><author-note>locked</author-note></span> after</p>',
    );
    const island = model.islands[0]!;
    const submitted = model.instrumentedHtml.replace(
      /\sdata-hw-source-node="[^"]+"/,
      "",
    );

    expect(() => sanitizeIslandSubmission(model, island.id, submitted)).toThrow(
      /preserve|source identity/i,
    );
  });

  it("rejects moving a locked source node outside its original source parent", () => {
    const model = buildDocumentModel(
      `<p><span class="box">Before <author-note data-kind="source">locked</author-note>` +
        ` after</span> tail</p>`,
    );
    const island = model.islands[0]!;
    const originalCustomNode =
      /<author-note\b[^>]*>locked<\/author-note>/.exec(model.instrumentedHtml)?.[0];
    expect(originalCustomNode).toBeTruthy();
    const submitted = model.instrumentedHtml
      .replace(originalCustomNode!, "")
      .replace("</span>", `</span>${originalCustomNode}`);

    expect(() => sanitizeIslandSubmission(model, island.id, submitted)).toThrow(
      /parent|position|structure/i,
    );
  });

  it("rejects moving or reordering source-locked passive media", () => {
    const model = buildDocumentModel(
      `<p>Before <img src="/first.png"> middle <img src="/second.png"> after</p>`,
    );
    const island = model.islands[0]!;
    const mediaTags = [...model.instrumentedHtml.matchAll(/<img\b[^>]*>/g)].map(
      (match) => match[0],
    );
    expect(mediaTags).toHaveLength(2);

    const reordered = model.instrumentedHtml
      .replace(mediaTags[0]!, "__FIRST_MEDIA__")
      .replace(mediaTags[1]!, mediaTags[0]!)
      .replace("__FIRST_MEDIA__", mediaTags[1]!);
    expect(() => sanitizeIslandSubmission(model, island.id, reordered)).toThrow(
      /order|position|structure/i,
    );

    const movedToEnd = model.instrumentedHtml
      .replace(mediaTags[0]!, "")
      .replace(" after</p>", ` after${mediaTags[0]}</p>`);
    expect(() => sanitizeIslandSubmission(model, island.id, movedToEnd)).toThrow(
      /order|position|structure/i,
    );
  });

  it("rejects moving locked media across repeated identical text", () => {
    const model = buildDocumentModel(
      `<p>same <img src="/repeated.png"> same</p>`,
    );
    const island = model.islands[0]!;
    const mediaTag = /<img\b[^>]*>/.exec(model.instrumentedHtml)?.[0];
    expect(mediaTag).toBeTruthy();
    const withoutMedia = model.instrumentedHtml.replace(mediaTag!, "");

    const movedToBeginning = withoutMedia.replace(
      "same  same",
      `${mediaTag}same  same`,
    );
    expect(() =>
      sanitizeIslandSubmission(model, island.id, movedToBeginning),
    ).toThrow(/move|position|text/i);

    const movedToEnd = withoutMedia.replace(
      "same  same",
      `same  same${mediaTag}`,
    );
    expect(() => sanitizeIslandSubmission(model, island.id, movedToEnd)).toThrow(
      /move|position|text/i,
    );
  });

  it("rejects wrapping locked media in newly added formatting or links", () => {
    const model = buildDocumentModel(
      `<p>Before <span class="source"><img src="/hero.png"></span> after</p>`,
    );
    const island = model.islands[0]!;
    const mediaTag = /<img\b[^>]*>/.exec(model.instrumentedHtml)?.[0];
    expect(mediaTag).toBeTruthy();

    const directlyFormatted = model.instrumentedHtml.replace(
      mediaTag!,
      `<strong>${mediaTag}</strong>`,
    );
    expect(() =>
      sanitizeIslandSubmission(model, island.id, directlyFormatted),
    ).toThrow(/wrapped|identity|structure/i);

    const wrappedParent = model.instrumentedHtml
      .replace("<span ", '<a href="https://example.com"><span ')
      .replace("</span>", "</span></a>");
    expect(() =>
      sanitizeIslandSubmission(model, island.id, wrappedParent),
    ).toThrow(/wrapped|identity|structure/i);
  });

  it("allows inserting editable prose around source-locked descendants", () => {
    const source = `<p><span class="source">Locked label</span><img src="/hero.png"></p>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const submitted = model.instrumentedHtml
      .replace("<span ", "Before <span ")
      .replace("</span>", "</span> between ")
      .replace("</p>", " after</p>");

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      `<p>Before <span class="source">Locked label</span> between ` +
        `<img src="/hero.png"> after</p>`,
    );
  });

  it("preserves passive media byte-for-byte and drops newly injected media", () => {
    const source =
      `<p>Hello <picture class='hero' data-kind = "source"><source media="(min-width: 40rem)" ` +
      `srcset="/wide.png"><img src='/hero.png' class="image" style = "width:100%" ` +
      `title="Hero"></picture> and <audio controls data-track='source'><source ` +
      `src="/clip.mp3" type="audio/mpeg">Fallback</audio>.</p>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const submitted = model.instrumentedHtml
      .replace("Hello ", "Updated ")
      .replace("<picture ", '<picture class="pasted" onclick="bad()" ')
      .replace("<img ", '<img src="javascript:bad" class="pasted" onerror="bad()" ')
      .replace("<audio ", '<audio autoplay class="pasted" onplay="bad()" ')
      .replace("/wide.png", "javascript:changed")
      .replace(">Fallback</audio>", ">Changed fallback</audio>")
      .replace(
        ".</p>",
        `<img src="javascript:bad" onerror="bad()">` +
          `<video autoplay oncanplay="bad()"><source src="javascript:bad">Injected</video>.</p>`,
      );

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      `<p>Updated <picture class='hero' data-kind = "source"><source media="(min-width: 40rem)" ` +
        `srcset="/wide.png"><img src='/hero.png' class="image" style = "width:100%" ` +
        `title="Hero"></picture> and <audio controls data-track='source'><source ` +
        `src="/clip.mp3" type="audio/mpeg">Fallback</audio>.</p>`,
    );
    expect(patch.replacement).not.toMatch(
      /data-hw-source-node|contenteditable|javascript:bad|class="pasted"|onerror|onclick|onplay|oncanplay|autoplay/,
    );
  });

  it("removes unsafe hrefs without removing their readable text", () => {
    const model = buildDocumentModel("<p>Original</p>");
    const island = model.islands[0]!;

    const patch = sanitizeIslandSubmission(
      model,
      island.id,
      `<p data-hw-island="${island.id}"><a href="javascript:alert(1)">Read me</a></p>`,
    );

    expect(patch.replacement).toBe("<p>Read me</p>");
  });

  it("permits paragraph and heading changes while retaining locked source attributes", () => {
    const model = buildDocumentModel('<p class="title" data-user-value="kept">Title</p>');
    const island = model.islands[0]!;

    const patch = sanitizeIslandSubmission(
      model,
      island.id,
      `<h2 data-hw-island="${island.id}" class="changed">New title</h2>`,
    );

    expect(patch.replacement).toBe(
      '<h2 class="title" data-user-value="kept">New title</h2>',
    );
  });

  it("permits a prose island to become a bulleted or numbered list", () => {
    const model = buildDocumentModel('<p class="steps">First item</p>');
    const island = model.islands[0]!;

    const bulleted = sanitizeIslandSubmission(
      model,
      island.id,
      `<ul data-hw-island="${island.id}" class="pasted"><li>First item</li><li>Second item</li></ul>`,
    );

    expect(bulleted.replacement).toBe(
      '<ul class="steps"><li>First item</li><li>Second item</li></ul>',
    );
  });

  it.each([
    ["p", "ul"],
    ["h3", "ol"],
  ] as const)(
    "permits the editor's single-item <%s>-to-<%s> conversion around locked descendants",
    (originalTag, listTag) => {
      const source =
        `<${originalTag} class='title' data-root = "kept">Before ` +
        `<span class='pill' style = "color:red">Label ` +
        `<author-note data-tone = 'quiet'>note</author-note></span> ` +
        `<img src='/hero.png' class="hero" style = "width:100%"> after</${originalTag}>`;
      const model = buildDocumentModel(source);
      const island = model.islands[0]!;
      const contents = model.instrumentedHtml
        .replace(/^<[^>]+>/u, "")
        .replace(new RegExp(`</${originalTag}>$`, "u"), "")
        .replace("Before ", "Updated ");
      const submitted =
        `<${listTag} data-hw-island="${island.id}" class="pasted" onclick="bad()">` +
        `<li class="pasted" style="color:red" onclick="bad()">${contents}</li>` +
        `</${listTag}>`;

      const patch = sanitizeIslandSubmission(model, island.id, submitted);

      expect(patch.replacement).toBe(
        `<${listTag} class='title' data-root = "kept"><li>Updated ` +
          `<span class='pill' style = "color:red">Label ` +
          `<author-note data-tone = 'quiet'>note</author-note></span> ` +
          `<img src='/hero.png' class="hero" style = "width:100%"> after</li></${listTag}>`,
      );
      expect(patch.replacement).not.toMatch(
        /data-hw-|class="pasted"|onclick="bad\(\)"/u,
      );
    },
  );

  it("rejects multiple list-item wrappers around a converted block's source-owned nodes", () => {
    const source =
      '<p>Before <span class="source">locked</span> after</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const sourceSpan = /<span\b[^>]*>locked<\/span>/u.exec(
      model.instrumentedHtml,
    )?.[0];
    expect(sourceSpan).toBeTruthy();

    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        `<ul data-hw-island="${island.id}"><li>Before ${sourceSpan}</li>` +
          "<li>after</li></ul>",
      ),
    ).toThrow(/list-item wrapper|wrapped|identity|structure/i);

    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        `<ul data-hw-island="${island.id}">Before ${sourceSpan} after</ul>`,
      ),
    ).toThrow(/list-item wrapper/i);
  });

  it("rejects a nested generated wrapper around converted source-owned nodes", () => {
    const source =
      '<p>Before <span class="source">locked</span> after</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const contents = model.instrumentedHtml
      .replace(/^<[^>]+>/u, "")
      .replace(/<\/p>$/u, "");

    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        `<ol data-hw-island="${island.id}"><li><strong>${contents}</strong></li></ol>`,
      ),
    ).toThrow(/wrapped|identity|structure/i);
  });

  it("rejects reordered, duplicated, missing, or reparented source nodes in a converted list", () => {
    const source =
      `<p>First <span class="source">label <author-note data-kind="note">note</author-note></span>` +
      ` middle <img src="/hero.png" class="hero"> last</p>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const span = /<span\b[^>]*>.*<\/span>/u.exec(model.instrumentedHtml)?.[0];
    const custom = /<author-note\b[^>]*>note<\/author-note>/u.exec(
      model.instrumentedHtml,
    )?.[0];
    const image = /<img\b[^>]*>/u.exec(model.instrumentedHtml)?.[0];
    expect(span).toBeTruthy();
    expect(custom).toBeTruthy();
    expect(image).toBeTruthy();
    const list = (contents: string) =>
      `<ul data-hw-island="${island.id}"><li>${contents}</li></ul>`;

    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        list(`First ${image} middle ${span} last`),
      ),
    ).toThrow(/order|position|structure/i);

    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        list(`First ${span}${span} middle ${image} last`),
      ),
    ).toThrow(/duplicate|identity/i);

    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        list(`First ${span} middle last`),
      ),
    ).toThrow(/lost|preserve|identity/i);

    const spanWithoutCustom = span!.replace(custom!, "");
    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        list(`First ${spanWithoutCustom}${custom} middle ${image} last`),
      ),
    ).toThrow(/parent|position|structure/i);
  });

  it("sanitizes generated list-wrapper attributes and hostile added markup", () => {
    const source = '<p class="source-root">Keep <span class="source">this</span>.</p>';
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const span = /<span\b[^>]*>this<\/span>/u.exec(model.instrumentedHtml)?.[0];
    expect(span).toBeTruthy();

    const patch = sanitizeIslandSubmission(
      model,
      island.id,
      `<ul data-hw-island="${island.id}" class="pasted" style="color:red" onclick="bad()">` +
        `<li class="pasted" style="background:url(javascript:bad)" onclick="bad()">` +
        `<script>alert(1)</script>Keep ${span}` +
        `<a href="javascript:alert(1)" onmouseover="bad()"> readable</a>.</li></ul>`,
    );

    expect(patch.replacement).toBe(
      `<ul class="source-root"><li>Keep <span class="source">this</span> readable.</li></ul>`,
    );
    expect(patch.replacement).not.toMatch(
      /data-hw-|pasted|style=|on\w+=|script|javascript:/iu,
    );
  });

  it("captures added list items while preserving source-owned list markup", () => {
    const source =
      `<ul class='steps' data-list = "source"><li class="first" style='color:red'>First</li>` +
      `<li data-key="second">Second <span class='tag' title="kept">note</span>` +
      `<ol class="nested"><li data-key='nested'>Nested</li></ol></li></ul>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const submitted = model.instrumentedHtml
      .replace(
        '<li class="first"',
        '<li class="pasted" onclick="bad()" style="background:url(javascript:bad)" class="first"',
      )
      .replace(">First</li>", ">Updated first</li>")
      .replace(
        "</ul>",
        `<li class="pasted" style="color:red" onclick="bad()">Third ` +
          `<span class="pasted" onmouseover="bad()">fresh</span></li></ul>`,
      );

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      `<ul class='steps' data-list = "source"><li class="first" style='color:red'>Updated first</li>` +
        `<li data-key="second">Second <span class='tag' title="kept">note</span>` +
        `<ol class="nested"><li data-key='nested'>Nested</li></ol></li>` +
        `<li>Third fresh</li></ul>`,
    );
    expect(patch.replacement).not.toMatch(
      /data-hw-source-node|class="pasted"|javascript:bad|onclick|onmouseover/,
    );
  });

  it("preserves omitted list-item end tags while editing list text", () => {
    const source = `<ul class="compact"><li data-key="one">First<li data-key="two">Second</ul>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const submitted = model.instrumentedHtml.replace("First", "Updated first");

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      `<ul class="compact"><li data-key="one">Updated first<li data-key="two">Second</ul>`,
    );
  });

  it("treats a browser-cloned list-item identity as a sanitized new item", () => {
    const source = `<ul><li data-key="source">First</li></ul>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const listItemIdentity =
      /<li[^>]*data-hw-source-node="([^"]+)"/.exec(model.instrumentedHtml)?.[1];
    expect(listItemIdentity).toBeTruthy();
    const submitted = model.instrumentedHtml.replace(
      "</li></ul>",
      `</li><li data-hw-source-node="${listItemIdentity}" data-key="pasted" ` +
        `style="color:red" onclick="bad()">Second</li></ul>`,
    );

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      `<ul><li data-key="source">First</li><li>Second</li></ul>`,
    );
  });

  it("permits an unordered list root to become ordered without rewriting its source attributes", () => {
    const source = `<ul class='steps' data-list = "source"><li data-key="one">First</li></ul>`;
    const model = buildDocumentModel(source);
    const island = model.islands[0]!;
    const submitted = model.instrumentedHtml
      .replace(/^<ul/, "<ol")
      .replace(/<\/ul>$/, "</ol>");

    const patch = sanitizeIslandSubmission(model, island.id, submitted);

    expect(patch.replacement).toBe(
      `<ol class='steps' data-list = "source"><li data-key="one">First</li></ol>`,
    );
  });

  it("rejects a mismatched marker, incompatible root, or extra top-level content", () => {
    const model = buildDocumentModel("<li>Original</li>");
    const island = model.islands[0]!;

    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        '<li data-hw-island="another-island">Changed</li>',
      ),
    ).toThrow(/marker/i);
    expect(() =>
      sanitizeIslandSubmission(model, island.id, `<p data-hw-island="${island.id}">Changed</p>`),
    ).toThrow(/root/i);
    expect(() =>
      sanitizeIslandSubmission(
        model,
        island.id,
        `<li data-hw-island="${island.id}">Changed</li><p>Extra</p>`,
      ),
    ).toThrow(/single root/i);
  });
});

describe("applyChangedSourceRanges", () => {
  it("applies source ranges in descending order", () => {
    const source = "0123456789";

    const result = applyChangedSourceRanges(source, [
      {
        id: "early",
        startOffset: 1,
        endOffset: 3,
        expectedSource: "12",
        replacement: "EARLY",
      },
      {
        id: "late",
        startOffset: 7,
        endOffset: 9,
        expectedSource: "78",
        replacement: "LATE",
      },
    ]);

    expect(result).toBe("0EARLY3456LATE9");
  });

  it("rejects overlapping, duplicate, out-of-bounds, and stale source ranges", () => {
    const source = "abcdefghij";

    expect(() =>
      applyChangedSourceRanges(source, [
        { id: "a", startOffset: 1, endOffset: 5, expectedSource: "bcde", replacement: "A" },
        { id: "b", startOffset: 4, endOffset: 8, expectedSource: "efgh", replacement: "B" },
      ]),
    ).toThrow(/overlap/i);
    expect(() =>
      applyChangedSourceRanges(source, [
        { id: "a", startOffset: 1, endOffset: 2, expectedSource: "b", replacement: "A" },
        { id: "a", startOffset: 5, endOffset: 6, expectedSource: "f", replacement: "B" },
      ]),
    ).toThrow(/duplicate/i);
    expect(() =>
      applyChangedSourceRanges(source, [
        { id: "outside", startOffset: -1, endOffset: 2, expectedSource: "", replacement: "A" },
      ]),
    ).toThrow(/range/i);
    expect(() =>
      applyChangedSourceRanges(source, [
        { id: "stale", startOffset: 1, endOffset: 3, expectedSource: "WRONG", replacement: "A" },
      ]),
    ).toThrow(/mismatch/i);
  });
});

describe("applyIslandPatches", () => {
  it("changes multiple islands while every untouched source byte remains identical", () => {
    const source =
      '\uFEFF<!DOCTYPE html>\r\n<html lang="en">\r\n<head><style>.x{color:red}</style></head>\r\n' +
      '<body><!-- before --><p class="x">Café &amp; tea</p>\r\n' +
      '<div data-layout="locked"><p>Second</p></div><!-- after --></body></html>';
    const model = buildDocumentModel(Buffer.from(source, "utf8"));
    const [first, second] = model.islands;

    const result = applyIslandPatches(model, [
      {
        islandId: first!.id,
        html: `<p data-hw-island="${first!.id}">Café <strong>and cake</strong></p>`,
      },
      {
        islandId: second!.id,
        html: `<p data-hw-island="${second!.id}">Updated second</p>`,
      },
    ]);

    const firstStart = first!.startOffset;
    const firstEnd = first!.endOffset;
    const secondStart = second!.startOffset;
    const secondEnd = second!.endOffset;
    expect(result.slice(0, firstStart)).toBe(source.slice(0, firstStart));
    expect(result.slice(firstStart, result.indexOf("</p>", firstStart) + 4)).toBe(
      '<p class="x">Café <strong>and cake</strong></p>',
    );
    expect(result).toContain("<div data-layout=\"locked\"><p>Updated second</p></div>");
    expect(result.endsWith(source.slice(secondEnd))).toBe(true);
    expect(Buffer.from(result, "utf8").subarray(0, Buffer.byteLength(source.slice(0, firstStart)))).toEqual(
      Buffer.from(source.slice(0, firstStart), "utf8"),
    );
    expect(source.slice(firstEnd, secondStart)).toBe(
      result.slice(
        result.indexOf("</p>", firstStart) + 4,
        result.indexOf("<p>Updated second</p>"),
      ),
    );
  });

  it("rejects unknown and duplicate island patches and refuses a read-only model", () => {
    const model = buildDocumentModel("<p>One</p><p>Two</p>");
    const island = model.islands[0]!;

    expect(() =>
      applyIslandPatches(model, [{ islandId: "unknown", html: "<p>Changed</p>" }]),
    ).toThrow(/unknown island/i);
    expect(() =>
      applyIslandPatches(model, [
        { islandId: island.id, html: `<p data-hw-island="${island.id}">One</p>` },
        { islandId: island.id, html: `<p data-hw-island="${island.id}">Two</p>` },
      ]),
    ).toThrow(/duplicate|overlap/i);

    const readOnly = buildDocumentModel(Buffer.from([0xc3, 0x28]));
    expect(() => applyIslandPatches(readOnly, [])).toThrow(/read-only/i);
  });
});
