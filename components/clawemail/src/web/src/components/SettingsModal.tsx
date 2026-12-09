// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the shell keeps src/components/SettingsModal.tsx's shape (frosted system-settings sidebar, spring
//     nav pill, per-tab fade) and builds every page from the SettingsRows cards ported next door. The
//     dialog itself is the shared <ModalDialog> (Radix Dialog + motion/react, data-ignore-keyboard,
//     opener focus captured in onOpenAutoFocus and restored in onCloseAutoFocus), so this file owns no
//     dialog chrome and no focus bookkeeping of its own
//   - changes: ClawEmail has no Tauri, no zustand settings store and no product branding. The eleven
//     upstream pages collapse to the five surfaces this product actually has (general / sources /
//     egress / ai / security); theme + language arrive as props because the caller owns PrefsProvider,
//     and every control talks to the existing /api/* contracts through ./api instead of @/lib/tauri
//   - changes: upstream toast()/confirm() flows became inline notes and inline confirm rows (this build
//     mounts no <Toaster/>); every surface reads the shared --mail-* token set declared in
//     styles/index.css, so this file invents no palette of its own. Claw and AI secrets are pulled from
//     /api/secrets only when the operator asks to reveal or copy them, and a rejected clipboard write is
//     reported as a visible error instead of failing silently
//   - changes: the egress page keeps the editable /ext credentials and adds a compact usage disclosure
//     generated from the live extBaseUrl() (origin + API base + pathPrefix) rather than mounting the
//     legacy DocsModal; AiReplySettings / WebDav / updater / translation / shortcut / account pages are
//     not ported because no such backend exists here
// Upstream project: github.com/peng2132/WaftMail — src/components/SettingsModal.tsx,
// src/components/ModalDialog.tsx, src/components/AiReplySettings.tsx (Apache-2.0).
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from "react";
import { motion } from "motion/react";
import {
  Check,
  ChevronsUpDown,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Share2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  X,
} from "lucide-react";

import {
  accessAction,
  addCfProvider,
  AI_CONFIG_CHANGED_EVENT,
  clearAiConfig,
  deleteCfProvider,
  disconnectClaw,
  extBaseUrl,
  fetchAccess,
  fetchAiConfig,
  fetchAiModels,
  fetchCfProviders,
  fetchCfStatus,
  fetchClawAuthStatus,
  fetchExtConfig,
  fetchSecrets,
  notifyAiConfigChanged,
  refreshClawConnection,
  saveAiConfig,
  saveExtConfig,
  sendClawLoginCode,
  updateCfProvider,
  verifyClawLoginCode,
  type AccessState,
  type AiConfigStatus,
  type ClawAuthStatus,
  type ExtConfig,
  type TempProviderPublic,
  type TempProviderType,
} from "../api";
import { copyText as writeClipboard } from "../lib/clipboard";
import { cn } from "../lib/cn";
import { SPRING_SNAPPY, TRANSITION_FAST } from "../lib/motion";
import { runEmailSecuritySelfTest, type SecuritySelfTestReport } from "../lib/security";
import type { MailPreferences, SettingsModalProps, SettingsModalTab } from "../store/types";
import { ModalDialog } from "./ModalDialog";
import { SettingsCard, SettingsSelectRow, SettingsToggleRow } from "./SettingsRows";

/* ------------------------------------------------------------------ contract */

// Props / Tab 联合只定义一次：store/types.ts（E2 冻结）。这里只 re-export 名字，
// 不再并列第二份 DTO；CommandPalette 的旧名字 SettingsTab 保留为同一个联合的别名。
export type { SettingsModalProps, SettingsModalTab };
export type SettingsTab = SettingsModalTab;

/* ------------------------------------------------------------------- helpers */

type Bi = (zh: string, en: string) => string;

function makeBi(lang: "zh" | "en"): Bi {
  return (zh, en) => (lang === "zh" ? zh : en);
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function maskSecret(value: string): string {
  if (value.length <= 8) return "••••••";
  return `${value.slice(0, 4)}••••••${value.slice(-3)}`;
}

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mail-accent)]";

const TITLE_CLASS = "block text-[13px] leading-snug text-[var(--mail-ink)]";
const HINT_CLASS = "mt-0.5 text-[11px] leading-snug text-[var(--mail-ink-3)]";
const LABEL_CLASS = "block text-[11px] text-[var(--mail-ink-3)]";

const INPUT_CLASS = cn(
  "h-8 w-full min-w-0 rounded-[8px] border border-[var(--mail-border)] bg-[var(--mail-settings-bg)]",
  "px-2.5 text-[12.5px] text-[var(--mail-ink)] outline-none transition-colors",
  "placeholder:text-[var(--mail-ink-3)] focus:border-[var(--mail-accent)]",
  FOCUS_RING,
);

const SELECT_CLASS = cn(
  "h-[28px] max-w-full appearance-none rounded-[7px] bg-[var(--mail-settings-control)] pl-3 pr-7",
  "text-[12.5px] text-[var(--mail-ink)] transition-colors hover:bg-[var(--mail-settings-control-hover)]",
  "cursor-pointer",
  FOCUS_RING,
);

type ButtonTone = "primary" | "plain" | "subtle" | "danger";

const BUTTON_BASE = cn(
  "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[8px]",
  "px-2.5 text-[12px] leading-none transition-colors",
  "disabled:pointer-events-none disabled:opacity-45",
  FOCUS_RING,
);

const BUTTON_TONE: Record<ButtonTone, string> = {
  primary: "bg-[var(--mail-accent-soft)] text-[var(--mail-ink)] hover:bg-[var(--mail-wash)]",
  plain:
    "bg-[var(--mail-settings-control)] text-[var(--mail-ink)] hover:bg-[var(--mail-settings-control-hover)]",
  subtle: "text-[var(--mail-accent-text)] hover:bg-[var(--mail-wash)]",
  danger: "text-[var(--mail-red)] hover:bg-[var(--mail-wash)]",
};
/** Clipboard writes can be refused (insecure context, embedded webview): the caller decides how
 *  that becomes visible, so the failure is reported instead of swallowed. */
function useCopy(onFail?: () => void): { copied: boolean; copy: (value: string) => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = useCallback(
    (value: string) => {
      void writeClipboard(value).then((ok) => {
        if (!ok) {
          onFail?.();
          return;
        }
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
      });
    },
    [onFail],
  );
  return { copied, copy };
}

function copyFailedMessage(L: Bi): string {
  return L("复制失败，请手动选中文本", "Copy failed — select the text manually");
}

/* --------------------------------------------------------------- primitives */

function ActionButton({
  tone = "plain",
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: ButtonTone }) {
  return <button type={type} className={cn(BUTTON_BASE, BUTTON_TONE[tone], className)} {...rest} />;
}

function IconAction({
  label,
  tone = "plain",
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: ButtonTone; label?: string }) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px]",
        "text-[var(--mail-ink-3)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]",
        "disabled:pointer-events-none disabled:opacity-40",
        tone === "danger" && "hover:text-[var(--mail-red)]",
        FOCUS_RING,
        className,
      )}
      {...rest}
    />
  );
}

function Note({
  tone = "info",
  children,
}: {
  tone?: "info" | "ok" | "error" | "warn";
  children: ReactNode;
}) {
  if (children === null || children === undefined || children === false || children === "") {
    return null;
  }
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex items-start gap-1.5 rounded-[8px] bg-[var(--mail-wash)] px-2.5 py-1.5 text-[11.5px] leading-snug",
        tone === "error" && "text-[var(--mail-red)]",
        tone === "ok" && "text-[var(--mail-green)]",
        tone === "warn" && "text-[var(--mail-amber)]",
        tone === "info" && "text-[var(--mail-ink-2)]",
      )}
    >
      {tone === "ok" ? (
        <Check className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
      ) : tone === "error" ? (
        <ShieldAlert className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
      ) : null}
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}

function Pill({
  tone = "muted",
  className,
  children,
}: {
  tone?: "ok" | "warn" | "error" | "muted" | "accent";
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium leading-[1.5]",
        tone === "ok" && "bg-[var(--mail-accent-soft)] text-[var(--mail-green)]",
        tone === "warn" && "bg-[var(--mail-wash)] text-[var(--mail-amber)]",
        tone === "error" && "bg-[var(--mail-accent-soft)] text-[var(--mail-red)]",
        tone === "accent" && "bg-[var(--mail-accent-soft)] text-[var(--mail-accent-text)]",
        tone === "muted" && "bg-[var(--mail-settings-control)] text-[var(--mail-ink-3)]",
        className,
      )}
    >
      {children}
    </span>
  );
}

function Row({
  title,
  description,
  htmlFor,
  children,
}: {
  title: string;
  description?: string;
  htmlFor?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-[46px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5">
      <div className="min-w-0 flex-1 basis-[9rem]">
        {htmlFor ? (
          <label htmlFor={htmlFor} className={TITLE_CLASS}>
            {title}
          </label>
        ) : (
          <div className={TITLE_CLASS}>{title}</div>
        )}
        {description ? <div className={HINT_CLASS}>{description}</div> : null}
      </div>
      {children ? (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">{children}</div>
      ) : null}
    </div>
  );
}

function CardHeading({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="px-4 pb-1 pt-3">
      <div className="text-[13px] font-medium text-[var(--mail-ink)]">{title}</div>
      {hint ? <div className="mt-0.5 text-[11px] leading-snug text-[var(--mail-ink-3)]">{hint}</div> : null}
    </div>
  );
}

function MetaField({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2">
      <span className="shrink-0 text-[var(--mail-ink-3)]">{label}</span>
      <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--mail-ink-2)]" title={value ?? undefined}>
        {value || "—"}
      </span>
    </div>
  );
}

function CopyValue({
  L,
  value,
  onError,
}: {
  L: Bi;
  value: string;
  onError?: (message: string) => void;
}) {
  const { copied, copy } = useCopy(() => onError?.(copyFailedMessage(L)));
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="max-w-[248px] truncate rounded-[6px] border border-[var(--mail-liquid-border)] bg-[var(--mail-liquid-bg)] px-2 py-1 font-mono text-[11.5px] text-[var(--mail-ink-2)] shadow-[var(--mail-liquid-shadow)]">
        {value || "—"}
      </code>
      <IconAction
        label={copied ? L("已复制", "Copied") : L("复制", "Copy")}
        onClick={() => copy(value)}
        disabled={!value}
      >
        {copied ? (
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </IconAction>
    </span>
  );
}

/**
 * Masked / reveal / copy control for one secret. `value` is used when the caller already holds it
 * (egress tokens); `load` defers the request until the operator asks for it, which is how the claw and
 * AI keys stay unfetched until someone actually wants them.
 */
function SecretValue({
  L,
  value,
  load,
  onError,
}: {
  L: Bi;
  value?: string | null;
  load?: () => Promise<string | null>;
  onError?: (message: string) => void;
}) {
  const [resolved, setResolved] = useState<string | null | undefined>(value);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const { copied, copy } = useCopy(() => onError?.(copyFailedMessage(L)));

  useEffect(() => {
    setResolved(value);
    setShown(false);
  }, [value]);

  async function resolve(): Promise<string | null> {
    if (resolved !== undefined) return resolved;
    if (!load) return null;
    setBusy(true);
    try {
      const next = await load();
      setResolved(next);
      return next;
    } catch (error) {
      onError?.(errMsg(error));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function reveal() {
    if (shown) {
      setShown(false);
      return;
    }
    const next = await resolve();
    if (next) setShown(true);
  }

  async function copyOut() {
    const next = resolved !== undefined ? resolved : await resolve();
    if (next) copy(next);
  }

  if (resolved === null) {
    return <Pill tone="muted">{L("未设", "not set")}</Pill>;
  }

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="max-w-[232px] truncate rounded-[6px] border border-[var(--mail-liquid-border)] bg-[var(--mail-liquid-bg)] px-2 py-1 font-mono text-[11.5px] text-[var(--mail-ink-2)] shadow-[var(--mail-liquid-shadow)]">
        {resolved === undefined ? "••••••••" : shown ? resolved : maskSecret(resolved)}
      </code>
      <IconAction
        label={shown ? L("隐藏口令", "Hide") : L("查看口令", "Show")}
        aria-pressed={shown}
        disabled={busy}
        onClick={() => void reveal()}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : shown ? (
          <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </IconAction>
      <IconAction
        label={copied ? L("已复制", "Copied") : L("复制", "Copy")}
        disabled={busy}
        onClick={() => void copyOut()}
      >
        {copied ? (
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </IconAction>
    </span>
  );
}

function ConfirmInline({
  L,
  question,
  confirmLabel,
  busy,
  onConfirm,
  onCancel,
}: {
  L: Bi;
  question: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="space-y-2 rounded-[8px] border border-[var(--mail-border-subtle)] bg-[var(--mail-wash)] p-2.5 text-[11.5px] leading-snug text-[var(--mail-ink-2)]">
      <p>{question}</p>
      <div className="flex flex-wrap gap-1.5">
        <ActionButton tone="plain" disabled={busy} onClick={onCancel}>
          {L("取消", "Cancel")}
        </ActionButton>
        <ActionButton tone="danger" disabled={busy} onClick={onConfirm}>
          {busy ? L("处理中…", "working…") : confirmLabel}
        </ActionButton>
      </div>
    </div>
  );
}

function TextField({
  id,
  label,
  value,
  onChange,
  placeholder,
  hint,
  type = "text",
  autoComplete,
  spellCheck,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: string;
  type?: "text" | "email" | "password";
  autoComplete?: string;
  spellCheck?: boolean;
}) {
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        spellCheck={spellCheck}
        className={INPUT_CLASS}
      />
      {hint ? <p className="text-[10.5px] leading-snug text-[var(--mail-ink-3)]">{hint}</p> : null}
    </div>
  );
}

function SelectField({
  id,
  label,
  value,
  onChange,
  options,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
}) {
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      <div className="relative">
        <select
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className={cn(SELECT_CLASS, "h-8 w-full")}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronsUpDown
          className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--mail-ink-3)]"
          aria-hidden="true"
        />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ general tab */

function ThemeCard({
  L,
  mode,
  active,
  onSelect,
}: {
  L: Bi;
  mode: "light" | "dark";
  active: boolean;
  onSelect: () => void;
}) {
  const dark = mode === "dark";
  const Icon = dark ? Moon : Sun;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      className={cn(
        "flex cursor-pointer flex-col gap-2 rounded-[12px] border p-2.5 text-left transition-colors",
        active
          ? "border-[var(--mail-accent)] bg-[var(--mail-accent-soft)]"
          : "border-[var(--mail-border)] bg-[var(--mail-settings-bg)] hover:bg-[var(--mail-wash)]",
        FOCUS_RING,
      )}
    >
      {/* Abstract planes drawn with the live tokens only: this is a sketch of the three-plane shell,
          not a static palette, so nothing here hardcodes a light or dark colour. */}
      <span
        aria-hidden="true"
        className="relative flex h-[54px] w-full gap-1 overflow-hidden rounded-[8px] border border-[var(--mail-border-subtle)] bg-[var(--mail-surface)] p-1.5"
      >
        <span className="h-full w-[22%] rounded-[3px] bg-[var(--mail-ink)] opacity-10" />
        <span className="flex h-full flex-1 flex-col gap-1">
          <span className="h-[5px] w-[70%] rounded-full bg-[var(--mail-ink)] opacity-25" />
          <span className="h-[5px] w-[44%] rounded-full bg-[var(--mail-ink)] opacity-10" />
          <span className="mt-auto h-[16px] w-full rounded-[4px] bg-[var(--mail-paper)] shadow-[var(--mail-shadow-sm)]" />
        </span>
        <span className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--mail-settings-control)] text-[var(--mail-ink-2)]">
          <Icon className="h-3 w-3" />
        </span>
      </span>
      <span className="flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-medium text-[var(--mail-ink)]">
          {dark ? L("暗色", "Dark") : L("亮色", "Light")}
        </span>
        {active ? (
          <Check className="h-3.5 w-3.5 text-[var(--mail-accent-text)]" aria-hidden="true" />
        ) : null}
      </span>
      <span className="flex items-center gap-1 text-[11px] leading-snug text-[var(--mail-ink-3)]">
        <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
        {dark
          ? L("低亮纸面，夜里不刺眼", "low-light planes for the night")
          : L("浅灰纸面，长时间阅读更通透", "light grey planes for long reading")}
      </span>
    </button>
  );
}

function GeneralSection({
  L,
  lang,
  setLang,
  theme,
  setTheme,
  preferences,
  onPreferenceChange,
  persistenceMode,
}: {
  L: Bi;
  lang: "zh" | "en";
  setLang: (l: "zh" | "en") => void;
  theme: "light" | "dark";
  setTheme: (t: "light" | "dark") => void;
  preferences: MailPreferences;
  onPreferenceChange: <K extends keyof MailPreferences>(key: K, val: MailPreferences[K]) => void;
  persistenceMode?: "local_only" | "best_effort";
}) {
  const [report, setReport] = useState<SecuritySelfTestReport | null>(null);
  const [checkedAt, setCheckedAt] = useState("");

  function runSelfTest() {
    setReport(runEmailSecuritySelfTest());
    setCheckedAt(
      new Date().toLocaleTimeString(lang === "zh" ? "zh-CN" : "en-US", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    );
  }

  const failed = report ? report.checks.filter((check) => !check.passed) : [];
  const passed = report ? report.checks.filter((check) => check.passed).length : 0;

  return (
    <>
      <SettingsCard>
        <CardHeading
          title={L("外观主题", "Appearance")}
          hint={L(
            "亮色与暗色共用一套 --mail-* 变量，切换即时生效。",
            "Light and dark share one --mail-* token set; the switch is instant.",
          )}
        />
        <div className="grid grid-cols-1 gap-2.5 px-4 pb-3.5 pt-1.5 sm:grid-cols-2">
          <ThemeCard L={L} mode="light" active={theme === "light"} onSelect={() => setTheme("light")} />
          <ThemeCard L={L} mode="dark" active={theme === "dark"} onSelect={() => setTheme("dark")} />
        </div>
      </SettingsCard>

      <SettingsCard>
        <SettingsSelectRow
          title={L("界面语言", "Language")}
          description={L("中文 / English，立即应用到整个界面", "Chinese / English — applies to the whole UI immediately")}
          value={lang}
          onChange={(value) => setLang(value === "zh" ? "zh" : "en")}
          options={[
            { value: "zh", label: "中文" },
            { value: "en", label: "English" },
          ]}
        />
      </SettingsCard>

      <SettingsCard>
        <CardHeading
          title={L("邮件行为", "Mail behaviour")}
          hint={L(
            "四个开关由外壳持久化并即时生效，这里不存第二份。",
            "All four switches are persisted by the shell and apply immediately; nothing is mirrored here.",
          )}
        />
        <SettingsToggleRow
          title={L("紧凑列表", "Compact list")}
          description={L(
            "开：紧凑（54px 行高）· 关：卡片（84px）",
            "On: compact (54px rows) · Off: cards (84px)",
          )}
          checked={preferences.listDensity === "compact"}
          onChange={(checked) => onPreferenceChange("listDensity", checked ? "compact" : "card")}
        />
        <SettingsToggleRow
          title={L("打开邮件时自动标为已读", "Mark as read on open")}
          description={L(
            "关掉后打开详情不会写已读状态；标未读也不会被立刻反转。",
            "Off: opening a message writes no read state, and marking unread is not reversed.",
          )}
          checked={preferences.markReadOnOpen}
          onChange={(checked) => onPreferenceChange("markReadOnOpen", checked)}
        />
        <SettingsToggleRow
          title={L("移至废纸篓前显示确认", "Confirm before trash")}
          description={L(
            "只影响移至废纸篓，不适用于永久删除。",
            "Applies to moving to Trash only — never to permanent deletion.",
          )}
          checked={preferences.confirmBeforeTrash}
          onChange={(checked) => onPreferenceChange("confirmBeforeTrash", checked)}
        />
        <SettingsToggleRow
          title={L("回复发送成功后自动归档", "Archive after a successful reply")}
          description={L(
            "只在投递明确成功且原信可定位时归档一次；归档失败不回滚投递结果。",
            "Archives once only after a confirmed delivery; a failed archive never rolls back the send.",
          )}
          checked={preferences.archiveAfterReply}
          onChange={(checked) => onPreferenceChange("archiveAfterReply", checked)}
        />
        <Row
          title={L("偏好持久化模式", "Preference storage")}
          description={L(
            "偏好只存在本机浏览器；邮件状态表的服务端持久化为当前值，不代表偏好会上云。",
            "Preferences live in this browser only. The mail-state table's server persistence is shown as-is; it does not mean preferences sync to the cloud.",
          )}
        >
          <Pill tone={persistenceMode === "best_effort" ? "accent" : "muted"}>
            {persistenceMode === "best_effort"
              ? L("尽力云镜像 (best_effort)", "best_effort")
              : persistenceMode === "local_only"
                ? L("仅本地 (local_only)", "local_only")
                : L("未知（服务端未返回）", "unknown (not reported)")}
          </Pill>
        </Row>
      </SettingsCard>

      <SettingsCard>
        <CardHeading
          title={L("阅读安全", "Reader safety")}
          hint={L(
            "邮件正文的默认策略，来自 lib/security 管线本身。",
            "The default policy for message bodies, straight from the lib/security pipeline.",
          )}
        />
        <Row title={L("远程图片", "Remote images")} description={L("默认全部拦截，按每封邮件单独放行", "Blocked by default, opt-in per message")}>
          <Pill tone="ok">{L("已拦截", "blocked")}</Pill>
        </Row>
        <Row
          title={L("跟踪像素与追踪域名", "Trackers & tiny pixels")}
          description={L("即使放行远程图片也照旧拦截", "Still blocked after the remote-image opt-in")}
        >
          <Pill tone="ok">{L("始终拦截", "always blocked")}</Pill>
        </Row>
        <Row
          title={L("链接", "Links")}
          description={L("域名确认后才打开，仅 http / https / mailto", "Domain confirmation first; http / https / mailto only")}
        >
          <Pill tone="ok">{L("需确认", "confirm")}</Pill>
        </Row>
        <Row
          title={L("隔离渲染", "Isolation")}
          description={L("沙箱 iframe · 无脚本 · 独立 CSP · 无 referrer", "Sandboxed iframe · no scripts · own CSP · no referrer")}
        >
          <Pill tone="accent">{L("沙箱", "sandbox")}</Pill>
        </Row>
        <div className="space-y-2 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--mail-ink-3)]">
              {checkedAt
                ? L(`上次自检 ${checkedAt}`, `last run ${checkedAt}`)
                : L("尚未运行自检", "self-test not run yet")}
            </span>
            <ActionButton tone="plain" onClick={runSelfTest}>
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              {report ? L("重新自检", "Run again") : L("运行安全检查", "Run self-test")}
            </ActionButton>
          </div>
          {report ? (
            <div className="space-y-1.5">
              <Pill tone={report.passed ? "ok" : "error"}>
                {report.passed ? L("全部通过", "all passed") : L("有检查未通过", "failures")} · {passed}/
                {report.checks.length}
              </Pill>
              {failed.length > 0 ? (
                <ul className="space-y-0.5 text-[11px] leading-snug text-[var(--mail-red)]">
                  {failed.map((check) => (
                    <li key={check.name}>· {check.name}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      </SettingsCard>
    </>
  );
}

/* ------------------------------------------------------------ sources tab */

function ClawBindingCard({ L, onProvidersChanged }: { L: Bi; onProvidersChanged?: () => void }) {
  const [status, setStatus] = useState<ClawAuthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"send" | "verify" | "refresh" | "logout" | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const emailId = useId();
  const codeId = useId();

  // /api/secrets is reached only through this loader, so a plain render never pulls the plaintext key.
  const loadClawKey = useCallback(async () => {
    const bundle = await fetchSecrets();
    return bundle.claw.apiKey;
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetchClawAuthStatus()
      .then((next) => {
        if (!alive) return;
        setStatus(next);
        setEmail((current) => current || next.userEmail || "");
      })
      .catch((e) => {
        if (alive) setError(errMsg(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function sendCode() {
    const target = email.trim();
    if (!target) {
      setError(L("先填 claw 登录邮箱", "Fill the claw login email first"));
      return;
    }
    setBusy("send");
    setError("");
    setNote("");
    try {
      await sendClawLoginCode(target);
      setCodeSent(true);
      setNote(L("验证码已发送，请查收邮箱", "Verification code sent — check the mailbox"));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function verify() {
    const target = email.trim();
    const value = code.trim();
    if (!/^\d{4,8}$/.test(value)) {
      setError(L("验证码应为 4-8 位数字", "The code is 4-8 digits"));
      return;
    }
    setBusy("verify");
    setError("");
    setNote("");
    try {
      const result = await verifyClawLoginCode(target, value);
      setStatus(result.auth);
      setCode("");
      setNote(L(`已绑定 · 同步 ${result.syncedMailboxes} 个邮箱`, `bound · ${result.syncedMailboxes} mailboxes synced`));
      onProvidersChanged?.();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function refresh() {
    setBusy("refresh");
    setError("");
    setNote("");
    try {
      const result = await refreshClawConnection();
      setStatus(result.auth);
      setNote(L(`连接已刷新 · 同步 ${result.syncedMailboxes} 个邮箱`, `refreshed · ${result.syncedMailboxes} mailboxes synced`));
      onProvidersChanged?.();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    setBusy("logout");
    setError("");
    setNote("");
    try {
      setStatus(await disconnectClaw());
      setConfirming(false);
      setCode("");
      setCodeSent(false);
      setNote(L("已断开 Claw 绑定", "Claw binding removed"));
      onProvidersChanged?.();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  const connected = status?.connected === true;

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 pb-1 pt-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--mail-ink)]">{L("Claw 绑定", "Claw binding")}</div>
          <div className="mt-0.5 text-[11px] leading-snug text-[var(--mail-ink-3)]">
            {L(
              "用验证码绑定 claw 账号；api key 与 cookie 只存服务端。",
              "Bind the claw account with a verification code; the api key and cookie stay server-side.",
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--mail-ink-3)]" aria-hidden="true" />
          ) : null}
          <Pill tone={connected ? "ok" : "muted"}>{connected ? L("已绑定", "bound") : L("未绑定", "idle")}</Pill>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-x-4 gap-y-1.5 px-4 py-3 text-[11.5px] sm:grid-cols-2">
        <MetaField label={L("用户", "user")} value={status?.userEmail} />
        <MetaField label={L("工作区", "workspace")} value={status?.workspaceName} />
        <MetaField label={L("域名", "domain")} value={status?.domain} />
        <MetaField label={L("根前缀", "root prefix")} value={status?.rootPrefix} />
        <MetaField
          label={L("面板 Cookie", "dashboard cookie")}
          value={status?.hasDashboardCookie ? L("已保存", "stored") : null}
        />
      </div>

      <Row
        title={L("API Key", "API key")}
        description={
          status?.hasApiKey
            ? L(
                `已存 ${status?.apiKeyPrefix ?? ""}…${status?.apiKeySuffix ?? ""} · 点「查看」才向服务端取明文`,
                `stored ${status?.apiKeyPrefix ?? ""}…${status?.apiKeySuffix ?? ""} · plaintext is fetched only when you press Show`,
              )
            : L("未绑定到 key", "no key bound")
        }
      >
        {status?.hasApiKey ? (
          <SecretValue
            key={status?.apiKeySuffix ?? "claw-key"}
            L={L}
            load={loadClawKey}
            onError={setError}
          />
        ) : (
          <Pill tone="muted">{L("未设", "not set")}</Pill>
        )}
      </Row>

      {connected ? (
        <div className="flex flex-wrap items-center justify-end gap-1.5 px-4 py-3">
          <ActionButton tone="plain" disabled={busy !== null} onClick={() => void refresh()}>
            <RefreshCw className={cn("h-3.5 w-3.5", busy === "refresh" && "animate-spin")} aria-hidden="true" />
            {L("刷新连接", "Refresh")}
          </ActionButton>
          <ActionButton tone="danger" disabled={busy !== null} onClick={() => setConfirming(true)}>
            {L("断开绑定", "Disconnect")}
          </ActionButton>
        </div>
      ) : (
        <div className="space-y-2.5 px-4 py-3">
          <div className="space-y-1">
            <label htmlFor={emailId} className={LABEL_CLASS}>
              {L("claw 登录邮箱", "claw login email")}
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id={emailId}
                type="email"
                inputMode="email"
                autoComplete="off"
                spellCheck={false}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@claw.163.com"
                className={INPUT_CLASS}
              />
              <ActionButton tone="plain" disabled={busy !== null || !email.trim()} onClick={() => void sendCode()}>
                {busy === "send" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                {codeSent ? L("重新发送", "Resend") : L("发送验证码", "Send code")}
              </ActionButton>
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor={codeId} className={LABEL_CLASS}>
              {L("验证码", "verification code")}
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id={codeId}
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 8))}
                placeholder="000000"
                className={INPUT_CLASS}
              />
              <ActionButton
                tone="primary"
                disabled={busy !== null || !email.trim() || !/^\d{4,8}$/.test(code.trim())}
                onClick={() => void verify()}
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                {busy === "verify" ? L("绑定中…", "binding…") : L("绑定", "Bind")}
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {confirming ? (
        <div className="px-4 pb-3">
          <ConfirmInline
            L={L}
            question={L(
              "断开后本机不再持有 claw 会话，需要重新发验证码才能收发。",
              "Disconnecting drops the claw session here; you will need a new code to read or send.",
            )}
            confirmLabel={L("确认断开", "Disconnect")}
            busy={busy === "logout"}
            onConfirm={() => void disconnect()}
            onCancel={() => setConfirming(false)}
          />
        </div>
      ) : null}

      {error || note ? (
        <div className="space-y-1.5 px-4 pb-3">
          <Note tone="error">{error}</Note>
          <Note tone="ok">{note}</Note>
        </div>
      ) : null}
    </SettingsCard>
  );
}

type ProviderDraft = {
  name: string;
  type: TempProviderType;
  endpoint: string;
  domain: string;
  accountId: string;
  password: string;
};

const EMPTY_DRAFT: ProviderDraft = {
  name: "",
  type: "cf",
  endpoint: "",
  domain: "",
  accountId: "",
  password: "",
};

const NEW_PROVIDER = "__new__";

function providerTypeLabel(type: TempProviderType): string {
  if (type === "cf") return "cloudflare";
  if (type === "icloud") return "iCloud";
  return "php";
}

function TempSourcesCard({ L, onProvidersChanged }: { L: Bi; onProvidersChanged?: () => void }) {
  const [providers, setProviders] = useState<TempProviderPublic[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<ProviderDraft>(EMPTY_DRAFT);
  const [showPwd, setShowPwd] = useState(false);
  const [revealedId, setRevealedId] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, { ok: boolean; msg: string } | "loading">>({});
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const nameId = useId();
  const typeId = useId();
  const endpointId = useId();
  const domainId = useId();
  const accountId = useId();
  const passwordId = useId();

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setProviders(await fetchCfProviders());
      setError("");
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  function openAdd() {
    setEditing(NEW_PROVIDER);
    setDraft({ ...EMPTY_DRAFT });
    setShowPwd(false);
    setRevealedId(null);
    setError("");
    setNote("");
  }

  function openEdit(provider: TempProviderPublic) {
    setEditing(provider.id);
    setDraft({
      name: provider.name,
      type: provider.type,
      endpoint: provider.endpoint,
      domain: provider.domain,
      accountId: provider.accountId ?? "",
      password: "",
    });
    setShowPwd(false);
    setRevealedId(null);
    setError("");
    setNote("");
  }

  function closeEditor() {
    setEditing(null);
    setDraft({ ...EMPTY_DRAFT });
    setShowPwd(false);
    setRevealedId(null);
  }

  async function revealStored(id: string) {
    if (showPwd) {
      setShowPwd(false);
      setDraft((current) => ({ ...current, password: "" }));
      setRevealedId(null);
      return;
    }
    try {
      const bundle = await fetchSecrets();
      const hit = bundle.temp.find((item) => item.id === id);
      if (!hit?.password) {
        setError(L("该源未设密码", "No password stored for this source"));
        return;
      }
      setDraft((current) => ({ ...current, password: hit.password ?? "" }));
      setRevealedId(id);
      setShowPwd(true);
    } catch (e) {
      setError(errMsg(e));
    }
  }

  async function saveProvider() {
    const name = draft.name.trim();
    const endpoint = draft.endpoint.trim();
    if (!name || !endpoint) {
      setError(L("名字与接口地址必填", "Name and endpoint are required"));
      return;
    }
    if (editing === NEW_PROVIDER && !draft.password.trim()) {
      setError(L("新源必须填管理员密码", "A new source needs its admin password"));
      return;
    }
    setBusy(true);
    setError("");
    setNote("");
    try {
      if (editing === NEW_PROVIDER) {
        const created = await addCfProvider({
          name,
          type: draft.type,
          endpoint,
          domain: draft.domain.trim(),
          password: draft.password,
          accountId: draft.type === "icloud" ? draft.accountId.trim() : undefined,
        });
        setNote(L(`已添加 ${created.name}`, `added ${created.name}`));
      } else if (editing) {
        const patch: {
          name: string;
          type: TempProviderType;
          endpoint: string;
          domain: string;
          password?: string;
          accountId?: string;
        } = { name, type: draft.type, endpoint, domain: draft.domain.trim() };
        if (draft.password.trim()) patch.password = draft.password;
        if (draft.type === "icloud") patch.accountId = draft.accountId.trim();
        await updateCfProvider(editing, patch);
        setNote(L("已保存修改", "Source updated"));
      }
      closeEditor();
      await reload();
      onProvidersChanged?.();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function removeProvider(id: string) {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await deleteCfProvider(id);
      setConfirmingId(null);
      if (editing === id) closeEditor();
      await reload();
      onProvidersChanged?.();
      setNote(L("已删除该源", "Source deleted"));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function testProvider(id: string) {
    setTests((current) => ({ ...current, [id]: "loading" }));
    try {
      const status = await fetchCfStatus(id);
      // Reachable means the service answered *and* says it is configured; a missing key or an
      // unreachable backend must never render as a green tag.
      const ok = status.configured && !status.error;
      const msg = status.error
        ? status.error
        : status.configured
          ? status.domain || "ok"
          : L("未配置（缺密钥或地址）", "not configured (missing key or endpoint)");
      setTests((current) => ({ ...current, [id]: { ok, msg } }));
    } catch (e) {
      setTests((current) => ({ ...current, [id]: { ok: false, msg: errMsg(e) } }));
    }
  }

  const renderingNew = editing === NEW_PROVIDER;

  function renderEditor(provider: TempProviderPublic | null) {
    return (
      <div className="space-y-2.5 rounded-[10px] border border-[var(--mail-border-subtle)] bg-[var(--mail-settings-bg)] p-3">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <TextField
            id={nameId}
            label={L("名字", "Name")}
            value={draft.name}
            onChange={(value) => setDraft((current) => ({ ...current, name: value }))}
            placeholder={L("如 edu2", "e.g. edu2")}
          />
          <SelectField
            id={typeId}
            label={L("类型", "Type")}
            value={draft.type}
            onChange={(value) => setDraft((current) => ({ ...current, type: value as TempProviderType }))}
            options={[
              { value: "cf", label: "cf — cloudflare_temp_email" },
              { value: "php", label: L("php — 自建 PHP", "php — self-hosted PHP") },
              { value: "icloud", label: "iCloud" },
            ]}
          />
        </div>
        <TextField
          id={endpointId}
          label={L("接口地址", "Endpoint")}
          value={draft.endpoint}
          onChange={(value) => setDraft((current) => ({ ...current, endpoint: value }))}
          spellCheck={false}
          placeholder={
            draft.type === "php"
              ? "https://x.xyz/api.php"
              : draft.type === "icloud"
                ? L("icloud-hme 服务地址，如 http://127.0.0.1:8100", "icloud-hme service URL, e.g. http://127.0.0.1:8100")
                : "https://x.workers.dev"
          }
        />
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <TextField
            id={domainId}
            label={L("域名", "Domain")}
            value={draft.domain}
            onChange={(value) => setDraft((current) => ({ ...current, domain: value }))}
            spellCheck={false}
            placeholder="x.xyz"
          />
          {draft.type === "icloud" ? (
            <TextField
              id={accountId}
              label={L("iCloud 账号 (account_id)", "iCloud account (account_id)")}
              value={draft.accountId}
              onChange={(value) => setDraft((current) => ({ ...current, accountId: value }))}
              spellCheck={false}
              placeholder={L("留空=用默认账号", "blank = default account")}
            />
          ) : null}
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={passwordId} className={LABEL_CLASS}>
              {draft.type === "cf"
                ? L("管理员 auth（x-admin-auth）", "Admin auth (x-admin-auth)")
                : draft.type === "icloud"
                  ? L("服务密码 (GATE_PASSWORD)", "Service password (GATE_PASSWORD)")
                  : L("管理员密码（X-Admin-Password）", "Admin password (X-Admin-Password)")}
            </label>
            {provider?.hasPassword ? (
              <ActionButton tone="subtle" onClick={() => void revealStored(provider.id)}>
                {showPwd ? L("遮罩", "Hide") : L("显示当前", "Show current")}
              </ActionButton>
            ) : null}
          </div>
          <input
            id={passwordId}
            type={showPwd ? "text" : "password"}
            value={draft.password}
            onChange={(event) => setDraft((current) => ({ ...current, password: event.target.value }))}
            autoComplete="new-password"
            spellCheck={false}
            placeholder={
              provider
                ? provider.hasPassword
                  ? L("已设 · 留空不改", "set · blank = keep")
                  : L("未设", "not set")
                : L("必填", "required")
            }
            className={INPUT_CLASS}
          />
          {revealedId === provider?.id && showPwd ? (
            <p className="text-[10.5px] leading-snug text-[var(--mail-ink-3)]">
              {L("这是服务端保存的当前口令，保存时会原样写回。", "This is the stored password; saving writes it back unchanged.")}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <ActionButton tone="plain" disabled={busy} onClick={closeEditor}>
            {L("取消", "Cancel")}
          </ActionButton>
          <ActionButton tone="primary" disabled={busy} onClick={() => void saveProvider()}>
            {busy ? L("保存中…", "saving…") : provider ? L("保存修改", "Save") : L("添加源", "Add source")}
          </ActionButton>
        </div>
      </div>
    );
  }

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 pb-1 pt-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--mail-ink)]">{L("临时邮箱源", "Temp-mail sources")}</div>
          <div className="mt-0.5 text-[11px] leading-snug text-[var(--mail-ink-3)]">
            {L(
              "php 自建 / cloudflare_temp_email / iCloud，一个出口按域名分流。",
              "php / cloudflare_temp_email / iCloud — one egress, routed by domain.",
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--mail-ink-3)]" aria-hidden="true" />
          ) : null}
          <ActionButton tone={renderingNew ? "plain" : "subtle"} onClick={() => (renderingNew ? closeEditor() : openAdd())}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {renderingNew ? L("收起", "Close") : L("添加源", "Add source")}
          </ActionButton>
        </div>
      </div>

      {providers.length === 0 && !loading && !renderingNew ? (
        <div className="px-4 pb-4 pt-1 text-[11.5px] leading-snug text-[var(--mail-ink-3)]">
          {L("还没有临时邮箱源，点「添加源」接入第一个。", "No temp sources yet — add the first one.")}
        </div>
      ) : null}

      {providers.map((provider) => {
        const test = tests[provider.id];
        return (
          <div key={provider.id} className="space-y-2 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Pill tone="accent">{providerTypeLabel(provider.type)}</Pill>
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] text-[var(--mail-ink)]">{provider.domain || provider.name}</div>
                  <div className="truncate text-[11px] text-[var(--mail-ink-3)]">
                    {provider.name} · {provider.endpoint.replace(/^https?:\/\//, "")}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Pill tone={provider.hasPassword ? "ok" : "muted"}>
                  {provider.hasPassword ? L("密钥已设", "key set") : L("无密钥", "no key")}
                </Pill>
                {test && test !== "loading" ? (
                  <Pill tone={test.ok ? "ok" : "error"} className="max-w-[180px] truncate">
                    {test.ok ? L("连通", "ok") : L("失败", "fail")}
                  </Pill>
                ) : null}
                <ActionButton tone="plain" disabled={test === "loading"} onClick={() => void testProvider(provider.id)}>
                  {test === "loading" ? L("测试中…", "testing…") : L("测试", "Test")}
                </ActionButton>
                <IconAction
                  label={L("编辑源", "Edit source")}
                  onClick={() => (editing === provider.id ? closeEditor() : openEdit(provider))}
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                </IconAction>
                <IconAction label={L("删除源", "Delete source")} tone="danger" onClick={() => setConfirmingId(provider.id)}>
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </IconAction>
              </div>
            </div>
            {test && test !== "loading" && !test.ok ? (
              <Note tone="error">{test.msg}</Note>
            ) : null}
            {confirmingId === provider.id ? (
              <ConfirmInline
                L={L}
                question={L(
                  `删除源 ${provider.name}？该源下的地址将不再可读写。`,
                  `Delete source ${provider.name}? Its addresses become unavailable.`,
                )}
                confirmLabel={L("确认删除", "Delete")}
                busy={busy}
                onConfirm={() => void removeProvider(provider.id)}
                onCancel={() => setConfirmingId(null)}
              />
            ) : null}
            {editing === provider.id ? renderEditor(provider) : null}
          </div>
        );
      })}

      {renderingNew ? <div className="px-4 pb-3.5 pt-1">{renderEditor(null)}</div> : null}

      {error || note ? (
        <div className="space-y-1.5 px-4 pb-3">
          <Note tone="error">{error}</Note>
          <Note tone="ok">{note}</Note>
        </div>
      ) : null}
    </SettingsCard>
  );
}

function SourcesSection({ L, onProvidersChanged }: { L: Bi; onProvidersChanged?: () => void }) {
  return (
    <>
      <ClawBindingCard L={L} onProvidersChanged={onProvidersChanged} />
      <TempSourcesCard L={L} onProvidersChanged={onProvidersChanged} />
    </>
  );
}

/* ------------------------------------------------------------- egress tab */

/**
 * The egress usage snippet — the same body SettingsView.extDocsText() hands out, except the base is the
 * normalized extBaseUrl() (window.location.origin + API base + pathPrefix), so a /clawemail mount prints
 * /clawemail/ext and never drops the prefix.
 */
function extDocsText(ext: ExtConfig | null, base: string): string {
  const dom0 = ext?.domains?.[0] || "claw.163.com";
  const site = ext?.sitePassword ? ' -H "x-custom-auth: <站点口令>"' : "";
  return [
    `# 服务地址 (API base) —— 一个出口统管所有邮箱(claw + 临时)，按域名对齐标准 cloudflare_temp_email`,
    base,
    ``,
    `# 鉴权头（两套并行：管理员指定任意邮箱 / 每址令牌只管自己）`,
    `x-admin-auth: <后台口令>      # 管理员：指定任意邮箱操作`,
    `x-custom-auth: <站点口令>     # 若设了站点口令，每个请求都带`,
    `Authorization: Bearer <jwt>   # 每址令牌：建址时返回，只管该地址`,
    ``,
    `# ===== 管理员·指定任意邮箱 (x-admin-auth) =====`,
    `# 建邮箱（domain 选 ${ext?.domains?.join(" / ") || "claw.163.com / edu.002836.xyz"}）`,
    `curl -X POST ${base}/admin/new_address \\`,
    `  -H "x-admin-auth: <后台口令>"${site} -H "content-type: application/json" \\`,
    `  -d '{"name":"abc","domain":"${dom0}"}'   # → {address, jwt, address_id}`,
    `# 指定某地址读信（不用先拿 jwt；?parsed=true 取解析版）`,
    `curl "${base}/admin/mails?address=abc@${dom0}&limit=10" -H "x-admin-auth: <后台口令>"${site}`,
    `# 指定 from 发信`,
    `curl -X POST ${base}/admin/send_mail -H "x-admin-auth: <后台口令>"${site} \\`,
    `  -H "content-type: application/json" \\`,
    `  -d '{"from":"abc@${dom0}","to_mail":"x@y.com","subject":"hi","content":"正文","is_html":false}'`,
    `# 列出所有地址`,
    `curl ${base}/admin/address -H "x-admin-auth: <后台口令>"${site}`,
    `# 取某个已存在地址的每址令牌(jwt)`,
    `curl "${base}/admin/show_password?address=abc@${dom0}" -H "x-admin-auth: <后台口令>"${site}`,
    ``,
    `# ===== 每址·单独控制 (Authorization: Bearer <jwt>) =====`,
    `# 建自己的地址`,
    `curl -X POST ${base}/api/new_address${site ? ' -H "x-custom-auth: <站点口令>"' : ""} \\`,
    `  -H "content-type: application/json" -d '{"name":"abc","domain":"${dom0}"}'`,
    `# 读自己的信：列表(解析/原文) + 单封`,
    `curl "${base}/api/parsed_mails?limit=10" -H "Authorization: Bearer <jwt>"${site}   # 解析版`,
    `curl "${base}/api/mails?limit=10" -H "Authorization: Bearer <jwt>"${site}          # 原文版`,
    `curl "${base}/api/parsed_mail/<mail_id>" -H "Authorization: Bearer <jwt>"${site}   # 单封解析`,
    `curl "${base}/api/mail/<mail_id>" -H "Authorization: Bearer <jwt>"${site}          # 单封原文`,
    `# 从自己发信`,
    `curl -X POST ${base}/api/send_mail -H "Authorization: Bearer <jwt>"${site} \\`,
    `  -H "content-type: application/json" -d '{"to_mail":"x@y.com","subject":"hi","content":"正文"}'`,
    `# 自己的设置`,
    `curl ${base}/api/settings -H "Authorization: Bearer <jwt>"${site}`,
    ``,
    `# ===== 公开 =====`,
    `curl ${base}/open_api/settings   # 可用域名`
  ].join("\n");
}

function DomainPill({
  L,
  domain,
  onError,
}: {
  L: Bi;
  domain: string;
  onError?: (message: string) => void;
}) {
  const { copied, copy } = useCopy(() => onError?.(copyFailedMessage(L)));
  return (
    <button
      type="button"
      onClick={() => copy(domain)}
      title={copied ? L("已复制", "Copied") : L("点一下复制域名", "Click to copy")}
      className={cn(
        "inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--mail-settings-control)] px-2 py-0.5",
        "font-mono text-[11px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-settings-control-hover)]",
        FOCUS_RING,
      )}
    >
      {domain}
      {copied ? (
        <Check className="h-3 w-3 text-[var(--mail-green)]" aria-hidden="true" />
      ) : (
        <Copy className="h-3 w-3" aria-hidden="true" />
      )}
    </button>
  );
}

function EgressSection({ L }: { L: Bi }) {
  const [ext, setExt] = useState<ExtConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [webhook, setWebhook] = useState("");
  const [limit, setLimit] = useState("");
  const [siteInput, setSiteInput] = useState("");
  const [confirming, setConfirming] = useState<"regen" | "clearSite" | null>(null);
  const webhookId = useId();
  const limitId = useId();
  const siteId = useId();
  const [showDocs, setShowDocs] = useState(false);
  const { copied: docsCopied, copy: copyDocs } = useCopy(() => setError(copyFailedMessage(L)));

  const adopt = useCallback((next: ExtConfig) => {
    setExt(next);
    setWebhook(next.webhookUrl || "");
    setLimit(String(next.sendLimit ?? ""));
  }, []);

  useEffect(() => {
    let alive = true;
    fetchExtConfig()
      .then((next) => {
        if (alive) adopt(next);
      })
      .catch((e) => {
        if (alive) setError(errMsg(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [adopt]);

  async function apply(
    patch: { regen?: boolean; sitePassword?: string; webhookUrl?: string; sendLimit?: number },
    done: string,
  ): Promise<boolean> {
    setBusy(true);
    setError("");
    setNote("");
    try {
      adopt(await saveExtConfig(patch));
      setNote(done);
      return true;
    } catch (e) {
      setError(errMsg(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveWebhook() {
    const value = webhook.trim();
    if (value && !/^https?:\/\//i.test(value)) {
      setError(L("webhook 必须是 http(s) 地址，留空表示关闭。", "The webhook must be an http(s) URL; leave it empty to disable."));
      return;
    }
    await apply({ webhookUrl: value }, L("到信 webhook 已保存", "Mail webhook saved"));
  }

  async function saveLimit() {
    const raw = limit.trim();
    if (!/^\d+$/.test(raw)) {
      setError(L("发信日限额必须是非负整数（0 = 不限）。", "The daily send limit must be a non-negative integer (0 = unlimited)."));
      return;
    }
    await apply({ sendLimit: Number(raw) }, L("发信日限额已保存", "Daily send limit saved"));
  }

  async function saveSitePassword() {
    const value = siteInput.trim();
    if (!value) {
      setError(L("请输入新的站点口令；留空不会清除现有口令。", "Type a new site password; an empty field keeps the current one."));
      return;
    }
    if (await apply({ sitePassword: value }, L("站点口令已设置", "Site password set"))) setSiteInput("");
  }

  const serviceUrl = extBaseUrl(ext?.pathPrefix);
  const docsText = extDocsText(ext, serviceUrl);

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 pb-1 pt-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--mail-ink)]">
            {L("对外出口 · cf 格式 API", "Egress · cf-format API")}
          </div>
          <div className="mt-0.5 text-[11px] leading-snug text-[var(--mail-ink-3)]">
            {L(
              "把下面几样填进任意 cloudflare_temp_email 客户端，就能用本站全部邮箱建址收信。",
              "Paste these into any cloudflare_temp_email client to create addresses and read mail here.",
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--mail-ink-3)]" aria-hidden="true" />
          ) : null}
          <Pill tone={ext ? "ok" : "muted"}>{ext ? L("/ext 就绪", "/ext ready") : L("加载中", "loading")}</Pill>
        </div>
      </div>

      <Row
        title={L("服务地址（客户端的 API 地址）", "Service URL (client API base)")}
        description={L(
          "绝对 origin + API 前缀 + 出口 pathPrefix；挂在 /clawemail 下不会漏前缀",
          "Absolute origin + API base + egress pathPrefix; a /clawemail mount keeps its prefix",
        )}
      >
        <CopyValue L={L} value={serviceUrl} onError={setError} />
      </Row>

      <Row
        title={L("可用域名", "Domains")}
        description={L("建址时可选，点一下复制", "Pick one when creating an address; click to copy")}
      >
        {ext?.domains?.length ? (
          ext.domains.map((domain) => <DomainPill key={domain} L={L} domain={domain} onError={setError} />)
        ) : (
          <span className="text-[11.5px] text-[var(--mail-ink-3)]">
            {loading ? L("加载中…", "loading…") : L("暂无", "none")}
          </span>
        )}
      </Row>

      <Row
        title={L("后台口令 · x-admin-auth", "Admin token · x-admin-auth")}
        description={L("管理员可指定任意邮箱操作", "The admin can act on any mailbox")}
      >
        <SecretValue L={L} value={ext?.adminToken ?? null} onError={setError} />
        {confirming === "regen" ? null : (
          <ActionButton tone="plain" disabled={busy || loading} onClick={() => setConfirming("regen")}>
            {L("重置", "Regenerate")}
          </ActionButton>
        )}
      </Row>

      {confirming === "regen" ? (
        <div className="px-4 py-3">
          <ConfirmInline
            L={L}
            question={L(
              "重置后台口令？旧口令立即失效，已填进客户端的要换新。",
              "Regenerate the admin token? The old one stops working immediately and clients must be updated.",
            )}
            confirmLabel={L("确认重置", "Regenerate")}
            busy={busy}
            onConfirm={() => {
              void apply({ regen: true }, L("后台口令已重置", "Admin token regenerated")).then(() => setConfirming(null));
            }}
            onCancel={() => setConfirming(null)}
          />
        </div>
      ) : null}

      <Row
        title={L("站点口令 · x-custom-auth", "Site password · x-custom-auth")}
        description={
          ext?.sitePassword
            ? L("每个请求都要带这个口令", "Every request must carry it")
            : L("未设 · 出口不要求访问密码", "not set · the egress requires no access password")
        }
      >
        <SecretValue L={L} value={ext?.sitePassword || null} onError={setError} />
        {ext?.sitePassword ? (
          <ActionButton tone="danger" disabled={busy} onClick={() => setConfirming("clearSite")}>
            {L("清除", "Clear")}
          </ActionButton>
        ) : null}
      </Row>

      {confirming === "clearSite" ? (
        <div className="px-4 py-3">
          <ConfirmInline
            L={L}
            question={L(
              "清除站点口令？出口将不再要求访问密码。",
              "Clear the site password? The egress will no longer require an access password.",
            )}
            confirmLabel={L("确认清除", "Clear")}
            busy={busy}
            onConfirm={() => {
              void apply({ sitePassword: "" }, L("站点口令已清除", "Site password cleared")).then(() =>
                setConfirming(null),
              );
            }}
            onCancel={() => setConfirming(null)}
          />
        </div>
      ) : null}

      <div className="space-y-1 px-4 py-3">
        <label htmlFor={siteId} className={LABEL_CLASS}>
          {ext?.sitePassword ? L("改站点口令", "Change site password") : L("设站点口令", "Set site password")}
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id={siteId}
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={siteInput}
            onChange={(event) => setSiteInput(event.target.value)}
            placeholder={L("输入新口令（留空不动）", "new password (blank = keep)")}
            className={INPUT_CLASS}
          />
          <ActionButton tone="primary" disabled={busy || !siteInput.trim()} onClick={() => void saveSitePassword()}>
            {L("保存", "Save")}
          </ActionButton>
        </div>
      </div>

      <div className="space-y-1 px-4 py-3">
        <label htmlFor={webhookId} className={LABEL_CLASS}>
          {L("到信 webhook", "Mail webhook")}
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id={webhookId}
            type="url"
            spellCheck={false}
            value={webhook}
            onChange={(event) => setWebhook(event.target.value)}
            placeholder={L("https://你的服务/hook（留空=关闭，收信即 POST 推送）", "https://you/hook (blank = off)")}
            className={INPUT_CLASS}
          />
          <ActionButton tone="primary" disabled={busy} onClick={() => void saveWebhook()}>
            {L("保存", "Save")}
          </ActionButton>
        </div>
      </div>

      <div className="space-y-1 px-4 py-3">
        <label htmlFor={limitId} className={LABEL_CLASS}>
          {L("发信日限额", "Daily send limit")}
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id={limitId}
            type="number"
            min={0}
            step={1}
            value={limit}
            onChange={(event) => setLimit(event.target.value)}
            placeholder={L("200（0=不限，防滥用/防封号）", "200 (0 = unlimited)")}
            className={INPUT_CLASS}
          />
          <ActionButton tone="primary" disabled={busy} onClick={() => void saveLimit()}>
            {L("保存", "Save")}
          </ActionButton>
        </div>
      </div>

      {/* Compact usage disclosure: generated from the live egress URL, never a second copy of it. */}
      <div className="px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 text-[11px] leading-snug text-[var(--mail-ink-3)]">
            {L(
              "调用文档按当前出口地址生成（含 /clawemail 前缀），复制即用。",
              "The usage snippet is generated from the live egress URL (prefix included); copy and go.",
            )}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <ActionButton tone="plain" aria-expanded={showDocs} onClick={() => setShowDocs((current) => !current)}>
              {showDocs ? L("收起文档", "Hide docs") : L("调用文档", "API docs")}
            </ActionButton>
            <ActionButton tone="subtle" onClick={() => copyDocs(docsText)}>
              {docsCopied ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {docsCopied ? L("已复制", "Copied") : L("复制全部", "Copy all")}
            </ActionButton>
          </div>
        </div>
        {showDocs ? (
          <pre className="mail-scroll mt-2 max-h-[220px] overflow-auto whitespace-pre rounded-[8px] border border-[var(--mail-border-subtle)] bg-[var(--mail-wash)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--mail-ink-2)]">
            {docsText}
          </pre>
        ) : null}
      </div>

      {error || note ? (
        <div className="space-y-1.5 px-4 pb-3">
          <Note tone="error">{error}</Note>
          <Note tone="ok">{note}</Note>
        </div>
      ) : null}
    </SettingsCard>
  );
}

/* ----------------------------------------------------------------- ai tab */

function AiSection({ L }: { L: Bi }) {
  const [cfg, setCfg] = useState<AiConfigStatus | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [manualModel, setManualModel] = useState(false);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const baseId = useId();
  const modelId = useId();
  const keyId = useId();

  // Only called when the operator asks to reveal or copy the stored key — never during a render.
  const loadAiKey = useCallback(async () => {
    const bundle = await fetchSecrets();
    return bundle.ai.apiKey;
  }, []);

  const adopt = useCallback((next: AiConfigStatus) => {
    setCfg(next);
    setBaseUrl(next.baseUrl || "");
    setModel(next.model || "");
  }, []);

  useEffect(() => {
    let alive = true;
    const refresh = () => {
      fetchAiConfig()
        .then((next) => {
          if (alive) adopt(next);
        })
        .catch((e) => {
          if (alive) setError(errMsg(e));
        });
    };
    refresh();
    window.addEventListener(AI_CONFIG_CHANGED_EVENT, refresh);
    return () => {
      alive = false;
      window.removeEventListener(AI_CONFIG_CHANGED_EVENT, refresh);
    };
  }, [adopt]);

  async function loadModels() {
    const base = baseUrl.trim();
    if (!base) {
      setError(L("先填 Base URL", "Fill the base URL first"));
      return;
    }
    setModelsBusy(true);
    setError("");
    setNote("");
    try {
      const list = await fetchAiModels(base, keyInput.trim() || undefined);
      setModels(list);
      setManualModel(false);
      if (list.length > 0 && !list.includes(model.trim())) setModel(list[0]);
      setNote(L(`拉到 ${list.length} 个模型`, `${list.length} models`));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setModelsBusy(false);
    }
  }

  async function saveConfig() {
    const base = baseUrl.trim();
    if (!base) {
      setError(L("Base URL 必填", "The base URL is required"));
      return;
    }
    setBusy(true);
    setError("");
    setNote("");
    try {
      const saved = await saveAiConfig({
        baseUrl: base,
        model: model.trim() || undefined,
        apiKey: keyInput.trim() || undefined,
      });
      adopt(saved);
      setKeyInput("");
      notifyAiConfigChanged();
      setNote(L("AI 配置已保存（面板优先，环境变量兜底）", "AI config saved (panel first, environment fallback)"));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function resetConfig() {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const next = await clearAiConfig();
      adopt(next);
      setKeyInput("");
      setModels([]);
      setManualModel(false);
      notifyAiConfigChanged();
      setNote(L("已重置，回落到环境变量", "reset — falling back to the environment"));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  const sourceTone = cfg?.source === "ui" ? "ok" : cfg?.source === "env" ? "warn" : "muted";
  const sourceLabel =
    cfg?.source === "ui"
      ? L("面板数据库（优先）", "panel database (priority)")
      : cfg?.source === "env"
        ? L("环境变量回退", "environment fallback")
        : L("未配置", "not configured");
  const showSelect = models.length > 0 && !manualModel;

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 pb-1 pt-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--mail-ink)]">{L("AI 助手", "AI assistant")}</div>
          <div className="mt-0.5 text-[11px] leading-snug text-[var(--mail-ink-3)]">
            {L(
              "右下角气泡的模型端点（任意 OpenAI 兼容端点）。密钥只存服务端、不回显。",
              "Model endpoint for the bubble (any OpenAI-compatible one). The key stays server-side and is never echoed.",
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          <Pill tone={sourceTone}>{sourceLabel}</Pill>
          <Pill tone={cfg?.hasKey ? "ok" : "muted"}>{cfg?.hasKey ? L("密钥已设", "key set") : L("无密钥", "no key")}</Pill>
        </div>
      </div>

      <div className="space-y-2.5 px-4 py-3">
        <TextField
          id={baseId}
          label="Base URL"
          value={baseUrl}
          onChange={setBaseUrl}
          spellCheck={false}
          placeholder="https://api.example.com/v1"
          hint={L("数据库里的值优先，没配才回落到环境变量 AI_BASE_URL。", "The stored value wins; AI_BASE_URL is only the fallback.")}
        />

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={modelId} className={LABEL_CLASS}>
                {L("模型", "Model")}
              </label>
              <div className="flex items-center gap-1">
                <ActionButton tone="subtle" disabled={modelsBusy || !baseUrl.trim()} onClick={() => void loadModels()}>
                  <RefreshCw className={cn("h-3 w-3", modelsBusy && "animate-spin")} aria-hidden="true" />
                  {modelsBusy ? L("获取中…", "fetching…") : L("获取模型", "Fetch models")}
                </ActionButton>
                {models.length > 0 ? (
                  <IconAction
                    label={manualModel ? L("用列表选择", "Pick from the list") : L("手动输入模型名", "Type the model name")}
                    aria-pressed={manualModel}
                    onClick={() => setManualModel((current) => !current)}
                  >
                    <Pencil className="h-3 w-3" aria-hidden="true" />
                  </IconAction>
                ) : null}
              </div>
            </div>
            {showSelect ? (
              <div className="relative">
                <select
                  id={modelId}
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  className={cn(SELECT_CLASS, "h-8 w-full")}
                >
                  {!models.includes(model) ? <option value={model}>{model || L("（未选择）", "(none)")}</option> : null}
                  {models.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
                <ChevronsUpDown
                  className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--mail-ink-3)]"
                  aria-hidden="true"
                />
              </div>
            ) : (
              <input
                id={modelId}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                spellCheck={false}
                placeholder={models.length ? L("选择或输入", "pick or type") : L("先点「获取模型」", "fetch first")}
                className={INPUT_CLASS}
              />
            )}
          </div>

          <div className="min-w-0 space-y-1">
            <label htmlFor={keyId} className={LABEL_CLASS}>
              {L("API Key", "API key")}
              {cfg?.hasKey ? L("（已存，留空不改）", " (saved; blank keeps it)") : ""}
            </label>
            <input
              id={keyId}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={keyInput}
              onChange={(event) => setKeyInput(event.target.value)}
              placeholder="sk-…"
              className={INPUT_CLASS}
            />
          </div>
        </div>

        {cfg?.hasKey ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] bg-[var(--mail-wash)] px-2.5 py-1.5">
            <span className="text-[11px] leading-snug text-[var(--mail-ink-3)]">
              {L("已保存的密钥（按需取用）", "Stored key (fetched on demand)")}
            </span>
            <SecretValue L={L} key={cfg?.baseUrl || "ai-key"} load={loadAiKey} onError={setError} />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <ActionButton tone="danger" disabled={busy || (!cfg?.configured && cfg?.source === "none")} onClick={() => setConfirming(true)}>
            {L("重置配置", "Reset")}
          </ActionButton>
          <ActionButton tone="primary" disabled={busy || !baseUrl.trim()} onClick={() => void saveConfig()}>
            {busy ? L("保存中…", "saving…") : L("保存", "Save")}
          </ActionButton>
        </div>
      </div>

      {confirming ? (
        <div className="px-4 pb-3">
          <ConfirmInline
            L={L}
            question={L(
              "重置会清掉面板里的 Base URL / 模型 / 密钥，之后只看环境变量。",
              "Resetting clears the stored base URL, model and key; only the environment is left.",
            )}
            confirmLabel={L("确认重置", "Reset")}
            busy={busy}
            onConfirm={() => void resetConfig()}
            onCancel={() => setConfirming(false)}
          />
        </div>
      ) : null}

      {error || note ? (
        <div className="space-y-1.5 px-4 pb-3">
          <Note tone="error">{error}</Note>
          <Note tone="ok">{note}</Note>
        </div>
      ) : null}
    </SettingsCard>
  );
}

/* ----------------------------------------------------------- security tab */

function IpList({
  items,
  emptyLabel,
  onRemove,
  removeLabel,
  busy,
  meta,
}: {
  items: string[];
  emptyLabel: string;
  removeLabel: string;
  busy: boolean;
  onRemove: (ip: string) => void;
  meta?: Record<string, string>;
}) {
  if (items.length === 0) {
    return <div className="px-4 pb-3 pt-1 text-[11.5px] text-[var(--mail-ink-3)]">{emptyLabel}</div>;
  }
  return (
    <div className="space-y-1 px-4 py-2.5">
      {items.map((ip) => (
        <div key={ip} className="flex items-center justify-between gap-2 text-[11.5px]">
          <code className="min-w-0 truncate font-mono text-[var(--mail-ink)]">{ip}</code>
          <span className="min-w-0 flex-1 truncate text-right text-[11px] text-[var(--mail-ink-3)]" title={meta?.[ip]}>
            {meta?.[ip] ?? ""}
          </span>
          <ActionButton tone="subtle" disabled={busy} onClick={() => onRemove(ip)}>
            {removeLabel}
          </ActionButton>
        </div>
      ))}
    </div>
  );
}

function SecuritySection({ L }: { L: Bi }) {
  const [access, setAccess] = useState<AccessState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [blackInput, setBlackInput] = useState("");
  const [whiteInput, setWhiteInput] = useState("");
  const [banInput, setBanInput] = useState("");
  const blackId = useId();
  const whiteId = useId();
  const banId = useId();
  const { copied, copy } = useCopy(() => setError(copyFailedMessage(L)));

  useEffect(() => {
    let alive = true;
    fetchAccess()
      .then((next) => {
        if (alive) setAccess(next);
      })
      .catch((e) => {
        if (alive) setError(errMsg(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function act(action: string, ip?: string, done?: string) {
    setBusy(true);
    setError("");
    setNote("");
    try {
      setAccess(await accessAction(action, ip));
      if (done) setNote(done);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  function requireIp(value: string): string | null {
    const ip = value.trim();
    if (!ip || /\s/.test(ip)) {
      setError(L("请填入一个 IP 地址（不能含空格）", "Enter an IP address without spaces"));
      return null;
    }
    return ip;
  }

  const currentIp = access?.currentIp ?? "";
  const whitelisted = Boolean(currentIp && access?.whitelist.includes(currentIp));
  const reasons: Record<string, string> = {};
  access?.banned.forEach((entry) => {
    reasons[entry.ip] = entry.reason;
  });

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 pb-1 pt-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--mail-ink)]">{L("访问控制 · IP", "Access control · IP")}</div>
          <div className="mt-0.5 text-[11px] leading-snug text-[var(--mail-ink-3)]">
            {L(
              `登录失败 ${access?.failLimit ?? 3} 次自动封禁该 IP；白名单永不封，黑名单永久挡。`,
              `${access?.failLimit ?? 3} failed logins auto-ban the IP. The whitelist never bans; the blacklist always blocks.`,
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--mail-ink-3)]" aria-hidden="true" />
          ) : null}
          <Pill tone={access ? "accent" : "muted"}>
            {L("自动封禁", "auto-ban")} {access?.failLimit ?? 3}
          </Pill>
        </div>
      </div>

      <Row title={L("你当前 IP", "Your IP")} description={L("加到白名单可防止把自己封在外面", "Whitelist it so you cannot lock yourself out")}>
        <code className="max-w-[200px] truncate rounded-[6px] border border-[var(--mail-liquid-border)] bg-[var(--mail-liquid-bg)] px-2 py-1 font-mono text-[11.5px] text-[var(--mail-ink-2)]">
          {currentIp || "—"}
        </code>
        <IconAction label={copied ? L("已复制", "Copied") : L("复制", "Copy")} disabled={!currentIp} onClick={() => copy(currentIp)}>
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
        </IconAction>
        <ActionButton
          tone="plain"
          disabled={busy || !currentIp || whitelisted}
          onClick={() => void act("whitelist-add", currentIp, L("已加入白名单", "Added to the whitelist"))}
        >
          {whitelisted ? L("已在白名单", "whitelisted") : L("加白名单", "Whitelist me")}
        </ActionButton>
      </Row>

      <div className="px-4 pb-1 pt-3">
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--mail-ink-2)]">
          {L("被封 IP", "Banned")}
          <Pill tone={access?.banned.length ? "error" : "muted"}>{access?.banned.length ?? 0}</Pill>
        </div>
      </div>
      <IpList
        items={(access?.banned ?? []).map((entry) => entry.ip)}
        meta={reasons}
        emptyLabel={L("暂无", "none")}
        removeLabel={L("解封", "Unban")}
        busy={busy}
        onRemove={(ip) => void act("unban", ip, L(`已解封 ${ip}`, `unbanned ${ip}`))}
      />

      <div className="space-y-1 px-4 py-3">
        <label htmlFor={banId} className={LABEL_CLASS}>
          {L("手动封禁", "Ban manually")}
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id={banId}
            value={banInput}
            onChange={(event) => setBanInput(event.target.value)}
            spellCheck={false}
            placeholder={L("IP 地址", "IP address")}
            className={INPUT_CLASS}
          />
          <ActionButton
            tone="danger"
            disabled={busy || !banInput.trim()}
            onClick={() => {
              const ip = requireIp(banInput);
              if (!ip) return;
              setBanInput("");
              void act("ban", ip, L(`已封禁 ${ip}`, `banned ${ip}`));
            }}
          >
            {L("封禁", "Ban")}
          </ActionButton>
        </div>
      </div>

      <div className="px-4 pb-1 pt-3">
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--mail-ink-2)]">
          {L("黑名单（永久挡）", "Blacklist")}
          <Pill tone={access?.blacklist.length ? "error" : "muted"}>{access?.blacklist.length ?? 0}</Pill>
        </div>
      </div>
      <div className="space-y-1 px-4 pb-2 pt-1">
        <div className="flex items-center gap-1.5">
          <label htmlFor={blackId} className="sr-only">
            {L("加入黑名单的 IP", "IP to blacklist")}
          </label>
          <input
            id={blackId}
            value={blackInput}
            onChange={(event) => setBlackInput(event.target.value)}
            spellCheck={false}
            placeholder={L("IP 地址", "IP address")}
            className={INPUT_CLASS}
          />
          <ActionButton
            tone="plain"
            disabled={busy || !blackInput.trim()}
            onClick={() => {
              const ip = requireIp(blackInput);
              if (!ip) return;
              setBlackInput("");
              void act("blacklist-add", ip, L(`已加入黑名单 ${ip}`, `${ip} blacklisted`));
            }}
          >
            {L("加入", "Add")}
          </ActionButton>
        </div>
      </div>
      <IpList
        items={access?.blacklist ?? []}
        emptyLabel={L("暂无", "none")}
        removeLabel={L("移除", "Remove")}
        busy={busy}
        onRemove={(ip) => void act("blacklist-del", ip, L(`已移出黑名单 ${ip}`, `${ip} removed`))}
      />

      <div className="px-4 pb-1 pt-3">
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--mail-ink-2)]">
          {L("白名单（永不封）", "Whitelist")}
          <Pill tone={access?.whitelist.length ? "ok" : "muted"}>{access?.whitelist.length ?? 0}</Pill>
        </div>
      </div>
      <div className="space-y-1 px-4 pb-2 pt-1">
        <div className="flex items-center gap-1.5">
          <label htmlFor={whiteId} className="sr-only">
            {L("加入白名单的 IP", "IP to whitelist")}
          </label>
          <input
            id={whiteId}
            value={whiteInput}
            onChange={(event) => setWhiteInput(event.target.value)}
            spellCheck={false}
            placeholder={L("IP 地址", "IP address")}
            className={INPUT_CLASS}
          />
          <ActionButton
            tone="plain"
            disabled={busy || !whiteInput.trim()}
            onClick={() => {
              const ip = requireIp(whiteInput);
              if (!ip) return;
              setWhiteInput("");
              void act("whitelist-add", ip, L(`已加入白名单 ${ip}`, `${ip} whitelisted`));
            }}
          >
            {L("加入", "Add")}
          </ActionButton>
        </div>
      </div>
      <IpList
        items={access?.whitelist ?? []}
        emptyLabel={L("暂无", "none")}
        removeLabel={L("移除", "Remove")}
        busy={busy}
        onRemove={(ip) => void act("whitelist-del", ip, L(`已移出白名单 ${ip}`, `${ip} removed`))}
      />

      {error || note ? (
        <div className="space-y-1.5 px-4 pb-3">
          <Note tone="error">{error}</Note>
          <Note tone="ok">{note}</Note>
        </div>
      ) : null}
    </SettingsCard>
  );
}

/* ------------------------------------------------------------------ modal */

const NAV_ITEMS: Array<{ id: SettingsTab; zh: string; en: string; Icon: typeof SlidersHorizontal }> = [
  { id: "general", zh: "通用", en: "General", Icon: SlidersHorizontal },
  { id: "sources", zh: "来源", en: "Sources", Icon: Server },
  { id: "egress", zh: "对外出口", en: "Egress", Icon: Share2 },
  { id: "ai", zh: "AI 助手", en: "AI", Icon: Sparkles },
  { id: "security", zh: "安全", en: "Security", Icon: ShieldCheck },
];

export function SettingsModal(props: SettingsModalProps): JSX.Element {
  const {
    open,
    onOpenChange,
    initialTab,
    lang,
    setLang,
    theme,
    setTheme,
    onProvidersChanged,
    preferences,
    onPreferenceChange,
    persistenceMode,
  } = props;
  const L = makeBi(lang);
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? "general");

  // Opening the panel always lands on the supplied initialTab, so a caller can re-target the same page
  // on every open; without one, the page the operator left last time is kept.
  useEffect(() => {
    if (!open) return;
    if (initialTab) setTab(initialTab);
  }, [open, initialTab]);

  const active = NAV_ITEMS.find((item) => item.id === tab) ?? NAV_ITEMS[0];
  const activeLabel = lang === "zh" ? active.zh : active.en;

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={L("设置", "Settings")}
      description={L(
        "ClawEmail 设置面板：通用、来源、对外出口、AI 助手与安全。",
        "ClawEmail settings: general, sources, egress, AI assistant and security.",
      )}
      panelClassName={cn(
        "flex h-[min(640px,84vh)] w-[min(860px,92vw)] overflow-hidden",
        "rounded-[18px] border border-[var(--mail-border-strong)] bg-[var(--mail-settings-bg)]",
        "text-[var(--mail-ink)] shadow-[var(--mail-modal-shadow)]",
      )}
    >
      {/* frosted system-settings sidebar */}
      <aside className="flex w-[200px] shrink-0 select-none flex-col justify-between border-r border-[var(--mail-border)] bg-[var(--mail-settings-sidebar)] px-2.5 pb-3 pt-4 backdrop-blur-xl">
        <nav className="space-y-0.5" aria-label={L("设置分区", "Settings sections")}>
          {NAV_ITEMS.map((item) => {
            const Icon = item.Icon;
            const isActive = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={isActive ? "page" : undefined}
                onClick={() => setTab(item.id)}
                className={cn(
                  "relative z-10 flex min-h-[34px] w-full cursor-pointer items-center gap-2.5 rounded-[9px] px-2.5 py-1.5 text-[13px] transition-colors",
                  isActive
                    ? "font-medium text-[var(--mail-ink)]"
                    : "text-[var(--mail-ink-2)] hover:text-[var(--mail-ink)]",
                  FOCUS_RING,
                )}
              >
                {isActive ? (
                  <motion.span
                    layoutId="mail-settings-nav-pill"
                    transition={SPRING_SNAPPY}
                    className="absolute inset-0 -z-10 rounded-[9px] bg-[var(--mail-settings-nav-active)]"
                  />
                ) : null}
                <Icon
                  className={cn(
                    "h-4 w-4 shrink-0",
                    isActive ? "text-[var(--mail-ink)]" : "text-[var(--mail-ink-2)]",
                  )}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 text-left leading-tight">{lang === "zh" ? item.zh : item.en}</span>
              </button>
            );
          })}
        </nav>
        <div className="px-2.5 text-[11px] tabular-nums text-[var(--mail-ink-3)]">ClawEmail</div>
      </aside>

      {/* form canvas */}
      <div className="flex min-w-0 flex-1 flex-col bg-[var(--mail-settings-bg)]">
        <div className="flex h-12 shrink-0 items-center justify-between px-7">
          <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--mail-ink)]">{activeLabel}</h3>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label={L("关闭设置", "Close settings")}
            title={L("关闭设置", "Close settings")}
            className={cn(
              "flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full",
              "text-[var(--mail-ink-3)] transition-colors hover:bg-[var(--mail-settings-control)] hover:text-[var(--mail-ink)]",
              FOCUS_RING,
            )}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mail-scroll flex-1 overflow-y-auto px-7 pb-7 pt-1" role="region" aria-label={activeLabel}>
          <motion.div
            key={tab}
            initial={{ opacity: 0.92, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={TRANSITION_FAST}
            className="space-y-5"
          >
            {tab === "general" ? (
              <GeneralSection
                L={L}
                lang={lang}
                setLang={setLang}
                theme={theme}
                setTheme={setTheme}
                preferences={preferences}
                onPreferenceChange={onPreferenceChange}
                persistenceMode={persistenceMode}
              />
            ) : null}
            {tab === "sources" ? <SourcesSection L={L} onProvidersChanged={onProvidersChanged} /> : null}
            {tab === "egress" ? <EgressSection L={L} /> : null}
            {tab === "ai" ? <AiSection L={L} /> : null}
            {tab === "security" ? <SecuritySection L={L} /> : null}
          </motion.div>
        </div>
      </div>
    </ModalDialog>
  );
}

