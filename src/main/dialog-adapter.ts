import { timingSafeEqual } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  BrowserWindow,
  MessageBoxOptions,
  MessageBoxReturnValue,
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";

export const SMOKE_DIALOG_ROOT_ENV = "HTML_WRITER_SMOKE_ROOT";
export const SMOKE_DIALOG_CAPABILITY_ENV =
  "HTML_WRITER_SMOKE_DIALOG_CAPABILITY";
export const SMOKE_DIALOG_QUEUE_FILE =
  ".html-writer-smoke-dialog-queue.json";

const CAPABILITY_PATTERN = /^[0-9a-f]{64}$/;
const MAX_QUEUE_BYTES = 64 * 1024;
const MAX_SELECTIONS = 32;

export interface NativeDialogMethods {
  showOpenDialog(
    window: BrowserWindow,
    options: OpenDialogOptions,
  ): Promise<OpenDialogReturnValue>;
  showSaveDialog(
    window: BrowserWindow,
    options: SaveDialogOptions,
  ): Promise<SaveDialogReturnValue>;
  showMessageBox(
    window: BrowserWindow,
    options: MessageBoxOptions,
  ): Promise<MessageBoxReturnValue>;
}

export type DialogAdapter = NativeDialogMethods;

interface QueuedOpenSelection {
  kind: "open";
  title: string;
  paths: string[];
}

interface QueuedSaveSelection {
  kind: "save";
  title: string;
  path: string;
}

type QueuedSelection = QueuedOpenSelection | QueuedSaveSelection;

interface SmokeDialogQueue {
  schemaVersion: 1;
  capability: string;
  selections: QueuedSelection[];
}

interface CreateDialogAdapterOptions {
  native: NativeDialogMethods;
  isPackaged: boolean;
  environment?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertCapability(value: string, label: string): void {
  if (!CAPABILITY_PATTERN.test(value)) {
    throw new Error(
      `${label} must be a lowercase 64-character hexadecimal capability.`,
    );
  }
}

function capabilitiesMatch(expected: string, received: string): boolean {
  const expectedBytes = Buffer.from(expected, "hex");
  const receivedBytes = Buffer.from(received, "hex");
  return (
    expectedBytes.length === receivedBytes.length &&
    timingSafeEqual(expectedBytes, receivedBytes)
  );
}

function validateRelativeSelectionPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4_096 ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new Error("Smoke dialog selections must use a safe relative path.");
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw new Error("Smoke dialog selections must use a safe relative path.");
  }
  return value;
}

function validateQueue(value: unknown): SmokeDialogQueue {
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new Error("The smoke dialog queue must use schemaVersion 1.");
  }
  if (typeof value.capability !== "string") {
    throw new Error("The smoke dialog queue is missing its capability.");
  }
  assertCapability(value.capability, "The queued smoke dialog capability");
  if (
    !Array.isArray(value.selections) ||
    value.selections.length > MAX_SELECTIONS
  ) {
    throw new Error(
      `The smoke dialog queue may contain at most ${MAX_SELECTIONS} selections.`,
    );
  }
  const selections = value.selections.map((candidate): QueuedSelection => {
    if (
      !isRecord(candidate) ||
      (candidate.kind !== "open" && candidate.kind !== "save") ||
      typeof candidate.title !== "string" ||
      candidate.title.length === 0 ||
      candidate.title.length > 200
    ) {
      throw new Error("The smoke dialog queue contains an invalid selection.");
    }
    if (candidate.kind === "open") {
      if (
        !Array.isArray(candidate.paths) ||
        candidate.paths.length === 0 ||
        candidate.paths.length > 16
      ) {
        throw new Error("A queued open dialog requires one or more paths.");
      }
      return {
        kind: "open",
        title: candidate.title,
        paths: candidate.paths.map(validateRelativeSelectionPath),
      };
    }
    return {
      kind: "save",
      title: candidate.title,
      path: validateRelativeSelectionPath(candidate.path),
    };
  });
  return {
    schemaVersion: 1,
    capability: value.capability,
    selections,
  };
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

async function nearestExistingAncestor(candidate: string): Promise<string> {
  let current = candidate;
  while (true) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error("The queued smoke selection has no existing ancestor.");
      }
      current = parent;
    }
  }
}

class SmokeDialogAdapter implements DialogAdapter {
  readonly #native: NativeDialogMethods;
  readonly #configuredRoot: string;
  readonly #capability: string;
  #queuePromise: Promise<{ root: string; selections: QueuedSelection[] }> | undefined;
  #selectionIndex = 0;

  constructor(
    native: NativeDialogMethods,
    configuredRoot: string,
    capability: string,
  ) {
    this.#native = native;
    this.#configuredRoot = configuredRoot;
    this.#capability = capability;
  }

  async #loadQueue(): Promise<{ root: string; selections: QueuedSelection[] }> {
    const [root, temporaryDirectory] = await Promise.all([
      realpath(this.#configuredRoot),
      realpath(os.tmpdir()),
    ]);
    if (root === temporaryDirectory || !isContained(temporaryDirectory, root)) {
      throw new Error("The packaged smoke root must be a dedicated temporary directory.");
    }
    const queuePath = path.join(root, SMOKE_DIALOG_QUEUE_FILE);
    const queueBytes = await readFile(queuePath);
    if (queueBytes.byteLength > MAX_QUEUE_BYTES) {
      throw new Error("The smoke dialog queue is too large.");
    }
    const queue = validateQueue(JSON.parse(queueBytes.toString("utf8")));
    if (!capabilitiesMatch(this.#capability, queue.capability)) {
      throw new Error("The smoke dialog queue capability does not match this run.");
    }
    return { root, selections: queue.selections };
  }

  #queue(): Promise<{ root: string; selections: QueuedSelection[] }> {
    this.#queuePromise ??= this.#loadQueue();
    return this.#queuePromise;
  }

  async #take(
    kind: QueuedSelection["kind"],
    title: string | undefined,
  ): Promise<{ root: string; selection: QueuedSelection }> {
    const queue = await this.#queue();
    const selection = queue.selections[this.#selectionIndex];
    if (!selection) {
      throw new Error(`No smoke dialog selection remains for ${kind} “${title ?? ""}”.`);
    }
    if (selection.kind !== kind || selection.title !== title) {
      throw new Error(
        `The next smoke dialog expected ${selection.kind} “${selection.title}”, not ${kind} “${title ?? ""}”.`,
      );
    }
    this.#selectionIndex += 1;
    return { root: queue.root, selection };
  }

  async #resolveOpenPath(root: string, relativePath: string): Promise<string> {
    const candidate = path.join(root, ...relativePath.split("/"));
    const canonical = await realpath(candidate);
    if (!isContained(root, canonical)) {
      throw new Error("A queued selection resolves outside the smoke root.");
    }
    return canonical;
  }

  async #resolveSavePath(root: string, relativePath: string): Promise<string> {
    const candidate = path.join(root, ...relativePath.split("/"));
    const ancestor = await nearestExistingAncestor(candidate);
    const canonicalAncestor = await realpath(ancestor);
    if (!isContained(root, canonicalAncestor)) {
      throw new Error("A queued selection resolves outside the smoke root.");
    }
    if (ancestor === candidate) {
      const canonicalCandidate = await realpath(candidate);
      if (!isContained(root, canonicalCandidate)) {
        throw new Error("A queued selection resolves outside the smoke root.");
      }
    }
    return candidate;
  }

  async showOpenDialog(
    _window: BrowserWindow,
    options: OpenDialogOptions,
  ): Promise<OpenDialogReturnValue> {
    const { root, selection } = await this.#take("open", options.title);
    if (selection.kind !== "open") {
      throw new Error("The smoke dialog selection type changed unexpectedly.");
    }
    return {
      canceled: false,
      filePaths: await Promise.all(
        selection.paths.map((selectionPath) =>
          this.#resolveOpenPath(root, selectionPath),
        ),
      ),
    };
  }

  async showSaveDialog(
    _window: BrowserWindow,
    options: SaveDialogOptions,
  ): Promise<SaveDialogReturnValue> {
    const { root, selection } = await this.#take("save", options.title);
    if (selection.kind !== "save") {
      throw new Error("The smoke dialog selection type changed unexpectedly.");
    }
    return {
      canceled: false,
      filePath: await this.#resolveSavePath(root, selection.path),
    };
  }

  showMessageBox(
    window: BrowserWindow,
    options: MessageBoxOptions,
  ): Promise<MessageBoxReturnValue> {
    return this.#native.showMessageBox(window, options);
  }
}

export function createDialogAdapter({
  native,
  isPackaged,
  environment = process.env,
}: CreateDialogAdapterOptions): DialogAdapter {
  const configuredRoot = environment[SMOKE_DIALOG_ROOT_ENV];
  const capability = environment[SMOKE_DIALOG_CAPABILITY_ENV];
  if (!configuredRoot && !capability) {
    return native;
  }
  if (!configuredRoot || !capability) {
    throw new Error(
      "Packaged smoke dialogs require both a run root and capability.",
    );
  }
  if (!isPackaged) {
    throw new Error(
      "Smoke dialog selection is allowed only in a packaged application.",
    );
  }
  if (!path.isAbsolute(configuredRoot)) {
    throw new Error("The packaged smoke root must be absolute.");
  }
  assertCapability(capability, "The packaged smoke dialog capability");
  return new SmokeDialogAdapter(native, configuredRoot, capability);
}
