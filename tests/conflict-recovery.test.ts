import { describe, expect, it } from "vitest";

import { conflictDiscardDialog } from "../src/main/conflict-recovery";

describe("external-conflict recovery", () => {
  it("makes cancellation the safe default and names the destructive result", () => {
    expect(conflictDiscardDialog("Client brief.html")).toEqual({
      type: "warning",
      buttons: ["Cancel", "Discard My Changes and Reload"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: "Reload changed document?",
      message: "“Client brief.html” changed outside HTML Writer.",
      detail:
        "Reloading keeps the version on disk and permanently discards your unsaved edits. Choose Save a Copy instead if you want to keep them.",
    });
  });

  it("normalizes unsafe display names to a single readable line", () => {
    expect(conflictDiscardDialog("draft\nrenamed.html").message).toBe(
      "“draft renamed.html” changed outside HTML Writer.",
    );
  });
});
