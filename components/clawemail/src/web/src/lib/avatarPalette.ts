// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
// none to the hash or the seven tones — the file is ported as-is from
// src/lib/avatarPalette.ts (read-only). ClawEmail adds `getAvatarLetter` for its mail rows.

export interface AvatarTone {
  bg: string;
  fg: string;
  ring: string;
}

const LIGHT_DARK_TONES: Array<{
  lightBg: string;
  lightFg: string;
  darkBg: string;
  darkFg: string;
}> = [
  // Sapphire
  { lightBg: "#E6F1FE", lightFg: "#0066CC", darkBg: "rgba(10,132,255,0.22)", darkFg: "#6EB8FF" },
  // Sage
  { lightBg: "#E6F5EC", lightFg: "#15803D", darkBg: "rgba(52,211,153,0.2)", darkFg: "#5EEAD4" },
  // Violet
  { lightBg: "#EFE9FE", lightFg: "#6D28D9", darkBg: "rgba(167,139,250,0.22)", darkFg: "#C4B5FD" },
  // Amber
  { lightBg: "#FEF3DC", lightFg: "#B45309", darkBg: "rgba(251,191,36,0.2)", darkFg: "#FCD34D" },
  // Rose
  { lightBg: "#FCE8EE", lightFg: "#BE185D", darkBg: "rgba(244,114,182,0.22)", darkFg: "#F9A8D4" },
  // Teal
  { lightBg: "#E3F6F4", lightFg: "#0F766E", darkBg: "rgba(45,212,191,0.2)", darkFg: "#5EEAD4" },
  // Indigo
  { lightBg: "#E8ECFD", lightFg: "#4338CA", darkBg: "rgba(129,140,248,0.22)", darkFg: "#A5B4FC" },
];

export function getAvatarStyle(seed: string, isDark: boolean): {
  backgroundColor: string;
  color: string;
} {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const tone = LIGHT_DARK_TONES[Math.abs(hash) % LIGHT_DARK_TONES.length];
  return {
    backgroundColor: isDark ? tone.darkBg : tone.lightBg,
    color: isDark ? tone.darkFg : tone.lightFg,
  };
}

/** ClawEmail addition: the single glyph shown inside the pastel avatar. */
export function getAvatarLetter(seed: string): string {
  const trimmed = seed.trim();
  if (!trimmed) return "?";
  const first = trimmed[0];
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}
