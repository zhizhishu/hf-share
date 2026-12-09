import { useCallback, useEffect, useState } from "react";
import {
  addCfProvider,
  deleteCfProvider,
  fetchCfAliases,
  fetchCfProviders,
  updateCfProvider,
  type CfAlias,
  type TempProviderPublic,
  type TempProviderType
} from "../api";
import { usePrefs } from "../i18n";

type Options = {
  enabled: boolean;
  onStatus: (msg: string) => void;
};

type ProviderPatch = {
  name?: string;
  type?: TempProviderType;
  endpoint?: string;
  domain?: string;
  password?: string;
  accountId?: string;
};

type ProviderInput = {
  name: string;
  type: TempProviderType;
  endpoint: string;
  domain: string;
  password: string;
  accountId?: string;
};

/**
 * Temp sources (php / cf / icloud) and their aliases. Each provider's aliases load
 * concurrently and independently — a 300-alias php source must not block the sidebar.
 * All CRUD paths are the existing /api/cf/* calls, unchanged.
 */
export function useTempSourceStore({ enabled, onStatus }: Options) {
  const { lang } = usePrefs();
  const [providers, setProviders] = useState<TempProviderPublic[]>([]);
  const [aliasesByProvider, setAliasesByProvider] = useState<Record<string, CfAlias[]>>({});
  const [providerId, setProviderId] = useState<string | undefined>(undefined);
  const [focusAlias, setFocusAlias] = useState<string | undefined>(undefined);
  const [category, setCategory] = useState<string>("claw");

  const reloadProviders = useCallback(async () => {
    const items = await fetchCfProviders();
    setProviders(items);
    return items;
  }, []);

  const reloadAliases = useCallback(async (id: string) => {
    try {
      const aliases = await fetchCfAliases(id);
      setAliasesByProvider((current) => ({ ...current, [id]: aliases }));
    } catch {
      setAliasesByProvider((current) => ({ ...current, [id]: [] }));
    }
  }, []);

  const reloadAllAliases = useCallback(() => {
    providers.forEach((provider) => {
      void reloadAliases(provider.id);
    });
  }, [providers, reloadAliases]);

  useEffect(() => {
    if (!enabled) return;
    reloadProviders()
      .then((items) => {
        items.forEach((provider) => {
          void reloadAliases(provider.id);
        });
      })
      .catch(() => setProviders([]));
  }, [enabled, reloadProviders, reloadAliases]);

  const add = useCallback(
    async (input: ProviderInput) => {
      const created = await addCfProvider(input);
      onStatus(
        lang === "zh" ? `已添加临时邮箱源 ${created.name}` : `added temp source ${created.name}`
      );
      await reloadProviders();
      setCategory(created.id);
      void reloadAliases(created.id);
      return created;
    },
    [lang, onStatus, reloadAliases, reloadProviders]
  );

  const update = useCallback(
    async (id: string, patch: ProviderPatch) => {
      await updateCfProvider(id, patch);
      onStatus(lang === "zh" ? "已更新源" : "source updated");
      await reloadProviders();
    },
    [lang, onStatus, reloadProviders]
  );

  const remove = useCallback(
    async (id: string) => {
      if (!confirm(lang === "zh" ? `删除临时邮箱源 ${id}？` : `Delete temp source ${id}?`)) return false;
      await deleteCfProvider(id);
      onStatus(lang === "zh" ? "已删除" : "deleted");
      await reloadProviders();
      return true;
    },
    [lang, onStatus, reloadProviders]
  );

  const reset = useCallback(() => {
    setProviders([]);
    setAliasesByProvider({});
    setProviderId(undefined);
    setFocusAlias(undefined);
    setCategory("claw");
  }, []);

  /** Open a specific alias of a source (sidebar alias click / provider card "open inbox"). */
  const openAlias = useCallback((id: string, local?: string) => {
    setProviderId(id);
    setFocusAlias(local);
    setCategory(id);
  }, []);

  return {
    providers,
    setProviders,
    aliasesByProvider,
    providerId,
    setProviderId,
    focusAlias,
    setFocusAlias,
    category,
    setCategory,
    reloadProviders,
    reloadAliases,
    reloadAllAliases,
    addProvider: add,
    updateProvider: update,
    deleteProvider: remove,
    openAlias,
    reset
  };
}
