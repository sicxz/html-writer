import { readFile } from "node:fs/promises";
import path from "node:path";

import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import {
  buildApplicationMenuTemplate,
  deriveApplicationMenuState,
  pathsReferToSameLocation,
  windowChromeOptions,
  type RuntimeMenuHandlers,
} from "../src/main/runtime-platform";
import {
  desktopPlatformFromNode,
  formatShortcutLabel,
} from "../src/shared/desktop-platform";
import { dispatchPrimarySaveAction } from "../src/shared/document-actions";

function handlers(): RuntimeMenuHandlers {
  return {
    openFile: vi.fn(),
    openFolder: vi.fn(),
    save: vi.fn(),
    saveAs: vi.fn(),
    exportPdf: vi.fn(),
    quit: vi.fn(),
    showAbout: vi.fn(),
    runEditorCommand: vi.fn(),
    sendEditorShortcut: vi.fn(),
    resetDocumentZoom: vi.fn(),
    zoomDocumentIn: vi.fn(),
    zoomDocumentOut: vi.fn(),
  };
}

function submenu(item: MenuItemConstructorOptions): MenuItemConstructorOptions[] {
  if (!Array.isArray(item.submenu)) {
    throw new Error("Expected a menu template submenu.");
  }
  return item.submenu;
}

function roles(items: MenuItemConstructorOptions[]): string[] {
  return items.flatMap((item) => [
    ...(typeof item.role === "string" ? [item.role] : []),
    ...(Array.isArray(item.submenu) ? roles(item.submenu) : []),
  ]);
}

describe("runtime platform adapter", () => {
  it("maps Node platforms to the renderer-safe platform vocabulary", () => {
    expect(desktopPlatformFromNode("darwin")).toBe("macos");
    expect(desktopPlatformFromNode("win32")).toBe("windows");
    expect(desktopPlatformFromNode("linux")).toBe("other");
  });

  it("uses hidden inset chrome only on macOS", () => {
    expect(windowChromeOptions("macos")).toEqual({
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 16, y: 18 },
    });
    expect(windowChromeOptions("windows")).toEqual({});
  });

  it("formats visible shortcuts for Command on macOS and Control on Windows", () => {
    expect(formatShortcutLabel("macos", { key: "G", shift: true })).toBe(
      "⇧⌘G",
    );
    expect(formatShortcutLabel("macos", { key: "F", alt: true })).toBe(
      "⌥⌘F",
    );
    expect(formatShortcutLabel("windows", { key: "G", shift: true })).toBe(
      "Ctrl+Shift+G",
    );
    expect(formatShortcutLabel("windows", { key: "F", alt: true })).toBe(
      "Ctrl+Alt+F",
    );
  });

  it("uses filesystem identity for case-only Windows paths", async () => {
    const upper = String.raw`C:\Users\Writer\Draft.HTML`;
    const lower = "c:/users/writer/draft.html";
    const sameFile = vi.fn(async () => ({ dev: 7n, ino: 11n }));
    const distinctFiles = vi
      .fn()
      .mockResolvedValueOnce({ dev: 7n, ino: 11n })
      .mockResolvedValueOnce({ dev: 7n, ino: 12n });

    await expect(
      pathsReferToSameLocation(upper, lower, "windows", sameFile),
    ).resolves.toBe(true);
    await expect(
      pathsReferToSameLocation(upper, lower, "windows", distinctFiles),
    ).resolves.toBe(false);
    await expect(
      pathsReferToSameLocation(upper, lower, "windows", async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }),
    ).resolves.toBe(false);
    await expect(
      pathsReferToSameLocation(upper, lower, "windows", async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
    ).rejects.toThrow(/denied/i);
    await expect(
      pathsReferToSameLocation(upper, lower, "windows", async () => ({
        dev: 0n,
        ino: 0n,
      })),
    ).resolves.toBe(true);
  });

  it("uses filesystem identity for differently spelled macOS paths", async () => {
    const upper = "/Users/Writer/Draft.HTML";
    const lower = "/Users/Writer/draft.html";
    const sameFile = vi.fn(async () => ({ dev: 7n, ino: 11n }));
    const distinctFiles = vi
      .fn()
      .mockResolvedValueOnce({ dev: 7n, ino: 11n })
      .mockResolvedValueOnce({ dev: 7n, ino: 12n });

    await expect(
      pathsReferToSameLocation(upper, lower, "macos", sameFile),
    ).resolves.toBe(true);
    await expect(
      pathsReferToSameLocation(upper, lower, "macos", distinctFiles),
    ).resolves.toBe(false);
    await expect(
      pathsReferToSameLocation(upper, lower, "macos", async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }),
    ).resolves.toBe(false);
    await expect(
      pathsReferToSameLocation(upper, lower, "macos", async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
    ).rejects.toThrow(/denied/i);
    await expect(
      pathsReferToSameLocation(upper, lower, "macos", async () => ({
        dev: 0n,
        ino: 0n,
      })),
    ).rejects.toThrow(/identity is unavailable/i);
  });

  it("accepts exact paths and Windows separator aliases without stat calls", async () => {
    const readIdentity = vi.fn();

    await expect(
      pathsReferToSameLocation(
        "/Users/Writer/Draft.html",
        "/Users/Writer/Draft.html",
        "macos",
        readIdentity,
      ),
    ).resolves.toBe(true);
    await expect(
      pathsReferToSameLocation(
        "/srv/Writer/Draft.html",
        "/srv/writer/draft.html",
        "other",
        readIdentity,
      ),
    ).resolves.toBe(false);
    await expect(
      pathsReferToSameLocation(
        String.raw`C:\Users\Writer\Draft.html`,
        "C:/Users/Writer/Draft.html",
        "windows",
        readIdentity,
      ),
    ).resolves.toBe(true);
    expect(readIdentity).not.toHaveBeenCalled();
  });

  it("keeps both dirty conversion guards filesystem-identity aware", async () => {
    const main = await readFile(path.resolve("src/main.ts"), "utf8");
    const start = main.indexOf("async function performCommitConversion(");
    const end = main.indexOf("\nasync function commitConversion(", start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const conversionCommit = main.slice(start, end);
    const analyzedDestinationGuard = conversionCommit.slice(
      conversionCommit.indexOf("if (activeDocument?.dirty)"),
      conversionCommit.indexOf("const extension"),
    );
    const selectedDestinationGuard = conversionCommit.slice(
      conversionCommit.indexOf("current?.dirty &&"),
      conversionCommit.indexOf("preview.canCommit &&"),
    );

    expect(analyzedDestinationGuard).toContain("pathsReferToSameLocation(");
    expect(selectedDestinationGuard).toContain("pathsReferToSameLocation(");
  });

  it("blocks a case-only Windows alias when filesystem identity is unavailable", async () => {
    const upper = String.raw`C:\Users\Writer\Draft.HTML`;
    const lower = "c:/users/writer/draft.html";

    await expect(
      pathsReferToSameLocation(upper, lower, "windows", async () => ({
        dev: 0n,
        ino: 0n,
      })),
    ).resolves.toBe(true);
    await expect(
      pathsReferToSameLocation(
        upper,
        String.raw`C:\Users\Writer\Different.HTML`,
        "windows",
        async () => ({ dev: 0n, ino: 0n }),
      ),
    ).resolves.toBe(false);
    await expect(
      pathsReferToSameLocation(
        String.raw`C:\Users\Writer\Draft.html`,
        "c:/users/writer/draft.html. ",
        "windows",
        async () => ({ dev: 0n, ino: 0n }),
      ),
    ).resolves.toBe(true);
  });
});

describe("application menu platform contract", () => {
  it("builds an explicit Windows File/Edit/View/Help hierarchy", () => {
    const template = buildApplicationMenuTemplate(
      "windows",
      "HTML Writer",
      handlers(),
    );

    expect(template.map((item) => item.label)).toEqual([
      "&File",
      "&Edit",
      "&View",
      "&Help",
    ]);

    const file = submenu(template[0]!);
    expect(
      file
        .filter((item) => item.type !== "separator")
        .map((item) => item.label),
    ).toEqual([
      "&Open File…",
      "Open &Folder…",
      "&Save",
      "Save &As…",
      "Export &PDF…",
      "E&xit",
    ]);
    expect(file.find((item) => item.id === "file-save")?.accelerator).toBe(
      "Ctrl+S",
    );
    expect(roles(template)).not.toEqual(
      expect.arrayContaining(["services", "hide", "hideOthers", "windowMenu"]),
    );

    const edit = submenu(template[1]!);
    expect(edit.find((item) => item.id === "edit-find")?.accelerator).toBe(
      "Ctrl+F",
    );
    expect(edit.find((item) => item.id === "edit-replace")?.accelerator).toBe(
      "Ctrl+Alt+F",
    );

    const view = submenu(template[2]!);
    expect(view.find((item) => item.id === "view-preview")?.accelerator).toBe(
      "Ctrl+E",
    );
    expect(submenu(template[3]!)[0]?.label).toBe("About HTML Writer");
  });

  it("preserves the macOS application and Window menus", () => {
    const template = buildApplicationMenuTemplate(
      "macos",
      "HTML Writer",
      handlers(),
    );

    expect(template[0]?.label).toBe("HTML Writer");
    expect(roles(template)).toEqual(
      expect.arrayContaining(["services", "hide", "hideOthers", "windowMenu"]),
    );
    expect(
      submenu(template[1]!).find((item) => item.id === "file-save")
        ?.accelerator,
    ).toBe("Command+S");
  });

  it.each([
    { state: "dirty" as const, expected: "save" },
    { state: "conflict" as const, expected: "save-copy" },
  ])(
    "routes the native Save accelerator for a $state document to $expected",
    ({ state, expected }) => {
      const calls: string[] = [];
      const menuHandlers = handlers();
      menuHandlers.save = () => {
        dispatchPrimarySaveAction(true, state, {
          save: () => calls.push("save"),
          saveCopy: () => calls.push("save-copy"),
        });
      };
      const template = buildApplicationMenuTemplate(
        "macos",
        "HTML Writer",
        menuHandlers,
      );
      const save = submenu(template[1]!).find(
        (item) => item.id === "file-save",
      );

      expect(save?.accelerator).toBe("Command+S");
      expect(save?.click).toBeTypeOf("function");
      (save?.click as () => void)();
      expect(calls).toEqual([expected]);
    },
  );

  it.each([
    {
      platform: "macos" as const,
      expectedAccelerators: ["Command+0", "Command+Plus", "Command+-"],
    },
    {
      platform: "windows" as const,
      expectedAccelerators: ["Ctrl+0", "Ctrl+Plus", "Ctrl+-"],
    },
  ])(
    "routes $platform zoom commands explicitly to the document handlers",
    ({ platform, expectedAccelerators }) => {
      const menuHandlers = handlers();
      const template = buildApplicationMenuTemplate(
        platform,
        "HTML Writer",
        menuHandlers,
      );
      const view = submenu(
        template.find((item) => item.label?.replace("&", "") === "View")!,
      );
      const zoomItems = [
        view.find((item) => item.id === "view-actual-size"),
        view.find((item) => item.id === "view-zoom-in"),
        view.find((item) => item.id === "view-zoom-out"),
      ];

      expect(zoomItems.map((item) => item?.label)).toEqual([
        "Actual Size",
        "Zoom In",
        "Zoom Out",
      ]);
      expect(zoomItems.map((item) => item?.accelerator)).toEqual(
        expectedAccelerators,
      );
      expect(roles(view)).not.toEqual(
        expect.arrayContaining(["resetZoom", "zoomIn", "zoomOut"]),
      );

      for (const item of zoomItems) {
        expect(item?.click).toBeTypeOf("function");
        (item?.click as () => void)();
      }
      expect(menuHandlers.resetDocumentZoom).toHaveBeenCalledOnce();
      expect(menuHandlers.zoomDocumentIn).toHaveBeenCalledOnce();
      expect(menuHandlers.zoomDocumentOut).toHaveBeenCalledOnce();
    },
  );

  it("derives live command state and preview labeling from the active document", () => {
    const editing = deriveApplicationMenuState(
      {
        dirty: true,
        mode: "edit",
        readOnly: false,
        state: "dirty",
      },
      {
        active: true,
        canUndo: true,
        canRedo: false,
      },
    );

    expect(editing.enabled["file-save"]).toBe(true);
    expect(editing.save.label).toBe("Save");
    expect(editing.enabled["edit-undo"]).toBe(true);
    expect(editing.enabled["edit-redo"]).toBe(false);
    expect(editing.enabled["edit-bold"]).toBe(true);
    expect(editing.preview).toEqual({
      checked: false,
      label: "Enter Preview",
    });

    const previewing = deriveApplicationMenuState({
      dirty: false,
      mode: "preview",
      readOnly: false,
      state: "saved",
    });
    expect(previewing.enabled["edit-bold"]).toBe(false);
    expect(previewing.save.label).toBe("Save");
    expect(previewing.preview).toEqual({
      checked: true,
      label: "Return to Edit",
    });
  });

  it.each([
    {
      label: "no document",
      document: undefined,
      expected: {
        save: false,
        saveAs: false,
        exportPdf: false,
        format: false,
        find: false,
        replace: false,
        preview: false,
        saveCommand: "save",
        saveLabel: "Save",
      },
    },
    {
      label: "read-only document",
      document: {
        dirty: false,
        mode: "edit" as const,
        readOnly: true,
        state: "saved" as const,
      },
      expected: {
        save: false,
        saveAs: true,
        exportPdf: true,
        format: false,
        find: true,
        replace: false,
        preview: false,
        saveCommand: "save",
        saveLabel: "Save",
      },
    },
    {
      label: "missing document",
      document: {
        dirty: false,
        mode: "edit" as const,
        readOnly: false,
        state: "missing" as const,
      },
      expected: {
        save: false,
        saveAs: false,
        exportPdf: false,
        format: false,
        find: false,
        replace: false,
        preview: false,
        saveCommand: "save",
        saveLabel: "Save",
      },
    },
    {
      label: "save in progress",
      document: {
        dirty: true,
        mode: "edit" as const,
        readOnly: false,
        state: "saving" as const,
      },
      expected: {
        save: false,
        saveAs: false,
        exportPdf: true,
        format: true,
        find: true,
        replace: false,
        preview: true,
        saveCommand: "save",
        saveLabel: "Save",
      },
    },
    {
      label: "external conflict",
      document: {
        dirty: true,
        mode: "edit" as const,
        readOnly: false,
        state: "conflict" as const,
      },
      expected: {
        save: true,
        saveAs: true,
        exportPdf: true,
        format: true,
        find: true,
        replace: true,
        preview: true,
        saveCommand: "save-copy",
        saveLabel: "Save a Copy…",
      },
    },
  ])("keeps menu commands safe for $label", ({ document, expected }) => {
    const state = deriveApplicationMenuState(document, {
      active: true,
      canUndo: true,
      canRedo: true,
    });

    expect({
      save: state.enabled["file-save"],
      saveAs: state.enabled["file-save-as"],
      exportPdf: state.enabled["file-export"],
      format:
        state.enabled["edit-bold"] &&
        state.enabled["edit-italic"] &&
        state.enabled["edit-underline"] &&
        state.enabled["edit-link"],
      find:
        state.enabled["edit-find"] &&
        state.enabled["edit-find-next"] &&
        state.enabled["edit-find-previous"],
      replace: state.enabled["edit-replace"],
      preview: state.enabled["view-preview"],
      saveCommand: state.save.command,
      saveLabel: state.save.label,
    }).toEqual(expected);
  });
});
