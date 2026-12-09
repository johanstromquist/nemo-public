/**
 * Accent tones offered in Settings. The choice is saved in Nemo's app settings (SQLite) and rendered into the page as
 * html[data-accent], so it survives restarts and browser profiles. Shared by the server (validation, page CSS, favicon)
 * and the dashboard page (the picker).
 */
export const ACCENTS = ["teal", "blue", "indigo", "violet", "rose", "amber", "green", "graphite"] as const;
export type Accent = typeof ACCENTS[number];

/** The tone shown while none is saved. Its tones equal the colours in the base stylesheet, so an unchosen accent looks as Nemo always has. */
export const DEFAULT_ACCENT: Accent = "indigo";

/**
 * Each tone's colour per appearance. `dark` and `light` are the accent itself (links, icons, focus, selected rows, button fills);
 * each is checked in accent.test.ts for contrast against its appearance's surfaces and against the text drawn on a button fill.
 */
export const ACCENT_TONES: Record<Accent, { dark: string; light: string }> = {
  teal: { dark: "#4fb3a9", light: "#1c756d" },
  blue: { dark: "#6fa0ff", light: "#2459c7" },
  indigo: { dark: "#8995ff", light: "#465ac7" },
  violet: { dark: "#b48cff", light: "#7a3fc4" },
  rose: { dark: "#f27a9a", light: "#be3460" },
  amber: { dark: "#e7b04f", light: "#9a5600" },
  green: { dark: "#5cc28a", light: "#1d7a45" },
  graphite: { dark: "#b6bfcb", light: "#3f4753" },
};

/** Text colour drawn on a filled accent surface: near-black on the light dark-theme tones, white on the deep light-theme tones. */
export const ON_ACCENT = { dark: "#10141a", light: "#ffffff" } as const;

export function isAccent(value: unknown): value is Accent {
  return typeof value === "string" && (ACCENTS as readonly string[]).includes(value);
}
