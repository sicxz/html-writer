import { afterEach, describe, expect, it, vi } from "vitest";

import type { DocumentOpenResult, HtmlWriterApi } from "../src/shared/contracts";

const listeners = new Map<string, (...args: unknown[]) => void>();
const exposeInMainWorld = vi.fn();
const ipcRenderer = {
  invoke: vi.fn(),
  send: vi.fn(),
  on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
    listeners.set(channel, listener);
  }),
  removeListener: vi.fn((channel: string) => {
    listeners.delete(channel);
  }),
};

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld },
  ipcRenderer,
}));

afterEach(() => {
  listeners.clear();
  exposeInMainWorld.mockClear();
  ipcRenderer.invoke.mockClear();
  ipcRenderer.send.mockClear();
  ipcRenderer.on.mockClear();
  ipcRenderer.removeListener.mockClear();
  vi.resetModules();
});

describe("trusted shell preload API", () => {
  it("delivers main-driven document-open events and supports unsubscription", async () => {
    await import("../src/preload");
    const api = exposeInMainWorld.mock.calls.find(
      ([name]) => name === "htmlWriter",
    )?.[1] as HtmlWriterApi | undefined;
    expect(api).toBeDefined();

    const opened: DocumentOpenResult = {
      document: {
        id: "document-123",
        name: "copy.html",
        relativePath: "copy.html",
        directory: ".",
        depth: 0,
        selected: true,
        state: "saved",
      },
      revision: { hash: "a".repeat(64), mtimeMs: 1, size: 10 },
      mode: "edit",
      scriptCount: 0,
      blockedAssetCount: 0,
      viewAttached: true,
    };
    const listener = vi.fn();
    const unsubscribe = api!.onDocumentOpened(listener);
    const eventListener = listeners.get("document:opened");
    expect(eventListener).toBeTypeOf("function");

    eventListener!({}, opened);
    expect(listener).toHaveBeenCalledExactlyOnceWith(opened);
    unsubscribe();
    expect(ipcRenderer.removeListener).toHaveBeenCalledOnce();
    expect(listeners.has("document:opened")).toBe(false);
  });

  it("delivers document-boundary focus requests to the shell", async () => {
    await import("../src/preload");
    const api = exposeInMainWorld.mock.calls.find(
      ([name]) => name === "htmlWriter",
    )?.[1] as HtmlWriterApi | undefined;
    const listener = vi.fn();
    const unsubscribe = api!.onEditorFocusBoundary(listener);
    const eventListener = listeners.get("editor:focus-boundary");

    expect(eventListener).toBeTypeOf("function");
    eventListener!({}, "backward");
    expect(listener).toHaveBeenCalledExactlyOnceWith("backward");
    unsubscribe();
    expect(listeners.has("editor:focus-boundary")).toBe(false);
  });
});
