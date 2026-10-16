import { stat } from "node:fs/promises";

import type {
  BrowserWindowConstructorOptions,
  MenuItemConstructorOptions,
} from "electron";

import type {
  DesktopPlatform,
  DocumentMode,
  DocumentState,
  EditorCommand,
  EditorShortcut,
} from "../shared/contracts";
import { derivePrimarySaveAction } from "../shared/document-actions";
import { isMissingFileError } from "./file-system";

export interface RuntimeMenuHandlers {
  openFile(): void;
  openFolder(): void;
  save(): void;
  saveAs(): void;
  exportPdf(): void;
  quit(): void;
  showAbout(): void;
  runEditorCommand(command: EditorCommand): void;
  sendEditorShortcut(shortcut: EditorShortcut): void;
  resetDocumentZoom(): void;
  zoomDocumentIn(): void;
  zoomDocumentOut(): void;
}

interface RuntimeMenuDocument {
  dirty: boolean;
  mode: DocumentMode;
  readOnly: boolean;
  state: DocumentState;
}

interface RuntimeMenuSelection {
  active: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface RuntimeApplicationMenuState {
  enabled: Record<string, boolean>;
  save: {
    command: "save" | "save-copy";
    label: "Save" | "Save a Copy…";
  };
  preview: {
    checked: boolean;
    label: "Enter Preview" | "Return to Edit";
  };
}

interface RuntimePathIdentity {
  dev: bigint | number;
  ino: bigint | number;
}

type RuntimePathIdentityReader = (
  filePath: string,
) => Promise<RuntimePathIdentity>;

async function readPathIdentity(filePath: string): Promise<RuntimePathIdentity> {
  const details = await stat(filePath, { bigint: true });
  return { dev: details.dev, ino: details.ino };
}

export function windowChromeOptions(
  platform: DesktopPlatform,
): Pick<
  BrowserWindowConstructorOptions,
  "titleBarStyle" | "trafficLightPosition"
> {
  return platform === "macos"
    ? {
        titleBarStyle: "hiddenInset",
        trafficLightPosition: { x: 16, y: 18 },
      }
    : {};
}

export async function pathsReferToSameLocation(
  first: string,
  second: string,
  platform: DesktopPlatform,
  identityReader: RuntimePathIdentityReader = readPathIdentity,
): Promise<boolean> {
  if (first === second) {
    return true;
  }
  if (platform === "other") {
    return false;
  }
  const normalizeSeparators = (value: string): string =>
    value.replaceAll("/", "\\");
  const normalizeWindowsAlias = (value: string): string =>
    normalizeSeparators(value)
      .split("\\")
      .map((segment) =>
        segment.normalize("NFC").replace(/[ .]+$/u, "").toLowerCase(),
      )
      .join("\\");
  if (
    platform === "windows" &&
    normalizeSeparators(first) === normalizeSeparators(second)
  ) {
    return true;
  }
  try {
    const [firstIdentity, secondIdentity] = await Promise.all([
      identityReader(first),
      identityReader(second),
    ]);
    const isUnavailable = ({ dev, ino }: RuntimePathIdentity): boolean =>
      (dev === 0 || dev === 0n) && (ino === 0 || ino === 0n);
    if (isUnavailable(firstIdentity) || isUnavailable(secondIdentity)) {
      if (platform === "windows") {
        return normalizeWindowsAlias(first) === normalizeWindowsAlias(second);
      }
      throw new Error("Filesystem identity is unavailable for an existing path.");
    }
    return (
      firstIdentity.dev === secondIdentity.dev &&
      firstIdentity.ino === secondIdentity.ino
    );
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

function primaryAccelerator(
  platform: DesktopPlatform,
  key: string,
  modifiers: { shift?: boolean; alt?: boolean } = {},
): string {
  const primary = platform === "macos" ? "Command" : "Ctrl";
  return [
    primary,
    ...(modifiers.alt ? ["Alt"] : []),
    ...(modifiers.shift ? ["Shift"] : []),
    key,
  ].join("+");
}

function editMenu(
  platform: DesktopPlatform,
  handlers: RuntimeMenuHandlers,
): MenuItemConstructorOptions {
  const windows = platform === "windows";
  return {
    label: windows ? "&Edit" : "Edit",
    submenu: [
      {
        id: "edit-undo",
        label: windows ? "&Undo" : "Undo",
        accelerator: primaryAccelerator(platform, "Z"),
        enabled: false,
        click: () => handlers.runEditorCommand({ name: "undo" }),
      },
      {
        id: "edit-redo",
        label: windows ? "&Redo" : "Redo",
        accelerator: primaryAccelerator(platform, "Z", { shift: true }),
        enabled: false,
        click: () => handlers.runEditorCommand({ name: "redo" }),
      },
      { type: "separator" },
      { role: "cut", ...(windows ? { label: "Cu&t" } : {}) },
      { role: "copy", ...(windows ? { label: "&Copy" } : {}) },
      { role: "paste", ...(windows ? { label: "&Paste" } : {}) },
      {
        role: "pasteAndMatchStyle",
        ...(windows ? { label: "Paste and Match St&yle" } : {}),
      },
      { role: "delete", ...(windows ? { label: "&Delete" } : {}) },
      { role: "selectAll", ...(windows ? { label: "Select &All" } : {}) },
      { type: "separator" },
      {
        id: "edit-find",
        label: windows ? "&Find…" : "Find…",
        accelerator: primaryAccelerator(platform, "F"),
        enabled: false,
        click: () => handlers.sendEditorShortcut("find"),
      },
      {
        id: "edit-find-next",
        label: windows ? "Find &Next" : "Find Next",
        accelerator: primaryAccelerator(platform, "G"),
        enabled: false,
        click: () => handlers.sendEditorShortcut("find-next"),
      },
      {
        id: "edit-find-previous",
        label: windows ? "Find Pre&vious" : "Find Previous",
        accelerator: primaryAccelerator(platform, "G", { shift: true }),
        enabled: false,
        click: () => handlers.sendEditorShortcut("find-previous"),
      },
      {
        id: "edit-replace",
        label: windows ? "Find and &Replace…" : "Find and Replace…",
        accelerator: primaryAccelerator(platform, "F", { alt: true }),
        enabled: false,
        click: () => handlers.sendEditorShortcut("replace"),
      },
      { type: "separator" },
      {
        id: "edit-bold",
        label: windows ? "&Bold" : "Bold",
        accelerator: primaryAccelerator(platform, "B"),
        enabled: false,
        click: () => handlers.runEditorCommand({ name: "bold" }),
      },
      {
        id: "edit-italic",
        label: windows ? "&Italic" : "Italic",
        accelerator: primaryAccelerator(platform, "I"),
        enabled: false,
        click: () => handlers.runEditorCommand({ name: "italic" }),
      },
      {
        id: "edit-underline",
        label: windows ? "&Underline" : "Underline",
        accelerator: primaryAccelerator(platform, "U"),
        enabled: false,
        click: () => handlers.runEditorCommand({ name: "underline" }),
      },
      {
        id: "edit-link",
        label: windows ? "&Link…" : "Link…",
        accelerator: primaryAccelerator(platform, "K"),
        enabled: false,
        click: () => handlers.sendEditorShortcut("link"),
      },
    ],
  };
}

function viewMenu(
  platform: DesktopPlatform,
  handlers: RuntimeMenuHandlers,
): MenuItemConstructorOptions {
  const windows = platform === "windows";
  return {
    label: windows ? "&View" : "View",
    submenu: [
      {
        id: "view-preview",
        type: "checkbox",
        label: "Preview Mode",
        accelerator: primaryAccelerator(platform, "E"),
        enabled: false,
        click: () => handlers.sendEditorShortcut("toggle-mode"),
      },
      { type: "separator" },
      {
        id: "view-actual-size",
        label: "Actual Size",
        accelerator: primaryAccelerator(platform, "0"),
        enabled: false,
        click: handlers.resetDocumentZoom,
      },
      {
        id: "view-zoom-in",
        label: "Zoom In",
        accelerator: primaryAccelerator(platform, "Plus"),
        enabled: false,
        click: handlers.zoomDocumentIn,
      },
      {
        id: "view-zoom-out",
        label: "Zoom Out",
        accelerator: primaryAccelerator(platform, "-"),
        enabled: false,
        click: handlers.zoomDocumentOut,
      },
      { type: "separator" },
      {
        role: "togglefullscreen",
        ...(windows ? { accelerator: "F11" } : {}),
      },
    ],
  };
}

export function buildApplicationMenuTemplate(
  platform: DesktopPlatform,
  appName: string,
  handlers: RuntimeMenuHandlers,
): MenuItemConstructorOptions[] {
  const fileItems: MenuItemConstructorOptions[] = [
    {
      label: platform === "windows" ? "&Open File…" : "Open File…",
      accelerator: primaryAccelerator(platform, "O"),
      click: handlers.openFile,
    },
    {
      label: platform === "windows" ? "Open &Folder…" : "Open Folder…",
      accelerator: primaryAccelerator(platform, "O", { shift: true }),
      click: handlers.openFolder,
    },
    { type: "separator" },
    {
      id: "file-save",
      label: platform === "windows" ? "&Save" : "Save",
      accelerator: primaryAccelerator(platform, "S"),
      enabled: false,
      click: handlers.save,
    },
    {
      id: "file-save-as",
      label: platform === "windows" ? "Save &As…" : "Save As…",
      accelerator: primaryAccelerator(platform, "S", { shift: true }),
      enabled: false,
      click: handlers.saveAs,
    },
    { type: "separator" },
    {
      id: "file-export",
      label: platform === "windows" ? "Export &PDF…" : "Export PDF…",
      enabled: false,
      click: handlers.exportPdf,
    },
    { type: "separator" },
    platform === "windows"
      ? {
          label: "E&xit",
          accelerator: "Alt+F4",
          click: handlers.quit,
        }
      : { role: "close" },
  ];

  if (platform === "windows") {
    return [
      { label: "&File", submenu: fileItems },
      editMenu(platform, handlers),
      viewMenu(platform, handlers),
      {
        label: "&Help",
        submenu: [
          {
            label: "About " + appName,
            click: handlers.showAbout,
          },
        ],
      },
    ];
  }

  return [
    {
      label: appName,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { label: "File", submenu: fileItems },
    editMenu(platform, handlers),
    viewMenu(platform, handlers),
    { role: "windowMenu" },
  ];
}

export function deriveApplicationMenuState(
  document: RuntimeMenuDocument | undefined,
  selection?: RuntimeMenuSelection,
): RuntimeApplicationMenuState {
  const hasDocument = document !== undefined;
  const writable =
    hasDocument && !document.readOnly && document.state !== "missing";
  const editable = writable && document.mode === "edit";
  const primarySave = derivePrimarySaveAction(
    hasDocument,
    document?.state ?? "saved",
  );
  const canSave = writable && !primarySave.disabled;

  return {
    enabled: {
      "file-save": canSave,
      "file-save-as":
        hasDocument &&
        document.state !== "saving" &&
        document.state !== "missing",
      "file-export": hasDocument && document.state !== "missing",
      "edit-undo": editable && Boolean(selection?.canUndo),
      "edit-redo": editable && Boolean(selection?.canRedo),
      "edit-bold": editable && Boolean(selection?.active),
      "edit-italic": editable && Boolean(selection?.active),
      "edit-underline": editable && Boolean(selection?.active),
      "edit-link": editable && Boolean(selection?.active),
      "edit-find": hasDocument && document.state !== "missing",
      "edit-find-next": hasDocument && document.state !== "missing",
      "edit-find-previous": hasDocument && document.state !== "missing",
      "edit-replace": editable && document.state !== "saving",
      "view-preview":
        hasDocument && !document.readOnly && document.state !== "missing",
      "view-actual-size": hasDocument && document.state !== "missing",
      "view-zoom-in": hasDocument && document.state !== "missing",
      "view-zoom-out": hasDocument && document.state !== "missing",
    },
    save: {
      command: primarySave.command,
      label: primarySave.label,
    },
    preview: {
      checked: document?.mode === "preview",
      label: document?.mode === "preview" ? "Return to Edit" : "Enter Preview",
    },
  };
}
