import { useEffect, useState } from "react";
import { fetchListeners, isListenerLive, listenerStatus, type ListenerSnapshot } from "../api";
import { usePrefs } from "../i18n";
import { parseServerTime } from "../time";

type Props = {
  refreshSignal: number;
  onError: (msg: string) => void;
};

function fmt(value?: string | null): string {
  if (!value) return "—";
  const date = parseServerTime(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

// 只有真实状态：connected/running/open→ok；retrying→muted；stopped/closed/error→danger。
function statusToTag(status: string): "ok" | "muted" | "danger" {
  if (status === "connected" || status === "running" || status === "open") return "ok";
  if (status === "stopped" || status === "closed" || status === "error") return "danger";
  return "muted";
}

export function ListenersView({ refreshSignal, onError }: Props) {
  const { t } = usePrefs();
  const [items, setItems] = useState<ListenerSnapshot[]>([]);
  const [busy, setBusy] = useState(false);

  async function load() {
    setBusy(true);
    try {
      const data = await fetchListeners();
      setItems(data);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    load();
  }, [refreshSignal]);

  if (items.length === 0) {
    return (
      <div className="empty-state">
        <span className="big">{busy ? t("lis.empty.busy") : t("lis.empty.idle")}</span>
        {t("lis.empty.body")}
      </div>
    );
  }

  return (
    <div className="listeners-grid stagger">
      {items.map((item) => {
        const status = listenerStatus(item);
        const tag = statusToTag(status);
        const live = isListenerLive(item);
        const err = item.lastError || item.error;
        const retry = item.retry ?? 0;
        return (
          <div className="listener-card" key={item.email}>
            <div className="top">
              <div className="em">{item.email}</div>
              <span className={`tag ${tag}`}>
                <span className={`dot ${live ? "live" : tag === "danger" ? "danger" : ""}`} />
                {status}
                {status === "retrying" && retry > 0 ? ` · ${retry}` : ""}
              </span>
            </div>
            <dl>
              <dt>{t("lis.field.started")}</dt>
              <dd>{fmt(item.startedAt)}</dd>
              <dt>{t("lis.field.lastEvt")}</dt>
              <dd>{fmt(item.lastEventAt)}</dd>
              {err ? (
                <>
                  <dt>{t("lis.field.error")}</dt>
                  <dd style={{ color: "var(--danger)" }}>{err}</dd>
                </>
              ) : null}
            </dl>
          </div>
        );
      })}
    </div>
  );
}
