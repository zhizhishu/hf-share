// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the panel anatomy (52px title header, 待处理 / 已完成 chips, checkbox row, "source subject"
//     line, optional due date, X to remove) follows src/components/MailTodos.tsx:87-146
//     (read-only); `--waftmail-*` → `--mail-*`, `waftmail-*` → `mail-*`
//   - changes: WaftMail stored a separate `MailTodo` table and required AI extraction to create
//     one. ClawEmail's todo is a field of the mail State (`state.todo = {status,title,dueAt}`),
//     so this panel is a pure view over `items` + `getState` and writes only through
//     `onAction(key, {type:"todo", …})`. Nothing here calls AI, invents a mailKey, or keeps a
//     second todo list: complete / reopen / rename / clear all go through the same App callback.
//   - changes: creating a todo uses the currently selected mail (`selected`); with no usable
//     selection the panel explains "select a mail first" instead of opening a whole-mailbox
//     picker or fabricating a key. Titles default to the source subject; the due date is local
//     noon of the chosen day converted to UTC ms (null = no due date).
//   - changes: the source row calls `onOpen(key)` so a todo whose mail is outside the current
//     list can still be opened by key; a mail that cannot be resolved is reported by App.
//   - changes: the 待处理 / 已完成 choice is UI state and survives remounts (sessionStorage);
//     loading and error are separate states (an error offers 重试, never a fake empty list), and
//     the scroller (not the wrapper) carries the 390px safe-area bottom padding.
// Upstream project: github.com/peng2132/WaftMail — src/components/MailTodos.tsx (Apache-2.0).

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { CalendarDays, Check, ListTodo, Pencil, Plus, RefreshCw, X } from "lucide-react";

import type { State } from "../../../shared/mail-contracts";
import { usePrefs } from "../i18n";
import { cn } from "../lib/cn";
import { EASE_APPLE } from "../lib/motion";
import { relativeMailTime } from "../lib/shellMail";
import type { MailListRow, OnMailAction } from "../store/types";
import { AnimatedNumber } from "./motion/AnimatedNumber";
import { PressButton } from "./motion/PressButton";

export interface MailTodosProps {
  /** Rows of the current scope that carry a todo (App derives them from the state map). */
  items: MailListRow[];
  getState: (key: string) => State | undefined;
  /** The mail currently selected in the list; the default source for a new todo. */
  selected: MailListRow | null;
  onAction: OnMailAction;
  /** Opens the source mail by its stable key (may not be in the current page). */
  onOpen: (key: string) => void;
  loading?: boolean;
  error?: string | null;
  onRefresh: () => void;
}

const COPY = {
  zh: {
    title: "待办事项",
    pending: "待处理",
    completed: "已完成",
    newTodo: "新建待办",
    refresh: "刷新待办",
    retry: "重试",
    loading: "正在加载待办…",
    emptyPending: "暂无待办",
    emptyCompleted: "还没有已完成的待办",
    emptyHint: "先在邮件列表选中一封邮件，再点「新建待办」。",
    needSelection: "先在邮件列表选中一封邮件，再新建待办。",
    needKey: "这封邮件没有稳定标识，无法保存待办；换一封有来源的邮件试试。",
    unreadable: "来源邮件暂时读不到，但待办仍可处理。",
    noSubject: "(无主题)",
    due: "到期",
    titleLabel: "待办标题",
    titlePlaceholder: "要做什么？",
    dueLabel: "到期日（可选）",
    save: "保存",
    saving: "保存中…",
    cancel: "取消",
    edit: "编辑待办",
    remove: "移除待办",
    complete: "完成「{0}」",
    reopen: "重新打开「{0}」",
    openSource: "打开来源邮件",
    failed: "待办没有保存成功，请重试。"
  },
  en: {
    title: "Todos",
    pending: "Open",
    completed: "Done",
    newTodo: "New todo",
    refresh: "Refresh todos",
    retry: "Retry",
    loading: "Loading todos…",
    emptyPending: "No todos",
    emptyCompleted: "Nothing completed yet",
    emptyHint: "Select a mail in the list, then use “New todo”.",
    needSelection: "Select a mail in the list first, then create a todo.",
    needKey: "This mail has no stable identity, so a todo cannot be saved. Try another mail.",
    unreadable: "The source mail could not be read, but the todo still works.",
    noSubject: "(no subject)",
    due: "Due",
    titleLabel: "Todo title",
    titlePlaceholder: "What needs doing?",
    dueLabel: "Due date (optional)",
    save: "Save",
    saving: "Saving…",
    cancel: "Cancel",
    edit: "Edit todo",
    remove: "Remove todo",
    complete: "Complete “{0}”",
    reopen: "Reopen “{0}”",
    openSource: "Open source mail",
    failed: "The todo was not saved. Please try again."
  }
} as const;

type Copy = { readonly [K in keyof typeof COPY.zh]: string };

const SHOW_DONE_KEY = "claw.todos.showDone";

function readShowDone(): boolean {
  try {
    return sessionStorage.getItem(SHOW_DONE_KEY) === "1";
  } catch {
    return false;
  }
}

function cacheShowDone(value: boolean): void {
  try {
    sessionStorage.setItem(SHOW_DONE_KEY, value ? "1" : "0");
  } catch {
    // Best effort only.
  }
}

/** `YYYY-MM-DD` (local day) → UTC ms at local noon, so a date never slips a day across zones. */
function dateInputToMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  const ms = new Date(year, month - 1, day, 12, 0, 0, 0).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function msToDateInput(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

type TodoEntry = { row: MailListRow; key: string; state: State };

type Editor = {
  mode: "create" | "edit";
  key: string;
  status: "open" | "done";
  title: string;
  due: string;
};

export function MailTodos({
  items,
  getState,
  selected,
  onAction,
  onOpen,
  loading = false,
  error = null,
  onRefresh
}: MailTodosProps) {
  const prefs = usePrefs();
  const lang: "zh" | "en" = prefs.lang === "en" ? "en" : "zh";
  const copy: Copy = COPY[lang];
  const now = Date.now();

  const [showDone, setShowDone] = useState<boolean>(readShowDone);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorError, setEditorError] = useState("");
  const [notice, setNotice] = useState("");
  const [pendingKeys, setPendingKeys] = useState<Record<string, true>>({});
  // Synchronous guard: two clicks in the same tick must not dispatch the same todo twice.
  const pendingRef = useRef<Record<string, true>>({});

  useEffect(() => {
    cacheShowDone(showDone);
  }, [showDone]);

  const entries = useMemo<TodoEntry[]>(() => {
    const out: TodoEntry[] = [];
    for (const row of items) {
      const key = row.mailKey;
      if (!key) continue;
      const state = getState(key);
      if (!state || state.todo.status === "none") continue;
      out.push({ row, key, state });
    }
    return out;
  }, [items, getState]);

  const openEntries = entries.filter((entry) => entry.state.todo.status === "open");
  const doneEntries = entries.filter((entry) => entry.state.todo.status === "done");
  const visible = showDone ? doneEntries : openEntries;

  const runTodo = async (
    key: string,
    title: string,
    dueAt: number | null,
    status: "open" | "done" | "none"
  ): Promise<boolean> => {
    if (pendingRef.current[key]) return false;
    pendingRef.current[key] = true;
    setPendingKeys((current) => ({ ...current, [key]: true }));
    try {
      const result =
        status === "none"
          ? await onAction(key, { type: "todo", todo: { status: "none", title: "", dueAt: null } })
          : await onAction(key, { type: "todo", todo: { status, title, dueAt } });
      return result === "applied";
    } catch {
      return false;
    } finally {
      delete pendingRef.current[key];
      setPendingKeys((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  };

  const startCreate = () => {
    setNotice("");
    setEditorError("");
    if (!selected) {
      setEditor(null);
      setNotice(copy.needSelection);
      return;
    }
    if (!selected.mailKey) {
      setEditor(null);
      setNotice(copy.needKey);
      return;
    }
    const state = getState(selected.mailKey);
    const existing = state && state.todo.status !== "none" ? state.todo : null;
    setEditor({
      mode: "create",
      key: selected.mailKey,
      status: existing?.status === "done" ? "done" : "open",
      title: existing?.title || selected.subject || "",
      due: msToDateInput(existing?.dueAt ?? null)
    });
  };

  const startEdit = (entry: TodoEntry) => {
    setNotice("");
    setEditorError("");
    setEditor({
      mode: "edit",
      key: entry.key,
      status: entry.state.todo.status === "done" ? "done" : "open",
      title: entry.state.todo.title,
      due: msToDateInput(entry.state.todo.dueAt)
    });
  };

  const saveEditor = async () => {
    if (!editor || editorBusy) return;
    const title = editor.title.trim();
    if (!title) {
      setEditorError(lang === "zh" ? "请填写待办标题。" : "Please enter a todo title.");
      return;
    }
    setEditorBusy(true);
    setEditorError("");
    const ok = await runTodo(editor.key, title, dateInputToMs(editor.due), editor.status);
    setEditorBusy(false);
    if (ok) setEditor(null);
    else setEditorError(copy.failed);
  };

  const toggleDone = async (entry: TodoEntry) => {
    const status = entry.state.todo.status === "done" ? "open" : "done";
    await runTodo(entry.key, entry.state.todo.title, entry.state.todo.dueAt, status);
  };

  const removeTodo = async (entry: TodoEntry) => {
    await runTodo(entry.key, entry.state.todo.title, entry.state.todo.dueAt, "none");
  };

  return (
    <section
      data-mail-todos
      aria-label={copy.title}
      className="relative flex h-full min-w-0 flex-col border-r border-[var(--mail-border)] bg-[var(--mail-list-bg)]"
    >
      {/* ---------- 52px title bar ---------- */}
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <h1 className="truncate text-[15px] font-semibold tracking-[-0.02em] text-[var(--mail-ink)]">
            {copy.title}
          </h1>
          <AnimatedNumber value={visible.length} className="text-[11px] text-[var(--mail-ink-3)]" />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <PressButton size="icon" tooltip={copy.newTodo} onClick={startCreate}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          </PressButton>
          <PressButton size="icon" tooltip={copy.refresh} onClick={onRefresh}>
            <RefreshCw
              className={cn("h-3.5 w-3.5", loading && "animate-spin text-[var(--mail-accent)]")}
              aria-hidden="true"
            />
          </PressButton>
        </div>
      </div>

      {/* ---------- Open / done chips ---------- */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--mail-border-subtle)] px-3 pb-2">
        {[false, true].map((done) => (
          <button
            key={String(done)}
            type="button"
            aria-pressed={showDone === done}
            onClick={() => setShowDone(done)}
            className={cn(
              "min-h-6 rounded-full px-2.5 text-[11px] font-medium transition-colors press-scale cursor-default",
              showDone === done
                ? "bg-[var(--mail-wash-strong)] text-[var(--mail-ink)]"
                : "text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink-2)]"
            )}
          >
            {done ? copy.completed : copy.pending}
            <span className="ml-1 tabular-nums">
              {done ? doneEntries.length : openEntries.length}
            </span>
          </button>
        ))}
      </div>

      {/* ---------- Inline editor (manual creation: no AI, no second picker) ---------- */}
      <AnimatePresence initial={false}>
        {editor ? (
          <motion.div
            key="todo-editor"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.16, ease: EASE_APPLE }}
            className="shrink-0 overflow-hidden"
          >
            <form
              className="mx-2.5 mt-2 space-y-2 rounded-xl border border-[var(--mail-border)] bg-[var(--mail-surface)] p-2.5"
              onSubmit={(event) => {
                event.preventDefault();
                void saveEditor();
              }}
            >
              <label className="block text-[10.5px] font-medium text-[var(--mail-ink-3)]">
                {copy.titleLabel}
                <input
                  value={editor.title}
                  onChange={(event) => setEditor({ ...editor, title: event.target.value })}
                  placeholder={copy.titlePlaceholder}
                  maxLength={500}
                  autoFocus
                  className="mt-1 h-8 w-full rounded-lg border border-[var(--mail-border)] bg-transparent px-2 text-[12.5px] text-[var(--mail-ink)] outline-none focus:border-[var(--mail-accent)]"
                />
              </label>
              <label className="block text-[10.5px] font-medium text-[var(--mail-ink-3)]">
                {copy.dueLabel}
                <input
                  type="date"
                  value={editor.due}
                  onChange={(event) => setEditor({ ...editor, due: event.target.value })}
                  className="mt-1 h-8 w-full rounded-lg border border-[var(--mail-border)] bg-transparent px-2 text-[12.5px] text-[var(--mail-ink)] outline-none focus:border-[var(--mail-accent)]"
                />
              </label>
              {editorError ? (
                <p role="alert" className="text-[11px] text-[var(--mail-red)]">
                  {editorError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setEditor(null)}
                  disabled={editorBusy}
                  className="h-7 rounded-lg px-2.5 text-[11.5px] font-medium text-[var(--mail-ink-2)] hover:bg-[var(--mail-wash)] disabled:opacity-40"
                >
                  {copy.cancel}
                </button>
                <button
                  type="submit"
                  disabled={editorBusy}
                  className="h-7 rounded-lg bg-[var(--mail-accent)] px-3 text-[11.5px] font-medium text-white shadow-[var(--mail-shadow-sm)] disabled:opacity-40"
                >
                  {editorBusy ? copy.saving : copy.save}
                </button>
              </div>
            </form>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {notice ? (
        <p role="status" className="mx-3 mt-2 text-[11.5px] leading-snug text-[var(--mail-ink-3)]">
          {notice}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="mx-2.5 mt-2 flex items-center justify-between gap-2 rounded-[10px] border border-[rgba(229,72,77,0.22)] bg-[rgba(229,72,77,0.07)] px-3 py-2 text-[11.5px] text-[var(--mail-red)]"
        >
          <span className="min-w-0 truncate" title={error}>
            {error}
          </span>
          <button type="button" onClick={onRefresh} className="shrink-0 font-medium underline-offset-2 hover:underline">
            {copy.retry}
          </button>
        </div>
      ) : null}

      {/* ---------- The list scroller owns the mobile safe-area padding ---------- */}
      {loading && entries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-8 text-[12.5px] text-[var(--mail-ink-3)]" role="status">
          {copy.loading}
        </div>
      ) : visible.length === 0 && !error ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <div className="mb-2.5 grid h-10 w-10 place-items-center rounded-2xl bg-[var(--mail-wash)]">
            <ListTodo className="h-4 w-4 text-[var(--mail-ink-3)]" aria-hidden="true" />
          </div>
          <div className="text-[13px] font-medium text-[var(--mail-ink-2)]">
            {showDone ? copy.emptyCompleted : copy.emptyPending}
          </div>
          {!showDone ? (
            <>
              <div className="mt-1 max-w-[30ch] text-[11.5px] leading-relaxed text-[var(--mail-ink-3)]">
                {copy.emptyHint}
              </div>
              <button
                type="button"
                onClick={startCreate}
                className="mt-2.5 inline-flex items-center gap-1 rounded-full bg-[var(--mail-wash)] px-3 py-1 text-[11.5px] font-medium text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] press-scale cursor-default"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {copy.newTodo}
              </button>
            </>
          ) : null}
        </div>
      ) : (
        <div className="mail-scroll mail-list-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2">
          <ul className="space-y-1">
            {visible.map((entry) => {
              const { row, key, state } = entry;
              const done = state.todo.status === "done";
              const pending = Boolean(pendingKeys[key]);
              return (
                <li
                  key={key}
                  className={cn(
                    "flex min-w-0 items-start gap-1 rounded-xl border px-1.5",
                    done
                      ? "border-transparent hover:bg-[var(--mail-wash)]"
                      : "border-[var(--mail-border-subtle)] bg-[var(--mail-surface)] hover:bg-[var(--mail-wash)]"
                  )}
                >
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void toggleDone(entry)}
                    aria-label={(done ? copy.reopen : copy.complete).replace("{0}", state.todo.title)}
                    aria-pressed={done}
                    className="mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-lg hover:bg-[var(--mail-wash-strong)] disabled:opacity-40"
                  >
                    <span
                      className={cn(
                        "grid h-[17px] w-[17px] place-items-center rounded-full border",
                        done
                          ? "border-[var(--mail-accent)] bg-[var(--mail-accent)] text-white"
                          : "border-[var(--mail-border-strong)]"
                      )}
                    >
                      {done ? <Check className="h-3 w-3" aria-hidden="true" /> : null}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onOpen(key)}
                    title={copy.openSource}
                    className="min-w-0 flex-1 rounded-lg py-2 text-left cursor-default"
                  >
                    <span
                      className={cn(
                        "block break-words text-[13px] font-medium leading-snug",
                        done ? "text-[var(--mail-ink-3)] line-through" : "text-[var(--mail-ink)]"
                      )}
                    >
                      {state.todo.title || copy.noSubject}
                    </span>
                    <span
                      className="mt-1 block truncate text-[11.5px] text-[var(--mail-ink-3)]"
                      title={row.subject || copy.noSubject}
                    >
                      {row.subject || copy.noSubject}
                    </span>
                    <span className="mt-1 flex items-center gap-2 text-[11px] text-[var(--mail-ink-3)]">
                      {state.todo.dueAt !== null ? (
                        <span className="inline-flex min-w-0 items-center gap-1 text-[var(--mail-ink-2)]">
                          <CalendarDays className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">
                            {copy.due} ·{" "}
                            {new Date(state.todo.dueAt).toLocaleDateString(lang === "en" ? "en" : "zh-CN")}
                          </span>
                        </span>
                      ) : null}
                      <span className="truncate">{relativeMailTime(row.receivedAtMs ?? state.updatedAt, now, lang)}</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => startEdit(entry)}
                    aria-label={copy.edit}
                    title={copy.edit}
                    className="mt-1 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] disabled:opacity-40"
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void removeTodo(entry)}
                    aria-label={copy.remove}
                    title={copy.remove}
                    className="mt-1 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-red)] disabled:opacity-40"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

export default MailTodos;
