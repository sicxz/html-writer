import { parentPort } from "node:worker_threads";

import {
  analyzeHtmlToMarkdown,
  analyzeMarkdownToHtml,
  type HtmlToMarkdownOptions,
  type MarkdownToHtmlOptions,
} from "./main/conversion-engine";

export interface ConversionWorkerRequest {
  id: string;
  direction: "html-to-markdown" | "markdown-to-html";
  source: string;
  options: HtmlToMarkdownOptions | MarkdownToHtmlOptions;
}

export type ConversionWorkerMessage =
  | { id: string; type: "progress"; progress: number; message: string }
  | {
      id: string;
      type: "result";
      result:
        | ReturnType<typeof analyzeHtmlToMarkdown>
        | ReturnType<typeof analyzeMarkdownToHtml>;
    }
  | { id: string; type: "error"; message: string };

if (!parentPort) {
  throw new Error("The conversion worker requires a parent port.");
}

const workerPort = parentPort;

workerPort.on("message", (request: ConversionWorkerRequest) => {
  try {
    workerPort.postMessage({
      id: request.id,
      type: "progress",
      progress: 15,
      message: "Parsing source…",
    } satisfies ConversionWorkerMessage);
    const result =
      request.direction === "html-to-markdown"
        ? analyzeHtmlToMarkdown(
            request.source,
            request.options as HtmlToMarkdownOptions,
          )
        : analyzeMarkdownToHtml(
            request.source,
            request.options as MarkdownToHtmlOptions,
          );
    workerPort.postMessage({
      id: request.id,
      type: "progress",
      progress: 90,
      message: "Preparing preview…",
    } satisfies ConversionWorkerMessage);
    workerPort.postMessage({
      id: request.id,
      type: "result",
      result,
    } satisfies ConversionWorkerMessage);
  } catch (error) {
    workerPort.postMessage({
      id: request.id,
      type: "error",
      message: error instanceof Error ? error.message : "Conversion failed.",
    } satisfies ConversionWorkerMessage);
  }
});
