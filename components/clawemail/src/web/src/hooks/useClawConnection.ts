import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  disconnectClaw,
  fetchClawAuthStatus,
  fetchListeners,
  refreshClawConnection,
  sendClawLoginCode,
  verifyClawLoginCode,
  type ClawAuthStatus,
  type ListenerSnapshot
} from "../api";
import { usePrefs } from "../i18n";

const LIVE_LISTENER_STATUSES = new Set(["running", "open"]);

type Options = {
  enabled: boolean;
  onError: (err: unknown) => void;
  onStatus: (msg: string) => void;
  /** Re-read the mailbox list after a successful bind/refresh (stable callback). */
  onMailboxesStale: () => Promise<unknown> | void;
};

/**
 * Claw binding (verification-code login), connection lifecycle and the listener snapshot
 * that the sidebar summarises and ListenersDrawer lists in full. Endpoints and copy are the
 * ones the old rail card used; nothing here invents a status field the server does not send.
 */
export function useClawConnection({ enabled, onError, onStatus, onMailboxesStale }: Options) {
  const { t } = usePrefs();
  const [auth, setAuth] = useState<ClawAuthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const [listeners, setListeners] = useState<ListenerSnapshot[]>([]);
  const [listenersBusy, setListenersBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const mailboxesRef = useRef(onMailboxesStale);
  mailboxesRef.current = onMailboxesStale;

  const reloadAuthStatus = useCallback(async () => {
    const data = await fetchClawAuthStatus();
    setAuth(data);
    return data;
  }, []);

  const reloadListeners = useCallback(async () => {
    setListenersBusy(true);
    try {
      const items = await fetchListeners();
      setListeners(items);
    } catch (err) {
      onError(err);
    } finally {
      setListenersBusy(false);
    }
  }, [onError]);

  useEffect(() => {
    if (!enabled) return;
    reloadAuthStatus().catch(onError);
  }, [enabled, reloadAuthStatus, onError]);

  // Listeners only exist while claw is bound; drop the stale snapshot when it is not.
  useEffect(() => {
    if (!enabled || !auth?.connected) {
      setListeners([]);
      return;
    }
    reloadListeners();
  }, [enabled, auth?.connected, reloadListeners]);

  useEffect(() => {
    if (!detailsOpen || !auth?.connected) return;
    reloadListeners();
  }, [detailsOpen, auth?.connected, reloadListeners]);

  const summary = useMemo(() => {
    let running = 0;
    let errors = 0;
    for (const item of listeners) {
      if (LIVE_LISTENER_STATUSES.has(item.status)) running++;
      if (item.status === "error" || item.error) errors++;
    }
    return { running, total: listeners.length, errors, busy: listenersBusy };
  }, [listeners, listenersBusy]);

  const sendCode = useCallback(async () => {
    setBusy(true);
    try {
      await sendClawLoginCode(email.trim());
      setCodeSent(true);
      onStatus(t("flash.code.sent"));
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }, [email, onError, onStatus, t]);

  const verifyCode = useCallback(async () => {
    setBusy(true);
    try {
      const result = await verifyClawLoginCode(email.trim(), code.trim());
      setAuth(result.auth);
      setCode("");
      setCodeSent(false);
      onStatus(t("flash.claw.bound", { n: result.syncedMailboxes }));
      void mailboxesRef.current();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }, [code, email, onError, onStatus, t]);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const result = await refreshClawConnection();
      setAuth(result.auth);
      onStatus(t("flash.claw.refreshed", { n: result.syncedMailboxes }));
      void mailboxesRef.current();
      await reloadListeners();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }, [onError, onStatus, reloadListeners, t]);

  const disconnect = useCallback(async () => {
    if (!confirm(t("confirm.disconnect"))) return false;
    setBusy(true);
    try {
      const result = await disconnectClaw();
      setAuth(result);
      setDetailsOpen(false);
      setListeners([]);
      onStatus(t("flash.claw.severed"));
      return true;
    } catch (err) {
      onError(err);
      return false;
    } finally {
      setBusy(false);
    }
  }, [onError, onStatus, t]);

  const reset = useCallback(() => {
    setAuth(null);
    setEmail("");
    setCode("");
    setCodeSent(false);
    setCardOpen(false);
    setDetailsOpen(false);
    setListeners([]);
    setDrawerOpen(false);
  }, []);

  return {
    auth,
    busy,
    email,
    setEmail,
    code,
    setCode: (value: string) => setCode(value.replace(/\D/g, "")),
    codeSent,
    sendCode,
    verifyCode,
    refresh,
    disconnect,
    reset,
    cardOpen,
    setCardOpen,
    detailsOpen,
    setDetailsOpen,
    reloadAuthStatus,
    listeners,
    listenersBusy,
    summary,
    reloadListeners,
    drawerOpen,
    setDrawerOpen
  };
}
