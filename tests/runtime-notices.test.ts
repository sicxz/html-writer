import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

// The release helper is ordinary Node ESM so packaging and tests run the same code.
// @ts-expect-error Repository scripts intentionally have no declaration bundle.
import { prepareRuntimeNotices } from "../scripts/prepare-runtime-notices.mjs";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "html-writer-runtime-notices-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

describe("Electron runtime notices", () => {
  it("copies both exact notices and atomically replaces stale output", async () => {
    const root = await temporaryDirectory();
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    await Promise.all([
      mkdir(source, { recursive: true }),
      mkdir(destination, { recursive: true }),
    ]);
    await writeFile(path.join(source, "LICENSE"), "electron license\n");
    await writeFile(
      path.join(source, "LICENSES.chromium.html"),
      "<html>chromium notices</html>\n",
    );
    await writeFile(path.join(destination, "stale.txt"), "stale\n");

    const prepared = await prepareRuntimeNotices({
      sourceDirectory: source,
      destinationDirectory: destination,
    });

    expect(prepared.map(({ fileName }: { fileName: string }) => fileName)).toEqual([
      "LICENSE",
      "LICENSES.chromium.html",
    ]);
    await expect(readFile(path.join(destination, "LICENSE"), "utf8")).resolves.toBe(
      "electron license\n",
    );
    await expect(readFile(path.join(destination, "stale.txt"))).rejects.toThrow();
  });

  it("fails without publishing partial output when a notice is missing", async () => {
    const root = await temporaryDirectory();
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    await Promise.all([
      mkdir(source, { recursive: true }),
      mkdir(destination, { recursive: true }),
    ]);
    await writeFile(path.join(source, "LICENSE"), "electron license\n");
    await writeFile(path.join(destination, "kept.txt"), "kept\n");

    await expect(
      prepareRuntimeNotices({
        sourceDirectory: source,
        destinationDirectory: destination,
      }),
    ).rejects.toThrow(/missing or empty/i);
    await expect(readFile(path.join(destination, "kept.txt"), "utf8")).resolves.toBe(
      "kept\n",
    );
  });
});
