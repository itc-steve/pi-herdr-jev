/** Bind a live ExtensionContext for notifications; no Herd footer/chip is published. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type UiHandle = Pick<ExtensionContext, "ui" | "hasUI">;

// Painted by older versions; clearing on bind clears stale footers after /reload.
const LEGACY_STATUS_KEY = "herd";
const LEGACY_WIDGET_KEYS = ["herd", "herd-tasks"];

export type HerdUiBinder = {
  /** Capture live UI from session_start / tool / command and clear legacy footer keys. */
  bind(ctx: UiHandle): void;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  clear(): void;
  /** Last bound ctx, if any. */
  bound(): UiHandle | undefined;
};

export function createHerdUiBinder(): HerdUiBinder {
  let boundCtx: UiHandle | undefined;

  function canUi(): boolean {
    return Boolean(boundCtx?.hasUI && boundCtx.ui);
  }

  function clearLegacy() {
    if (!canUi()) return;
    try {
      const ui = boundCtx!.ui;
      ui.setStatus(LEGACY_STATUS_KEY, undefined);
      for (const key of LEGACY_WIDGET_KEYS) ui.setWidget(key, undefined);
    } catch {
      /* stale ui after reload */
    }
  }

  return {
    bind(ctx) {
      boundCtx = ctx;
      clearLegacy();
    },
    bound: () => boundCtx,
    notify(message, type = "info") {
      if (!canUi()) return;
      try {
        boundCtx!.ui.notify(message, type);
      } catch {
        /* ignore */
      }
    },
    clear() {
      clearLegacy();
    },
  };
}

/** Keep herd + herdr tools armed after reload / tool pruning. */
export function ensureHerdToolsActive(
  pi: {
    getActiveTools?: () => string[];
    setActiveTools?: (tools: string[]) => void;
  },
  toolNames: string[] = ["herd", "herdr"],
): void {
  const get = pi.getActiveTools?.bind(pi);
  const set = pi.setActiveTools?.bind(pi);
  if (!get || !set) return;
  try {
    const active = get();
    const missing = toolNames.filter((n) => !active.includes(n));
    if (missing.length) set([...active, ...missing]);
  } catch {
    /* older pi without these APIs */
  }
}
