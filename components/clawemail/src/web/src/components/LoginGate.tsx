// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the centered frosted "liquid glass" card is the idiom of src/components/CommandPalette.tsx:520-536
//     (glass plane + --waftmail-modal-shadow + rounded-2xl) and src/components/ModalDialog.tsx:22-40,
//     re-pointed at ClawEmail's --mail-* tokens (glass / paper / ink / border / accent / liquid-*)
//   - changes: ClawEmail's admin-password gate (previously layout/LoginPage.tsx + hooks/useSession.ts)
//     rebuilt as one self-contained, prop-driven component: it calls the REAL endpoints
//     verifyAdminPassword() -> setAdminPassword() -> onAuthenticated(), and takes language/theme
//     from props instead of the PrefsBar context so it owns no global state. No Tauri, no store,
//     no invented endpoint, no WaftMail copy or branding: the copy is ClawEmail's own.
//   - changes (review round 1): failures are now explained from the real ApiError statuses
//     (401 wrong password / 403 banned IP / 503 ADMIN_PASSWORD_UNCONFIGURED / 5xx / no response) in
//     both languages, and the submit button is a soft accent fill (accent-soft + accent-text) instead
//     of an accent fill with hardcoded white text.
// ClawEmail login gate: one centered frosted card, one password field, Enter to enter.
import { useState, type FormEvent } from "react";
import type { JSX } from "react";
import { ArrowRight, LoaderCircle, Moon, Sun } from "lucide-react";
import { ApiError, setAdminPassword, verifyAdminPassword } from "../api";

export interface LoginGateProps {
  onAuthenticated: () => void;
  lang: "zh" | "en";
  setLang: (l: "zh" | "en") => void;
  theme: "light" | "dark";
  setTheme: (t: "light" | "dark") => void;
}

/**
 * Turn a failed sign-in into something true and actionable, in the reader's language.
 * The statuses are the ones the panel really returns (server/app.ts:99-117):
 *   503 ADMIN_PASSWORD_UNCONFIGURED — the server has no panel password yet,
 *   403 forbidden                  — this IP is banned/blocked,
 *   401 unauthorized               — the password is wrong (and each wrong one is counted;
 *                                    FAIL_LIMIT = 10, server/ip-guard.ts:11,77),
 * plus a thrown fetch (no response at all) and the non-JSON/HTML case api.ts already words.
 */
function describeLoginFailure(err: unknown, L: (zh: string, en: string) => string): string {
  if (!(err instanceof ApiError)) {
    const detail = err instanceof Error ? err.message : String(err);
    if (!detail) return L("登录失败，请重试。", "Sign-in failed — try again.");
    return L(`无法连接服务端：${detail}`, `Cannot reach the server: ${detail}`);
  }
  if (err.status === 401 || err.message === "unauthorized") {
    return L(
      "管理密码错误。连续输错会触发 IP 自动封禁（默认 10 次），需要时可在服务端解封。",
      "Incorrect admin password. Repeated failures auto-ban this IP (10 by default); unban it on the server if needed."
    );
  }
  if (err.status === 403) {
    return L(
      "当前 IP 已被封禁，服务端拒绝了这次登录。请在服务端访问控制里解封后再试。",
      "This IP is blocked, so the server refused the sign-in. Unban it in the server's access control first."
    );
  }
  if (err.status === 503 && (err.code === "ADMIN_PASSWORD_UNCONFIGURED" || err.message.includes("ADMIN_PASSWORD"))) {
    return L(
      "服务端还没有配置 ADMIN_PASSWORD，请先设置后再登录。",
      "The server has no ADMIN_PASSWORD configured yet — set it, then sign in."
    );
  }
  if (err.status === 429) {
    return L("尝试过于频繁，请稍后重试。", "Too many attempts — wait a moment, then try again.");
  }
  if (err.status >= 500) {
    return L(`服务端错误（HTTP ${err.status}）：${err.message}`, `Server error (HTTP ${err.status}): ${err.message}`);
  }
  if (err.status >= 400) {
    return L(`登录失败（HTTP ${err.status}）：${err.message}`, `Sign-in failed (HTTP ${err.status}): ${err.message}`);
  }
  return err.message;
}

export function LoginGate({ onAuthenticated, lang, setLang, theme, setTheme }: LoginGateProps): JSX.Element {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const L = (zh: string, en: string) => (lang === "zh" ? zh : en);

  // The password is never trusted locally: the server must accept it before it is stored, and
  // only then does the gate report success. A rejected password leaves nothing behind.
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError("");
    try {
      await verifyAdminPassword(password);
      setAdminPassword(password);
      onAuthenticated();
    } catch (err) {
      setError(describeLoginFailure(err, L));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="relative flex min-h-dvh w-full items-center justify-center overflow-hidden bg-[var(--mail-bg)] px-5 py-12 text-[var(--mail-ink)]">
      {/* Soft gradient bed. Both stops are token-only, so light and dark switch together. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          backgroundImage:
            "radial-gradient(760px 500px at 16% 6%, var(--mail-accent-soft), transparent 68%)," +
            "radial-gradient(700px 520px at 86% 94%, color-mix(in srgb, var(--mail-accent) 9%, transparent), transparent 72%)"
        }}
      />

      {/* Language + theme pills, upper right. */}
      <div className="absolute right-4 top-4 z-10 flex items-center gap-2 sm:right-6 sm:top-6">
        <div
          role="group"
          aria-label={L("语言", "Language")}
          className="flex h-8 items-center gap-0.5 rounded-full border border-[var(--mail-liquid-border)] bg-[var(--mail-liquid-bg)] px-1 shadow-[var(--mail-liquid-shadow)] backdrop-blur-xl"
        >
          <button
            type="button"
            onClick={() => setLang("zh")}
            aria-pressed={lang === "zh"}
            className={cnPill(lang === "zh")}
          >
            中
          </button>
          <button
            type="button"
            onClick={() => setLang("en")}
            aria-pressed={lang === "en"}
            className={cnPill(lang === "en")}
          >
            EN
          </button>
        </div>

        <button
          type="button"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          aria-pressed={theme === "dark"}
          title={theme === "dark" ? L("切换到亮色", "switch to light") : L("切换到暗色", "switch to dark")}
          aria-label={theme === "dark" ? L("切换到亮色", "switch to light") : L("切换到暗色", "switch to dark")}
          className="flex h-8 w-8 items-center justify-center rounded-full border border-[var(--mail-liquid-border)] bg-[var(--mail-liquid-bg)] text-[var(--mail-ink-2)] shadow-[var(--mail-liquid-shadow)] backdrop-blur-xl transition-colors hover:bg-[var(--mail-liquid-hover)] hover:text-[var(--mail-ink)]"
        >
          {theme === "dark" ? <Sun className="h-[15px] w-[15px]" /> : <Moon className="h-[15px] w-[15px]" />}
        </button>
      </div>

      <form
        onSubmit={submit}
        className="relative z-10 w-full max-w-[360px] rounded-[26px] border border-[var(--mail-border)] bg-[var(--mail-glass)] p-7 shadow-[var(--mail-modal-shadow)] backdrop-blur-2xl"
      >
        <div className="flex items-baseline justify-between gap-3">
          {/* One line: the wordmark and its dot, nothing stacked under it. */}
          <span className="text-[22px] font-semibold leading-none tracking-[-0.025em] text-[var(--mail-ink)]">
            claw<span className="text-[var(--mail-accent)]">.</span>
          </span>
          <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--mail-ink-3)]">
            {L("入口 · 闸门", "access · gate")}
          </span>
        </div>

        <p className="mt-2 text-[12.5px] leading-snug text-[var(--mail-ink-2)]">
          {L("输入管理密码，进入邮箱控制台。", "Enter the admin password to open the console.")}
        </p>

        <label
          htmlFor="mail-login-password"
          className="mt-6 block text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[var(--mail-ink-3)]"
        >
          {L("管理密码", "admin password")}
        </label>
        <input
          id="mail-login-password"
          type="password"
          autoFocus
          autoComplete="current-password"
          spellCheck={false}
          value={password}
          disabled={busy}
          placeholder={L("请输入 ADMIN_PASSWORD", "enter ADMIN_PASSWORD")}
          onChange={(event) => {
            setPassword(event.target.value);
            if (error) setError("");
          }}
          className="mt-1.5 h-10 w-full rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface)] px-3 text-[14px] text-[var(--mail-ink)] outline-none transition-colors placeholder:text-[var(--mail-ink-3)] focus:border-[var(--mail-accent)] focus:ring-2 focus:ring-[var(--mail-accent-soft)] disabled:opacity-60"
        />

        <button
          type="submit"
          disabled={busy || !password}
          className="press-scale mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-[var(--mail-accent-soft)] bg-[var(--mail-accent-soft)] px-4 text-[13.5px] font-semibold text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-45"
        >
          {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
          <span>{busy ? L("核验中…", "verifying…") : L("进入", "enter")}</span>
          {busy ? null : <ArrowRight className="h-4 w-4" />}
        </button>

        {error ? (
          <p
            role="alert"
            className="mt-3 rounded-lg px-3 py-2 text-[12px] leading-snug text-[var(--mail-red)]"
            style={{ background: "color-mix(in srgb, var(--mail-red) 12%, transparent)" }}
          >
            {error}
          </p>
        ) : null}

        <p className="mt-4 text-center text-[11px] text-[var(--mail-ink-3)]">
          {L("回车键直接登录", "Press Enter to sign in")}
        </p>
      </form>
    </main>
  );
}

/** One segmented pill, on/off through tokens only (no hardcoded fill). */
function cnPill(active: boolean): string {
  return [
    "flex h-6 min-w-[28px] items-center justify-center rounded-full px-1.5 text-[11px] font-semibold transition-colors",
    active
      ? "bg-[var(--mail-wash-strong)] text-[var(--mail-ink)]"
      : "text-[var(--mail-ink-3)] hover:bg-[var(--mail-liquid-hover)] hover:text-[var(--mail-ink-2)]"
  ].join(" ");
}
