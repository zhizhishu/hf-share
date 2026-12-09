// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: upstream read its labels from the WaftMail i18n module (`useUiLanguage`,
// `uiText`). ClawEmail keeps its own dictionary in src/web/src/i18n.tsx, which must not be
// edited by the rendering-security work, so the handful of strings this pipeline needs live
// here and follow the *same* persisted preference (`localStorage.lang`, then
// `navigator.languages`) that i18n.tsx writes and reads. Switching language in the app
// therefore switches these strings too, and nothing here needs a provider to be mounted.
// Upstream project: github.com/peng2132/WaftMail — src/components/SandboxedEmailFrame.tsx.

import { useMemo } from "react";

export type EmailUiLang = "en" | "zh";

export interface EmailUiLabels {
  frameTitle: string;
  blockedRemoteImages: (n: number) => string;
  blockedTrackers: (n: number, vendors: string[]) => string;
  showRemoteImages: string;
  hideRemoteImages: string;
  remoteImagesOn: string;
  expandQuotes: string;
  collapseQuotes: string;
  linksTitle: (n: number) => string;
  linkOpen: string;
  confirmTitle: string;
  confirmBody: string;
  confirmDomain: string;
  confirmOpen: string;
  confirmCopy: string;
  confirmCancel: string;
  confirmCopied: string;
  confirmUnsafe: string;
  confirmIpLiteral: string;
  confirmNoRefresh: string;
  mailtoLabel: string;
}

const EN: EmailUiLabels = {
  frameTitle: "Email body",
  blockedRemoteImages: (n) => (n === 1 ? "1 remote image blocked" : `${n} remote images blocked`),
  blockedTrackers: (n, vendors) => {
    const head = n === 1 ? "1 tracking pixel blocked" : `${n} tracking pixels blocked`;
    return vendors.length ? `${head} · ${vendors.join(", ")}` : head;
  },
  showRemoteImages: "Load images for this message",
  hideRemoteImages: "Block images again",
  remoteImagesOn: "Remote images are on for this message only · loaded without referrer",
  expandQuotes: "··· show quoted history",
  collapseQuotes: "hide quoted history",
  linksTitle: (n) => (n === 1 ? "1 link in this message" : `${n} links in this message`),
  linkOpen: "Open",
  confirmTitle: "Open external link?",
  confirmBody: "This address is outside the mailbox. Check the domain before you continue.",
  confirmDomain: "Domain",
  confirmOpen: "Open link",
  confirmCopy: "Copy address",
  confirmCancel: "Cancel",
  confirmCopied: "Address copied",
  confirmUnsafe: "This address uses a scheme that is not allowed, so it was not kept.",
  confirmIpLiteral: "The destination is a raw IP address, not a named site.",
  confirmNoRefresh: "Opens in a new tab with no referrer and no opener.",
  mailtoLabel: "Email address"
};

const ZH: EmailUiLabels = {
  frameTitle: "邮件正文",
  blockedRemoteImages: (n) => `已拦截 ${n} 张远程图片`,
  blockedTrackers: (n, vendors) => {
    const head = `已拦截 ${n} 个追踪像素`;
    return vendors.length ? `${head} · ${vendors.join("、")}` : head;
  },
  showRemoteImages: "仅本封加载图片",
  hideRemoteImages: "重新拦截图片",
  remoteImagesOn: "仅本封放行远程图片 · 不发送来源(referrer)",
  expandQuotes: "··· 展开历史引用",
  collapseQuotes: "收起历史引用",
  linksTitle: (n) => `本封邮件中的 ${n} 个链接`,
  linkOpen: "打开",
  confirmTitle: "确认打开外部链接？",
  confirmBody: "该地址在邮箱之外，请先核对域名再继续。",
  confirmDomain: "域名",
  confirmOpen: "打开链接",
  confirmCopy: "复制地址",
  confirmCancel: "取消",
  confirmCopied: "地址已复制",
  confirmUnsafe: "该地址使用了不允许的协议，已被丢弃。",
  confirmIpLiteral: "目标是一个裸 IP 地址，而不是可识别的站点名。",
  confirmNoRefresh: "将在新标签页打开，不带来源也不保留 opener。",
  mailtoLabel: "邮件地址"
};

/**
 * Resolve the current language exactly like `i18n.tsx#readLang` does, but without requiring a
 * provider: an explicit user choice wins, otherwise the browser's language list decides.
 */
export function resolveEmailUiLang(): EmailUiLang {
  if (typeof localStorage !== "undefined") {
    try {
      const saved = localStorage.getItem("lang");
      if (saved === "zh" || saved === "en") return saved;
    } catch {
      /* private mode: fall through to the navigator */
    }
  }
  if (typeof navigator === "undefined") return "en";
  const list =
    navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ""];
  return list.some((entry) => (entry || "").toLowerCase().startsWith("zh")) ? "zh" : "en";
}

export function emailUiLabels(lang: EmailUiLang = resolveEmailUiLang()): EmailUiLabels {
  return lang === "zh" ? ZH : EN;
}

/** Labels that refresh when the app language changes. */
export function useEmailUiLabels(): { lang: EmailUiLang; labels: EmailUiLabels } {
  const lang = resolveEmailUiLang();
  const labels = useMemo(() => emailUiLabels(lang), [lang]);
  return { lang, labels };
}
