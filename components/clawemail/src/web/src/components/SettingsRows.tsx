// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - ported from src/components/SettingsRows.tsx (read-only): the card / toggle / select rows every
//     settings page is built from keep their geometry (14px card, 0.5px hairline dividers, 13px titles,
//     11px descriptions, 28px select, 38x22 switch) and their a11y wiring (label + aria-describedby)
//   - renamed the --waftmail-* prefix to --mail-*; every surface reads the shared token set in
//     styles/index.css (--mail-settings-sidebar/bg/card/card-shadow/nav-active/control/control-hover),
//     so this file declares no palette of its own and exports no token strings
//   - the switch thumb keeps upstream's easing through the shared `.mail-switch-thumb` class
//     (styles/index.css:469-472 — transform 200ms cubic-bezier(0.22, 1, 0.36, 1)) and is painted with
//     --mail-paper over --mail-shadow-sm instead of a hardcoded white fill
// Upstream project: github.com/peng2132/WaftMail — src/components/SettingsRows.tsx (Apache-2.0).
import { Children, Fragment, useId, type ReactNode } from "react";
import * as Switch from "@radix-ui/react-switch";
import { ChevronsUpDown } from "lucide-react";

import { cn } from "../lib/cn";

export const SETTINGS_CARD_CLASS =
  "rounded-[14px] bg-[var(--mail-settings-card)] shadow-[var(--mail-settings-card-shadow)] overflow-hidden";

export function SettingsCard({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const valid = Children.toArray(children).filter(Boolean);
  return (
    <div className={cn(SETTINGS_CARD_CLASS, className)}>
      {valid.map((child, idx) => (
        <Fragment key={idx}>
          {idx > 0 && (
            <div className="mx-4 h-[0.5px] bg-[var(--mail-border)]" />
          )}
          {child}
        </Fragment>
      ))}
    </div>
  );
}

export function SettingsToggleRow({
  title,
  description,
  checked,
  disabled,
  onChange,
}: {
  title: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (val: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3 min-h-[46px]">
      <div className="min-w-0">
        <label htmlFor={id} className="block text-[13px] text-[var(--mail-ink)] leading-snug">
          {title}
        </label>
        {description && (
          <div id={`${id}-description`} className="text-[11px] text-[var(--mail-ink-3)] mt-0.5 leading-snug">
            {description}
          </div>
        )}
      </div>
      <Switch.Root
        id={id}
        aria-describedby={description ? `${id}-description` : undefined}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="w-[38px] h-[22px] rounded-full bg-[var(--mail-settings-control-hover)] data-[state=checked]:bg-[var(--mail-accent)] transition-colors duration-150 relative shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mail-accent)] disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Switch.Thumb className="mail-switch-thumb block w-[18px] h-[18px] rounded-full bg-[var(--mail-paper)] shadow-[var(--mail-shadow-sm)] translate-x-[2px] data-[state=checked]:translate-x-[18px]" />
      </Switch.Root>
    </div>
  );
}

export function SettingsSelectRow({
  title,
  description,
  value,
  onChange,
  options,
}: {
  title: string;
  description?: string;
  value: string;
  onChange: (val: string) => void;
  options: Array<{ value: string; label: string }>;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 min-h-[46px]">
      <div className="min-w-0 flex-1 basis-[9rem]">
        <label htmlFor={id} className="block text-[13px] text-[var(--mail-ink)] leading-snug">
          {title}
        </label>
        {description && (
          <div id={`${id}-description`} className="text-[11px] text-[var(--mail-ink-3)] mt-0.5 leading-snug">
            {description}
          </div>
        )}
      </div>
      <div className="relative min-w-0 max-w-full shrink-0">
        <select
          id={id}
          aria-describedby={description ? `${id}-description` : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="h-[28px] max-w-full appearance-none rounded-[7px] bg-[var(--mail-settings-control)] hover:bg-[var(--mail-settings-control-hover)] pl-3 pr-7 text-[12.5px] text-[var(--mail-ink)] cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mail-accent)]"
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <ChevronsUpDown className="w-3.5 h-3.5 text-[var(--mail-ink-3)] pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" />
      </div>
    </div>
  );
}
