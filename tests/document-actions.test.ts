import { describe, expect, it } from "vitest";

import {
  derivePrimarySaveAction,
  dispatchPrimarySaveAction,
  savedCopyStatusAfterRecentRefresh,
  shouldAcceptDocumentOpenEvent,
  shouldFallbackToPreview,
  shouldPresentDocumentOpenEvent,
} from "../src/shared/document-actions";
import type {
  DocumentOpenResult,
  DocumentState,
  WorkspaceSnapshot,
} from "../src/shared/contracts";

describe("primary document save action", () => {
  it.each([
    {
      label: "no document",
      open: false,
      state: "saved" as DocumentState,
      expected: {
        command: "save",
        label: "Save",
        title: "Save changes",
        disabled: true,
        emphasized: false,
      },
    },
    {
      label: "saved document",
      open: true,
      state: "saved" as DocumentState,
      expected: {
        command: "save",
        label: "Save",
        title: "Save changes",
        disabled: true,
        emphasized: false,
      },
    },
    {
      label: "dirty document",
      open: true,
      state: "dirty" as DocumentState,
      expected: {
        command: "save",
        label: "Save",
        title: "Save changes",
        disabled: false,
        emphasized: true,
      },
    },
    {
      label: "external conflict",
      open: true,
      state: "conflict" as DocumentState,
      expected: {
        command: "save-copy",
        label: "Save a Copy…",
        title: "Save your edits to a new HTML file",
        disabled: false,
        emphasized: true,
      },
    },
    {
      label: "save in progress",
      open: true,
      state: "saving" as DocumentState,
      expected: {
        command: "save",
        label: "Save",
        title: "Saving changes…",
        disabled: true,
        emphasized: false,
      },
    },
    {
      label: "read-only document",
      open: true,
      state: "read-only" as DocumentState,
      expected: {
        command: "save",
        label: "Save",
        title: "This document is read only",
        disabled: true,
        emphasized: false,
      },
    },
    {
      label: "missing document",
      open: true,
      state: "missing" as DocumentState,
      expected: {
        command: "save",
        label: "Save",
        title: "The source file is missing",
        disabled: true,
        emphasized: false,
      },
    },
  ])("derives $label", ({ open, state, expected }) => {
    expect(derivePrimarySaveAction(open, state)).toEqual(expected);
  });

  it("routes dirty saves in place and conflict saves to a copy", async () => {
    const calls: string[] = [];
    const actions = {
      save: async () => {
        calls.push("save");
        return "saved";
      },
      saveCopy: async () => {
        calls.push("save-copy");
        return "copied";
      },
    };

    await expect(
      dispatchPrimarySaveAction(true, "dirty", actions),
    ).resolves.toBe("saved");
    await expect(
      dispatchPrimarySaveAction(true, "conflict", actions),
    ).resolves.toBe("copied");
    expect(dispatchPrimarySaveAction(false, "saved", actions)).toBeUndefined();
    expect(calls).toEqual(["save", "save-copy"]);
  });
});

function openedDocument(
  overrides: Partial<DocumentOpenResult> = {},
): DocumentOpenResult {
  return {
    document: {
      id: "document-123",
      name: "draft.html",
      relativePath: "draft.html",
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
    ...overrides,
  };
}

function activeWorkspace(
  documents: DocumentOpenResult[],
  selectedDocumentId: string,
): WorkspaceSnapshot {
  return {
    handle: "workspace-123",
    kind: "folder",
    name: "Documents",
    displayPath: "/Documents",
    documents: documents.map(({ document }) => ({
      ...document,
      selected: document.id === selectedDocumentId,
    })),
    warnings: [],
    selectedDocumentId,
  };
}

describe("main-driven document presentation", () => {
  it("presents a new or changed main-opened document and ignores duplicates", () => {
    const incoming = openedDocument();
    expect(shouldPresentDocumentOpenEvent(null, incoming)).toBe(true);
    expect(shouldPresentDocumentOpenEvent(incoming, incoming)).toBe(false);
    expect(
      shouldPresentDocumentOpenEvent(
        incoming,
        openedDocument({
          document: { ...incoming.document, id: "document-456" },
        }),
      ),
    ).toBe(true);
    expect(
      shouldPresentDocumentOpenEvent(
        incoming,
        openedDocument({
          revision: { ...incoming.revision, hash: "b".repeat(64) },
        }),
      ),
    ).toBe(true);
  });

  it("rejects an event whose document is no longer selected", () => {
    const current = openedDocument();
    const stale = openedDocument({
      document: { ...current.document, id: "document-stale" },
    });
    const snapshot = activeWorkspace([current, stale], current.document.id);

    expect(shouldAcceptDocumentOpenEvent(snapshot, current, stale)).toBe(false);
    expect(
      shouldAcceptDocumentOpenEvent(
        activeWorkspace([current], stale.document.id),
        current,
        stale,
      ),
    ).toBe(false);
  });

  it("accepts a selected Save a Copy document", () => {
    const current = openedDocument();
    const copy = openedDocument({
      document: {
        ...current.document,
        id: "document-copy",
        name: "draft copy.html",
        relativePath: "draft copy.html",
      },
    });
    const snapshot = activeWorkspace([current, copy], copy.document.id);

    expect(shouldAcceptDocumentOpenEvent(snapshot, current, copy)).toBe(true);
  });

  it("accepts a new revision of the selected document", () => {
    const current = openedDocument();
    const revised = openedDocument({
      revision: { ...current.revision, hash: "b".repeat(64) },
    });
    const snapshot = activeWorkspace([current], current.document.id);

    expect(shouldAcceptDocumentOpenEvent(snapshot, current, revised)).toBe(true);
  });

  it("rejects a duplicate event for the selected document", () => {
    const current = openedDocument();
    const snapshot = activeWorkspace([current], current.document.id);

    expect(shouldAcceptDocumentOpenEvent(snapshot, current, current)).toBe(
      false,
    );
  });
});

describe("Save a Copy status", () => {
  it("reports a successful save with a warning when recents cannot refresh", async () => {
    const status = await savedCopyStatusAfterRecentRefresh(
      "draft copy.html",
      async () => {
        throw new Error("preferences unavailable");
      },
    );

    expect(status).toEqual({
      message:
        "Saved and opened draft copy.html, but recent items could not be refreshed: preferences unavailable",
      tone: "warning",
    });
  });

  it("reports success when recents refresh", async () => {
    await expect(
      savedCopyStatusAfterRecentRefresh("draft copy.html", async () => {}),
    ).resolves.toEqual({
      message: "Saved and opened draft copy.html.",
      tone: "success",
    });
  });
});

describe("editing-surface fallback", () => {
  it("falls back only after a fresh edit-mode probe proves editing unavailable", () => {
    const unavailable = {
      query: "",
      matchCase: false,
      matchCount: 0,
      activeMatch: 0,
      truncated: false,
      scopeAvailable: false,
      replaceAllowed: false,
      editingUnavailable: true,
      sequence: 8,
    };
    expect(shouldFallbackToPreview("edit", "saved", unavailable, 7)).toBe(
      true,
    );
    expect(shouldFallbackToPreview("preview", "saved", unavailable, 7)).toBe(
      false,
    );
    expect(shouldFallbackToPreview("edit", "saving", unavailable, 7)).toBe(
      false,
    );
    expect(shouldFallbackToPreview("edit", "saved", unavailable, 8)).toBe(
      false,
    );
    expect(
      shouldFallbackToPreview(
        "edit",
        "saved",
        {
          ...unavailable,
          replaceAllowed: true,
          editingUnavailable: false,
        },
        7,
      ),
    ).toBe(false);
    // Saving and conversion freezes disable replacement without proving that
    // the page lacks an editable surface.
    expect(
      shouldFallbackToPreview(
        "edit",
        "saved",
        {
          ...unavailable,
          editingUnavailable: false,
          replaceAllowed: false,
          sequence: 9,
        },
        8,
      ),
    ).toBe(false);
  });
});
