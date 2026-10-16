export const DOCUMENT_ZOOM_FACTORS = Object.freeze([
  0.5,
  0.67,
  0.8,
  0.9,
  1,
  1.1,
  1.25,
  1.5,
  1.75,
  2,
  2.5,
  3,
]);

export type DocumentZoomDirection = "in" | "out";
export type DocumentZoomAction = DocumentZoomDirection | "reset";

export interface DocumentZoomTarget {
  getZoomFactor(): number;
  setZoomFactor(factor: number): void;
}

interface VisualZoomNavigationTarget {
  loadURL(url: string): Promise<void>;
  setVisualZoomLevelLimits(
    minimumLevel: number,
    maximumLevel: number,
  ): Promise<void>;
}

export async function loadAndLockVisualZoom(
  target: VisualZoomNavigationTarget,
  url: string,
): Promise<void> {
  await target.loadURL(url);
  await target.setVisualZoomLevelLimits(1, 1);
}

export function nextDocumentZoomFactor(
  current: number,
  direction: DocumentZoomDirection,
): number {
  if (!Number.isFinite(current) || current <= 0) {
    throw new TypeError("The current zoom factor must be finite and positive.");
  }
  if (direction !== "in" && direction !== "out") {
    throw new TypeError("The document zoom direction must be in or out.");
  }

  if (direction === "in") {
    return (
      DOCUMENT_ZOOM_FACTORS.find((factor) => factor > current + 0.000_001) ??
      DOCUMENT_ZOOM_FACTORS.at(-1)!
    );
  }

  return (
    [...DOCUMENT_ZOOM_FACTORS]
      .reverse()
      .find((factor) => factor < current - 0.000_001) ??
    DOCUMENT_ZOOM_FACTORS[0]!
  );
}

export function applyDocumentZoom(
  target: DocumentZoomTarget,
  action: DocumentZoomAction,
): number {
  const nextFactor =
    action === "reset"
      ? 1
      : nextDocumentZoomFactor(target.getZoomFactor(), action);
  target.setZoomFactor(nextFactor);
  return nextFactor;
}
