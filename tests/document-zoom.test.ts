import { describe, expect, it, vi } from "vitest";

import {
  applyDocumentZoom,
  DOCUMENT_ZOOM_FACTORS,
  loadAndLockVisualZoom,
  nextDocumentZoomFactor,
} from "../src/main/document-zoom";

describe("document-only zoom", () => {
  it("includes the review zoom levels and a bounded actual-size step", () => {
    expect(DOCUMENT_ZOOM_FACTORS).toEqual(
      expect.arrayContaining([1, 1.25, 1.5, 2]),
    );
    expect(DOCUMENT_ZOOM_FACTORS[0]).toBeGreaterThanOrEqual(0.5);
    expect(DOCUMENT_ZOOM_FACTORS.at(-1)).toBeLessThanOrEqual(3);
  });

  it.each([
    { current: 1, direction: "in" as const, expected: 1.1 },
    { current: 1.1, direction: "in" as const, expected: 1.25 },
    { current: 1.25, direction: "in" as const, expected: 1.5 },
    { current: 1.5, direction: "in" as const, expected: 1.75 },
    { current: 1.75, direction: "in" as const, expected: 2 },
    { current: 2, direction: "out" as const, expected: 1.75 },
    { current: 1.25, direction: "out" as const, expected: 1.1 },
  ])(
    "steps from $current $direction to $expected",
    ({ current, direction, expected }) => {
      expect(nextDocumentZoomFactor(current, direction)).toBe(expected);
    },
  );

  it("steps predictably from a non-preset factor", () => {
    expect(nextDocumentZoomFactor(1.2, "in")).toBe(1.25);
    expect(nextDocumentZoomFactor(1.2, "out")).toBe(1.1);
  });

  it("clamps at the supported endpoints and rejects invalid input", () => {
    expect(nextDocumentZoomFactor(0.5, "out")).toBe(0.5);
    expect(nextDocumentZoomFactor(3, "in")).toBe(3);
    expect(() => nextDocumentZoomFactor(Number.NaN, "in")).toThrow(
      /finite.*positive/i,
    );
    expect(() => nextDocumentZoomFactor(1, "sideways" as never)).toThrow(
      /direction/i,
    );
  });

  it("applies 125%, 150%, and 200% only to the supplied document view", () => {
    let documentFactor = 1.1;
    const setDocumentFactor = vi.fn((factor: number) => {
      documentFactor = factor;
    });
    const setShellFactor = vi.fn();
    const documentView = {
      getZoomFactor: () => documentFactor,
      setZoomFactor: setDocumentFactor,
    };
    const shell = {
      getZoomFactor: () => 1,
      setZoomFactor: setShellFactor,
    };

    expect(applyDocumentZoom(documentView, "in")).toBe(1.25);
    expect(applyDocumentZoom(documentView, "in")).toBe(1.5);
    expect(applyDocumentZoom(documentView, "reset")).toBe(1);
    documentFactor = 1.75;
    expect(applyDocumentZoom(documentView, "in")).toBe(2);

    expect(shell.getZoomFactor()).toBe(1);
    expect(documentFactor).toBe(2);
    expect(setDocumentFactor).toHaveBeenCalledTimes(4);
    expect(setShellFactor).not.toHaveBeenCalled();
  });

  it("loads content before locking visual zoom so first navigation cannot deadlock", async () => {
    const events: string[] = [];
    let finishLoading!: () => void;
    const loading = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    const target = {
      loadURL: vi.fn(async () => {
        events.push("load:start");
        await loading;
        events.push("load:complete");
      }),
      setVisualZoomLevelLimits: vi.fn(async () => {
        events.push("limits");
      }),
    };

    const navigation = loadAndLockVisualZoom(
      target,
      "html-writer-app://shell/index.html",
    );
    await Promise.resolve();
    expect(events).toEqual(["load:start"]);
    expect(target.setVisualZoomLevelLimits).not.toHaveBeenCalled();

    finishLoading();
    await navigation;

    expect(events).toEqual(["load:start", "load:complete", "limits"]);
    expect(target.loadURL).toHaveBeenCalledWith(
      "html-writer-app://shell/index.html",
    );
    expect(target.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 1);
  });
});
