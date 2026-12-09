// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
// ported from src/components/ProviderIcon.tsx with the artwork box, per-provider table and the
// monochrome fallback kept 1:1; --waftmail-* became --mail-* and imports are relative (no `@/`
// alias). ClawEmail additions: `claw` / `php` / `cf` source kinds map onto the upstream 163,
// IMAP and iCloud artwork, the `demo` (Waft) entry is dropped, the `useUiLanguage` re-render is
// dropped (alt text is literal, this app has no uiText catalog), and the AccountIcon/DomainIcon
// helpers stay out until lib/domainIcon exists.
import { Mail } from "lucide-react";
import { cn } from "../lib/cn";
import gmailSvg from "../assets/providers/gmail.svg";
import outlookSvg from "../assets/providers/outlook.svg";
import icloudSvg from "../assets/providers/icloud.svg";
import qqSvg from "../assets/providers/qq.svg";
import netease163Svg from "../assets/providers/netease163.svg";
import netease126Svg from "../assets/providers/netease126.svg";
import fastmailSvg from "../assets/providers/fastmail.svg";
import yahooSvg from "../assets/providers/yahoo.svg";
import zohoSvg from "../assets/providers/zoho.svg";
import exmailSvg from "../assets/providers/exmail.svg";
import aliyunSvg from "../assets/providers/aliyun.svg";
import feishuSvg from "../assets/providers/feishu.svg";
import imapSvg from "../assets/providers/imap.svg";

/**
 * Every icon shows its artwork within the same visible box: 20 of 24 units, the
 * proportion the bundled logos are drawn at. `scale` shrinks artwork that fills its
 * whole square.
 */
const VISIBLE_SHARE = 20 / 24;

/** Upstream provider kinds, verbatim, so ported account screens keep type-checking. */
export type ProviderKind =
  | "gmail"
  | "outlook"
  | "icloud"
  | "qq"
  | "netease163"
  | "netease126"
  | "fastmail"
  | "yahoo"
  | "zoho"
  | "exmailQq"
  | "aliyunQiye"
  | "feishu"
  | "customImap";

/** ClawEmail source kinds (mirrors `SourceNavItem["providerType"]` in store/types.ts). */
export type ClawProviderKind = "claw" | "php" | "cf";

export type ProviderIconKind = ProviderKind | ClawProviderKind;

interface ProviderAsset {
  src: string;
  alt: string;
  monochrome?: boolean;
  scale?: number;
}

const PROVIDER_ASSETS: Record<ProviderKind, ProviderAsset> = {
  gmail: { src: gmailSvg, alt: "Gmail" },
  outlook: { src: outlookSvg, alt: "Outlook" },
  icloud: { src: icloudSvg, alt: "iCloud Mail" },
  qq: { src: qqSvg, alt: "QQ 邮箱", scale: VISIBLE_SHARE },
  netease163: { src: netease163Svg, alt: "网易 163 邮箱" },
  netease126: { src: netease126Svg, alt: "网易 126 邮箱" },
  fastmail: { src: fastmailSvg, alt: "Fastmail" },
  yahoo: { src: yahooSvg, alt: "Yahoo Mail" },
  zoho: { src: zohoSvg, alt: "Zoho Mail" },
  exmailQq: { src: exmailSvg, alt: "腾讯企业邮" },
  aliyunQiye: { src: aliyunSvg, alt: "阿里企业邮" },
  feishu: { src: feishuSvg, alt: "飞书邮箱" },
  customImap: { src: imapSvg, alt: "IMAP / SMTP", monochrome: true },
};

/**
 * ClawEmail source kinds. `claw` sources are 163 sub-mailboxes, `php` sources go through the
 * generic IMAP/SMTP bridge, and Cloudflare routing aliases have no upstream artwork, so `cf`
 * shares the monochrome Mail glyph (same fallback upstream gives custom IMAP accounts).
 */
const CLAW_ASSETS: Record<ClawProviderKind, ProviderAsset> = {
  claw: { src: netease163Svg, alt: "网易 163 邮箱" },
  php: { src: imapSvg, alt: "IMAP / SMTP", monochrome: true },
  cf: { src: imapSvg, alt: "Cloudflare 邮件路由", monochrome: true },
};

function isClawKind(provider: ProviderIconKind): provider is ClawProviderKind {
  return provider === "claw" || provider === "php" || provider === "cf";
}

function assetFor(provider: ProviderIconKind): ProviderAsset {
  if (isClawKind(provider)) return CLAW_ASSETS[provider];
  return PROVIDER_ASSETS[provider] ?? PROVIDER_ASSETS.customImap;
}

export function ProviderIcon({
  provider,
  size = 20,
  className,
}: {
  provider: ProviderIconKind;
  size?: number;
  className?: string;
}) {
  const asset = assetFor(provider);

  if (asset.monochrome) {
    return (
      <Mail
        aria-label={asset.alt}
        width={size}
        height={size}
        strokeWidth={1.75}
        className={cn("inline-block shrink-0 text-[var(--mail-ink-2)]", className)}
      />
    );
  }

  return (
    <img
      src={asset.src}
      alt={asset.alt}
      width={size}
      height={size}
      draggable={false}
      style={{
        width: size,
        height: size,
        transform: asset.scale ? `scale(${asset.scale})` : undefined,
      }}
      className={cn("inline-block shrink-0 object-contain select-none", className)}
    />
  );
}
