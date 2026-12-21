import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";
import { describeError } from "../shared/describe-error.ts";
import { sameDraft } from "../theme/schema.ts";
import type {
  rpcContract,
  SaveOutcome,
  ThemeView,
} from "../themes/contract.ts";
import { COPY } from "./copy.ts";
import { useDraftPersistence } from "./draft-persistence.ts";
import { LOG_PREFIX } from "./log.ts";
import { sourceFromView, unaskableView } from "./source.ts";
import {
  downloadThemeExport,
  type ExportFormat,
  useAppearanceActions,
  useThemeEditActions,
} from "./state-actions.ts";
import {
  INITIAL_SOURCE,
  readEditor,
  type Source,
  useEditorField,
} from "./store.ts";

export { TABS, type Tab } from "./store.ts";

const FOCUS_EVENT = "focus";
const pending = { current: false };
type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

type CoreSyncDeps = {
  rpc: Rpc;
  clearDraft: () => void;
  setDraft: ReturnType<typeof useEditorField<"draft">>[1];
  setSource: ReturnType<typeof useEditorField<"source">>[1];
  setCatalog: ReturnType<typeof useEditorField<"catalog">>[1];
  setHistory: ReturnType<typeof useEditorField<"history">>[1];
  setBusy: ReturnType<typeof useEditorField<"busy">>[1];
  setNotice: ReturnType<typeof useEditorField<"notice">>[1];
  setMessage: ReturnType<typeof useEditorField<"message">>[1];
  setError: ReturnType<typeof useEditorField<"error">>[1];
  setAppearance: ReturnType<typeof useEditorField<"appearance">>[1];
};

/**
 * Keeps the dropdown, the appearance and the open theme's history current:
 * read on mount and again whenever the page regains focus, because themes
 * are files other windows and tools can change.
 */
function useLiveCatalog(rpc: Rpc) {
  const [, setCatalog] = useEditorField("catalog");
  const [, setAppearance] = useEditorField("appearance");
  const [, setHistory] = useEditorField("history");
  const [, setError] = useEditorField("error");
  useEffect(() => {
    let active = true;
    const deliver = <T>(request: Promise<T>, apply: (value: T) => void) =>
      void request.then(
        (value) => {
          if (active) apply(value);
        },
        (cause) => {
          if (active) setError(describeError(cause));
        },
      );
    const load = () => {
      deliver(rpc.call("listThemes", {}), setCatalog);
      deliver(rpc.call("getAppearance", {}), setAppearance);
      const open = readEditor("source");
      if (open.kind === "custom")
        deliver(rpc.call("getThemeHistory", { id: open.id }), (value) => {
          if (readEditor("source") === open) setHistory(value);
        });
    };
    load();
    window.addEventListener(FOCUS_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener(FOCUS_EVENT, load);
    };
  }, [rpc, setCatalog, setAppearance, setHistory, setError]);
}

function useInitialActiveThemeSync({
  phase,
  activeId,
  run,
  loadView,
  adopt,
  refreshHistory,
}: {
  phase: string;
  activeId: string | undefined;
  run: (action: () => Promise<void>) => Promise<void>;
  loadView: (id: string) => Promise<ThemeView>;
  adopt: (view: ThemeView) => Source;
  refreshHistory: (next: Source) => Promise<void>;
}) {
  useEffect(() => {
    if (
      phase !== "ready" ||
      activeId === undefined ||
      readEditor("source") !== INITIAL_SOURCE ||
      !sameDraft(readEditor("draft"), INITIAL_SOURCE.loaded)
    )
      return;
    const startDraft = readEditor("draft");
    void run(async () => {
      const view = await loadView(activeId);
      // The user may have edited while the theme loaded; their edit wins over this default, as it does over a restored draft.
      if (
        readEditor("draft") !== startDraft ||
        readEditor("source") !== INITIAL_SOURCE
      )
        return;
      await refreshHistory(adopt(view));
    });
  }, [phase, activeId, run, loadView, adopt, refreshHistory]);
}

function useBuilderCoreSync(deps: CoreSyncDeps) {
  const {
    rpc,
    clearDraft,
    setDraft,
    setSource,
    setCatalog,
    setHistory,
    setBusy,
    setNotice,
    setMessage,
    setError,
    setAppearance,
  } = deps;

  async function refreshCatalog() {
    const next = await rpc.call("listThemes", {});
    setCatalog(next);
    return next;
  }
  async function refreshHistory(next: Source) {
    setHistory(
      next.kind === "custom"
        ? await rpc.call("getThemeHistory", { id: next.id })
        : null,
    );
  }
  async function refreshAfterAttempt(operation: string) {
    try {
      setAppearance(await rpc.call("getAppearance", {}));
      await refreshCatalog();
    } catch (cause) {
      console.warn(`${LOG_PREFIX} refresh failed`, {
        operation,
        cause: describeError(cause),
      });
    }
  }
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function adopt(view: ThemeView): Source {
    const next = sourceFromView(view);
    setSource(next);
    setDraft(structuredClone(next.loaded));
    clearDraft();
    return next;
  }
  async function loadView(id: string): Promise<ThemeView> {
    return unaskableView(id) ?? (await rpc.call("getTheme", { id }));
  }
  async function open(id: string) {
    await refreshHistory(adopt(await loadView(id)));
  }
  async function afterSave(outcome: SaveOutcome, success: string) {
    try {
      if (outcome.kind !== "saved") throw new Error(outcome.message);
      const next = adopt(outcome.theme);
      setMessage(
        outcome.repaint === "unconfirmed"
          ? `${success} ${COPY.repaintUnconfirmed}`
          : success,
      );
      await refreshHistory(next);
    } finally {
      await refreshAfterAttempt("save");
    }
  }

  return {
    refreshCatalog,
    refreshHistory,
    refreshAfterAttempt,
    run,
    adopt,
    loadView,
    open,
    afterSave,
  };
}

/**
 * The page's one working copy of a bb theme and every action on it. Opening
 * a theme copies it into the editor; Overwrite and Save as new are the only
 * ways the copy reaches disk.
 */
export function useBuilderState() {
  const rpc = useRpc<typeof rpcContract>();
  const [tab, setTab] = useEditorField("tab");
  const [mode, setMode] = useEditorField("mode");
  const [draft, setDraft] = useEditorField("draft");
  const [source, setSource] = useEditorField("source");
  const [catalog, setCatalog] = useEditorField("catalog");
  const [history, setHistory] = useEditorField("history");
  const [busy, setBusy] = useEditorField("busy");
  const [notice, setNotice] = useEditorField("notice");
  const [message, setMessage] = useEditorField("message");
  const [error, setError] = useEditorField("error");
  const [appearance, setAppearance] = useEditorField("appearance");
  const [missingRestore, setMissingRestore] = useEditorField("missingRestore");
  const dirty = !sameDraft(draft, source.loaded);
  const { clearDraft, phase } = useDraftPersistence({ dirty });
  useLiveCatalog(rpc);

  const core = useBuilderCoreSync({
    rpc,
    clearDraft,
    setDraft,
    setSource,
    setCatalog,
    setHistory,
    setBusy,
    setNotice,
    setMessage,
    setError,
    setAppearance,
  });

  useInitialActiveThemeSync({
    phase,
    activeId: catalog?.activeId,
    run: core.run,
    loadView: core.loadView,
    adopt: core.adopt,
    refreshHistory: core.refreshHistory,
  });

  const themeActions = useThemeEditActions({
    rpc,
    source,
    draft,
    dirty,
    run: core.run,
    afterSave: core.afterSave,
    open: core.open,
    refreshCatalog: core.refreshCatalog,
    setDraft,
    clearDraft,
    setError,
    setMessage,
    setNotice,
  });
  const appearanceActions = useAppearanceActions({
    rpc,
    appearance,
    source,
    run: core.run,
    refreshAfterAttempt: core.refreshAfterAttempt,
    setMessage,
    setMissingRestore,
  });

  return {
    tab,
    setTab,
    notice,
    discard: themeActions.discard,
    mode,
    setMode,
    draft,
    setDraft,
    source,
    catalog,
    history,
    dirty,
    busy,
    message,
    error,
    select: themeActions.select,
    overwrite: themeActions.overwrite,
    saveAs: themeActions.saveAs,
    undo: () => themeActions.step("undo"),
    redo: () => themeActions.step("redo"),
    useTheme: appearanceActions.useTheme,
    remove: themeActions.remove,
    download: (format: ExportFormat) =>
      downloadThemeExport(source, draft, format),
    appearance,
    missingRestore,
    restore: appearanceActions.restore,
  };
}
