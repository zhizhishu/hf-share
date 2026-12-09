import { useCallback, useEffect, useState } from "react";
import { getAdminPassword, setAdminPassword, verifyAdminPassword } from "../api";
import { usePrefs } from "../i18n";

/**
 * Admin-password gate. The stored password is still verified against
 * `/api/auth/claw/status` on load (never trusted blindly), and only kept in
 * localStorage after the server accepts it — same contract as before the rewrite.
 */
export function useSession() {
  const { t } = usePrefs();
  const initial = getAdminPassword();
  const [password, setPassword] = useState("");
  const [input, setInput] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(Boolean(initial));

  const formatError = useCallback(
    (err: unknown): string => {
      const message = err instanceof Error ? err.message : String(err);
      return message === "unauthorized" ? t("login.error.unauthorized") : message;
    },
    [t]
  );

  const login = useCallback(
    async (nextPassword?: string) => {
      const candidate = nextPassword ?? input;
      if (!candidate) return;
      setBusy(true);
      setError("");
      try {
        await verifyAdminPassword(candidate);
        setAdminPassword(candidate);
        setPassword(candidate);
      } catch (err) {
        const message = formatError(err);
        setAdminPassword("");
        setPassword("");
        setError(message);
        if (message === t("login.error.unauthorized")) setInput("");
      } finally {
        setBusy(false);
      }
    },
    [formatError, input, t]
  );

  useEffect(() => {
    const saved = getAdminPassword();
    if (!saved) return;
    void login(saved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const logout = useCallback(() => {
    setAdminPassword("");
    setPassword("");
    setInput("");
    setError("");
  }, []);

  return {
    password,
    input,
    setInput: (value: string) => {
      setInput(value);
      setError("");
    },
    error,
    busy,
    login,
    logout
  };
}
