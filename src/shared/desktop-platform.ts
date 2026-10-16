import type { DesktopPlatform } from "./contracts";

export function desktopPlatformFromNode(platform: string): DesktopPlatform {
  if (platform === "darwin") {
    return "macos";
  }
  if (platform === "win32") {
    return "windows";
  }
  return "other";
}

export function formatShortcutLabel(
  platform: DesktopPlatform,
  shortcut: { key: string; shift?: boolean; alt?: boolean },
): string {
  if (platform === "macos") {
    return (
      (shortcut.alt ? "⌥" : "") +
      (shortcut.shift ? "⇧" : "") +
      "⌘" +
      shortcut.key
    );
  }
  return [
    "Ctrl",
    ...(shortcut.alt ? ["Alt"] : []),
    ...(shortcut.shift ? ["Shift"] : []),
    shortcut.key,
  ].join("+");
}
