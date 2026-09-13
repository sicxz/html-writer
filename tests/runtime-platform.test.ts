import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import {
  buildApplicationMenuTemplate,
  deriveApplicationMenuState,
  desktopPlatformFromNode,
  formatShortcutLabel,
  pathsReferToSameLocation,
  windowChromeOptions,
  type RuntimeMenuHandlers,
} from "../src/main/runtime-platform";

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

  it("compares Windows paths case-insensitively without weakening macOS semantics", () => {
    const upper = String.raw`C:\Users\Writer\Draft.HTML`;
    const lower = "c:/users/writer/draft.html";

    expect(pathsReferToSameLocation(upper, lower, "windows")).toBe(true);
    expect(pathsReferToSameLocation(upper, lower, "macos")).toBe(false);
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
        save: false,
        saveAs: true,
        exportPdf: true,
        format: true,
        find: true,
        replace: true,
        preview: true,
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
    }).toEqual(expected);
  });
});
