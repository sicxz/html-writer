import type { MessageBoxOptions } from "electron";

function singleLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/gu, " ").trim();
}

export function conflictDiscardDialog(
  documentName: string,
): MessageBoxOptions {
  return {
    type: "warning",
    buttons: ["Cancel", "Discard My Changes and Reload"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: "Reload changed document?",
    message: `“${singleLine(documentName)}” changed outside HTML Writer.`,
    detail:
      "Reloading keeps the version on disk and permanently discards your unsaved edits. Choose Save a Copy instead if you want to keep them.",
  };
}
