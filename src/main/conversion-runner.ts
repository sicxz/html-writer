import path from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

import type {
  HtmlToMarkdownOptions,
  HtmlToMarkdownResult,
  MarkdownToHtmlOptions,
  MarkdownToHtmlResult,
} from "./conversion-engine";
import type {
  ConversionWorkerMessage,
  ConversionWorkerRequest,
} from "../conversion-worker";

export interface ConversionRun<T> {
  id: string;
  promise: Promise<T>;
  cancel(): Promise<void>;
}

type ProgressListener = (progress: number, message: string) => void;

function startWorker<T>(
  request: Omit<ConversionWorkerRequest, "id">,
  onProgress?: ProgressListener,
): ConversionRun<T> {
  const id = randomUUID();
  const worker = new Worker(path.join(__dirname, "conversionWorker.cjs"));
  let settled = false;
  let rejectPromise: (error: Error) => void = () => undefined;

  const promise = new Promise<T>((resolve, reject) => {
    rejectPromise = reject;
    worker.on("message", (message: ConversionWorkerMessage) => {
      if (message.id !== id || settled) {
        return;
      }
      if (message.type === "progress") {
        onProgress?.(message.progress, message.message);
        return;
      }
      settled = true;
      if (message.type === "result") {
        resolve(message.result as T);
      } else {
        reject(new Error(message.message));
      }
      void worker.terminate();
    });
    worker.once("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    worker.once("exit", (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`Conversion worker stopped with exit code ${code}.`));
      }
    });
  });

  worker.postMessage({ ...request, id } satisfies ConversionWorkerRequest);
  return {
    id,
    promise,
    async cancel() {
      if (settled) {
        return;
      }
      settled = true;
      rejectPromise(new Error("Conversion cancelled."));
      await worker.terminate();
    },
  };
}

export class ConversionWorkerRunner {
  analyzeHtmlToMarkdown(
    source: string,
    options: HtmlToMarkdownOptions,
    onProgress?: ProgressListener,
  ): ConversionRun<HtmlToMarkdownResult> {
    return startWorker<HtmlToMarkdownResult>(
      { direction: "html-to-markdown", source, options },
      onProgress,
    );
  }

  analyzeMarkdownToHtml(
    source: string,
    options: MarkdownToHtmlOptions,
    onProgress?: ProgressListener,
  ): ConversionRun<MarkdownToHtmlResult> {
    return startWorker<MarkdownToHtmlResult>(
      { direction: "markdown-to-html", source, options },
      onProgress,
    );
  }
}
