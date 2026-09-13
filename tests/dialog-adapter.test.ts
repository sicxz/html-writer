import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SMOKE_DIALOG_CAPABILITY_ENV,
  SMOKE_DIALOG_QUEUE_FILE,
  SMOKE_DIALOG_ROOT_ENV,
  createDialogAdapter,
} from "../src/main/dialog-adapter";

const temporaryRoots: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    temporaryRoots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

function nativeDialogs() {
  return {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: "" })),
    showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
  };
}

async function smokeRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "html-writer-dialog-test-"));
  temporaryRoots.push(root);
  return root;
}

async function writeQueue(
  root: string,
  capability: string,
  selections: unknown[],
) {
  await writeFile(
    path.join(root, SMOKE_DIALOG_QUEUE_FILE),
    `${JSON.stringify({ schemaVersion: 1, capability, selections })}\n`,
    "utf8",
  );
}

describe("packaged smoke dialog adapter", () => {
  it("delegates every dialog to Electron when smoke capability is absent", async () => {
    const native = nativeDialogs();
    const adapter = createDialogAdapter({
      native,
      isPackaged: true,
      environment: {},
    });
    const window = {} as never;

    await adapter.showOpenDialog(window, { title: "Open an HTML file" });
    await adapter.showSaveDialog(window, { title: "Export PDF" });
    await adapter.showMessageBox(window, { message: "Unsaved changes" });

    expect(native.showOpenDialog).toHaveBeenCalledOnce();
    expect(native.showSaveDialog).toHaveBeenCalledOnce();
    expect(native.showMessageBox).toHaveBeenCalledOnce();
  });

  it("rejects incomplete, malformed, or non-packaged smoke activation", () => {
    const native = nativeDialogs();
    const capability = "a".repeat(64);

    expect(() =>
      createDialogAdapter({
        native,
        isPackaged: true,
        environment: { [SMOKE_DIALOG_ROOT_ENV]: "/tmp/example" },
      }),
    ).toThrow(/both.*root.*capability/i);
    expect(() =>
      createDialogAdapter({
        native,
        isPackaged: true,
        environment: {
          [SMOKE_DIALOG_ROOT_ENV]: "/tmp/example",
          [SMOKE_DIALOG_CAPABILITY_ENV]: "guessable",
        },
      }),
    ).toThrow(/64-character/i);
    expect(() =>
      createDialogAdapter({
        native,
        isPackaged: false,
        environment: {
          [SMOKE_DIALOG_ROOT_ENV]: "/tmp/example",
          [SMOKE_DIALOG_CAPABILITY_ENV]: capability,
        },
      }),
    ).toThrow(/packaged application/i);
  });

  it("returns only ordered, title-bound selections confined to the run root", async () => {
    const root = await smokeRoot();
    const capability = "b".repeat(64);
    await mkdir(path.join(root, "workspace"));
    await mkdir(path.join(root, "outputs"));
    await writeFile(path.join(root, "workspace", "draft.html"), "<p>Draft</p>");
    await writeQueue(root, capability, [
      {
        kind: "open",
        title: "Open an HTML file",
        paths: ["workspace/draft.html"],
      },
      {
        kind: "save",
        title: "Export PDF",
        path: "outputs/draft.pdf",
      },
    ]);
    const native = nativeDialogs();
    const adapter = createDialogAdapter({
      native,
      isPackaged: true,
      environment: {
        [SMOKE_DIALOG_ROOT_ENV]: root,
        [SMOKE_DIALOG_CAPABILITY_ENV]: capability,
      },
    });
    const window = {} as never;
    const canonicalRoot = await realpath(root);

    await expect(
      adapter.showOpenDialog(window, { title: "Open an HTML file" }),
    ).resolves.toEqual({
      canceled: false,
      filePaths: [path.join(canonicalRoot, "workspace", "draft.html")],
    });
    await expect(
      adapter.showSaveDialog(window, { title: "Export PDF" }),
    ).resolves.toEqual({
      canceled: false,
      filePath: path.join(canonicalRoot, "outputs", "draft.pdf"),
    });
    expect(native.showOpenDialog).not.toHaveBeenCalled();
    expect(native.showSaveDialog).not.toHaveBeenCalled();
  });

  it("fails closed for a wrong capability, wrong dialog order, traversal, and escaping symlinks", async () => {
    const root = await smokeRoot();
    const outside = await smokeRoot();
    const capability = "c".repeat(64);
    await mkdir(path.join(root, "outputs"));
    await symlink(outside, path.join(root, "escape"));

    await writeQueue(root, "d".repeat(64), []);
    const wrongCapability = createDialogAdapter({
      native: nativeDialogs(),
      isPackaged: true,
      environment: {
        [SMOKE_DIALOG_ROOT_ENV]: root,
        [SMOKE_DIALOG_CAPABILITY_ENV]: capability,
      },
    });
    await expect(
      wrongCapability.showSaveDialog({} as never, { title: "Export PDF" }),
    ).rejects.toThrow(/capability/i);

    await writeQueue(root, capability, [
      { kind: "save", title: "Export PDF", path: "outputs/draft.pdf" },
    ]);
    const wrongOrder = createDialogAdapter({
      native: nativeDialogs(),
      isPackaged: true,
      environment: {
        [SMOKE_DIALOG_ROOT_ENV]: root,
        [SMOKE_DIALOG_CAPABILITY_ENV]: capability,
      },
    });
    await expect(
      wrongOrder.showOpenDialog({} as never, { title: "Open an HTML file" }),
    ).rejects.toThrow(/expected.*save.*Export PDF/i);

    await writeQueue(root, capability, [
      { kind: "save", title: "Export PDF", path: "../outside.pdf" },
    ]);
    const traversal = createDialogAdapter({
      native: nativeDialogs(),
      isPackaged: true,
      environment: {
        [SMOKE_DIALOG_ROOT_ENV]: root,
        [SMOKE_DIALOG_CAPABILITY_ENV]: capability,
      },
    });
    await expect(
      traversal.showSaveDialog({} as never, { title: "Export PDF" }),
    ).rejects.toThrow(/safe relative path/i);

    await writeQueue(root, capability, [
      { kind: "save", title: "Export PDF", path: "escape/outside.pdf" },
    ]);
    const symlinkEscape = createDialogAdapter({
      native: nativeDialogs(),
      isPackaged: true,
      environment: {
        [SMOKE_DIALOG_ROOT_ENV]: root,
        [SMOKE_DIALOG_CAPABILITY_ENV]: capability,
      },
    });
    await expect(
      symlinkEscape.showSaveDialog({} as never, { title: "Export PDF" }),
    ).rejects.toThrow(/outside.*smoke root/i);
  });

  it("never substitutes message boxes", async () => {
    const root = await smokeRoot();
    const capability = "e".repeat(64);
    await writeQueue(root, capability, []);
    const native = nativeDialogs();
    const adapter = createDialogAdapter({
      native,
      isPackaged: true,
      environment: {
        [SMOKE_DIALOG_ROOT_ENV]: root,
        [SMOKE_DIALOG_CAPABILITY_ENV]: capability,
      },
    });

    await expect(
      adapter.showMessageBox({} as never, { message: "Unsaved changes" }),
    ).resolves.toEqual({ response: 0, checkboxChecked: false });
    expect(native.showMessageBox).toHaveBeenCalledOnce();
  });
});
