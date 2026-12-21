/**
 * Editor action hooks and export helper split out of `state.ts` so every builder state module
 * stays small, focused, and below function-length limits.
 */
import type { useRpc } from "@get-bb/plugin-sdk/app";
import type { ThemeDraft } from "../theme/tokens.ts";
import type {
  AppearanceView,
  rpcContract,
  SaveOutcome,
} from "../themes/contract.ts";
import { slugify } from "../themes/ids.ts";
import { buildCopyCss } from "../themes/theme-css.ts";
import { COPY } from "./copy.ts";
import type { Source, useEditorField } from "./store.ts";

/** Formats the page can download, shared with the menu that asks for them. */
export type ExportFormat = "json" | "css";

const DOWNLOAD_CLEANUP_DELAY_MS = 1000;
const JSON_INDENT = 2;

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

type AppearanceActionDeps = {
  rpc: Rpc;
  appearance: AppearanceView | null;
  source: Source;
  run: (action: () => Promise<void>) => Promise<void>;
  refreshAfterAttempt: (operation: string) => Promise<void>;
  setMessage: (msg: string | null) => void;
  setMissingRestore: (missing: boolean) => void;
};

type ThemeEditActionDeps = {
  rpc: Rpc;
  source: Source;
  draft: ThemeDraft;
  dirty: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  afterSave: (outcome: SaveOutcome, success: string) => Promise<void>;
  open: (id: string) => Promise<void>;
  refreshCatalog: () => Promise<{ activeId: string }>;
  setDraft: (draft: ThemeDraft) => void;
  clearDraft: () => void;
  setError: (val: string | null) => void;
  setMessage: (val: string | null) => void;
  setNotice: ReturnType<typeof useEditorField<"notice">>[1];
};

/** Downloads exactly what Save would write, so an export can be dropped into another bb's theme folder. */
export function downloadThemeExport(
  source: Source,
  draft: ThemeDraft,
  format: ExportFormat,
) {
  const body =
    format === "json"
      ? `${JSON.stringify(draft, null, JSON_INDENT)}\n`
      : buildCopyCss(source.css, draft);
  const blob = new Blob([body], {
    type: format === "json" ? COPY.downloadTypeJson : COPY.downloadTypeCss,
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${slugify(source.label)}.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_CLEANUP_DELAY_MS);
}

/** Appearance apply and restore actions bound to the latest observed server fingerprint. */
export function useAppearanceActions(deps: AppearanceActionDeps) {
  const {
    rpc,
    appearance,
    source,
    run,
    refreshAfterAttempt,
    setMessage,
    setMissingRestore,
  } = deps;

  function useTheme() {
    if (appearance === null) return;
    const observedFingerprint = appearance.fingerprint;
    const themeId = source.id;
    void run(async () => {
      try {
        const result = await rpc.call("useTheme", {
          themeId,
          observedFingerprint,
        });
        if (result.kind !== "applied")
          throw new Error(
            "message" in result ? result.message : COPY.unconfirmed,
          );
        setMessage(COPY.useSuccess);
        setMissingRestore(false);
      } finally {
        await refreshAfterAttempt("use");
      }
    });
  }

  function restore(fallbackToDefault = false) {
    if (
      appearance?.operationId == null ||
      (fallbackToDefault && !window.confirm(COPY.defaultConfirm))
    )
      return;
    const operationId = appearance.operationId;
    void run(async () => {
      try {
        const result = await rpc.call("restoreAppearance", {
          operationId,
          observedFingerprint: appearance.fingerprint,
          fallbackToDefault,
        });
        setMissingRestore(result.kind === "missing");
        if (result.kind !== "restored")
          throw new Error(
            "message" in result ? result.message : COPY.unconfirmed,
          );
        setMessage(
          fallbackToDefault ? COPY.defaultSuccess : COPY.restoreSuccess,
        );
      } finally {
        await refreshAfterAttempt("restore");
      }
    });
  }

  return { useTheme, restore };
}

/** Theme selection, draft discard, save, undo/redo, and delete actions for the active editor draft. */
export function useThemeEditActions(deps: ThemeEditActionDeps) {
  const {
    rpc,
    source,
    draft,
    dirty,
    run,
    afterSave,
    open,
    refreshCatalog,
    setDraft,
    clearDraft,
    setError,
    setMessage,
    setNotice,
  } = deps;

  function select(id: string): boolean {
    if (dirty && !window.confirm(COPY.discard)) return false;
    void run(() => open(id));
    return true;
  }
  function discard() {
    setDraft(structuredClone(source.loaded));
    clearDraft();
    setError(null);
    setMessage(null);
    setNotice(null);
  }
  function overwrite() {
    const { id, hash } = source;
    if (source.kind !== "custom" || hash === null) return;
    const target = draft;
    void run(async () =>
      afterSave(
        await rpc.call("overwriteTheme", {
          id,
          expectedHash: hash,
          draft: target,
        }),
        COPY.saveSuccess,
      ),
    );
  }
  function saveAs(name: string) {
    const sourceId = source.kind === "custom" ? source.id : null;
    const target = draft;
    void run(async () =>
      afterSave(
        await rpc.call("saveThemeAs", { name, sourceId, draft: target }),
        COPY.saveSuccess,
      ),
    );
  }
  function step(direction: "undo" | "redo"): boolean {
    if (source.kind !== "custom") return false;
    if (dirty && !window.confirm(COPY.discard)) return false;
    const { id } = source;
    const undo = direction === "undo";
    void run(async () =>
      afterSave(
        await rpc.call(undo ? "undoTheme" : "redoTheme", { id }),
        undo ? COPY.undone : COPY.redone,
      ),
    );
    return true;
  }
  function remove(): boolean {
    if (
      source.kind !== "custom" ||
      !window.confirm(dirty ? COPY.confirmDeleteDirty : COPY.confirmDelete)
    )
      return false;
    const { id } = source;
    void run(async () => {
      const result = await rpc.call("deleteTheme", { id });
      if (result.kind !== "deleted") throw new Error(result.message);
      const next = await refreshCatalog();
      await open(next.activeId);
      setMessage(COPY.deleted);
    });
    return true;
  }

  return { select, discard, overwrite, saveAs, step, remove };
}
