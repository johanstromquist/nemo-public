import { DEFAULT_ACCENT, isAccent, type Accent } from "./accent.js";

/**
 * The Nemo helmet as SVG, traced from src/assets/nemo-helmet-source.png (1024 x 1024). The tile, white details and dark
 * porthole are fixed; only the helmet body takes a colour, so the mark reads the same on light and dark surfaces.
 * Shared by the server (page and favicon) and the browser (live favicon). The PNGs in src/assets stay as fallbacks.
 */
const TILE = "#0f1018";
const DETAIL = "#f0f1f5";
const PORTHOLE = "#191c25";

/**
 * Body colour per accent: the accent's dark-theme tone (the tile is always dark). Amber is a little deeper and graphite
 * a mid grey so the body stays apart from the white details (contrast against white >= 1.9, against the tile >= 6).
 */
export const HELMET_COLORS: Record<Accent, string> = {
  teal: "#4fb3a9", blue: "#6fa0ff", indigo: "#8995ff", violet: "#b48cff",
  rose: "#f27a9a", amber: "#dca23f", green: "#5cc28a", graphite: "#8a94a3",
};

export function helmetColor(accent: string | null | undefined): string {
  return HELMET_COLORS[isAccent(accent) ? accent : DEFAULT_ACCENT];
}

/** Helmet body paths, drawn in this order: shoulders, dome, then (after the collar) the neck inside the collar. */
const SHOULDERS = "M98 800Q100 778 205 730L818 730Q925 778 925 800Q830 990 512 992Q194 990 98 800Z";
const COLLAR = "M252 676L772 676Q818 676 818 715Q818 760 760 790Q650 842 512 842Q374 842 264 790Q205 760 205 715Q205 676 252 676Z";
const NECK = "M252 676L772 676L772 700Q740 770 512 775Q284 770 252 700Z";

/**
 * SVG markup for the mark. `body` is a colour or a CSS value such as "var(--helmet)". `tile` false leaves the background
 * transparent. The size comes from the caller (attributes or CSS).
 */
export function helmetSvg(body: string, options: { tile?: boolean; className?: string; title?: string } = {}): string {
  const tile = options.tile ?? true;
  // A CSS variable is not valid in an SVG fill attribute, so it goes in a style attribute instead.
  const paint = body.startsWith("var(") ? `style="fill:${body}"` : `fill="${body}"`;
  const attributes = options.className ? ` class="${options.className}"` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"${attributes}${options.title ? ` role="img" aria-label="${options.title}"` : ` aria-hidden="true"`}>`
    + (tile ? `<rect width="1024" height="1024" fill="${TILE}"/>` : "")
    + `<rect x="380" y="55" width="263" height="92" rx="46" fill="${DETAIL}"/>`
    + `<rect x="108" y="338" width="150" height="250" rx="75" fill="${DETAIL}"/><rect x="766" y="338" width="150" height="250" rx="75" fill="${DETAIL}"/>`
    + `<g ${paint}><path d="${SHOULDERS}"/><circle cx="512" cy="468" r="338"/></g>`
    + `<path d="${COLLAR}" fill="${DETAIL}"/><path d="${NECK}" ${paint}/>`
    + `<circle cx="512" cy="461" r="240" fill="${DETAIL}"/><circle cx="512" cy="461" r="187" fill="${PORTHOLE}"/>`
    + `</svg>`;
}

/** A data: URL for a favicon in the given accent. */
export function helmetIconUrl(accent: string | null | undefined): string {
  return `data:image/svg+xml,${encodeURIComponent(helmetSvg(helmetColor(accent)))}`;
}

/**
 * Browser only: points the page icon (and so an Edge or Chrome --app window's title bar and taskbar button) at the
 * helmet in `accent`. The link element is replaced rather than edited, which browsers pick up more reliably.
 */
export function applyHelmetIcon(accent: string | null | undefined): void {
  const current = document.getElementById("nemo-icon");
  const href = helmetIconUrl(accent);
  if (current?.getAttribute("href") === href) return;
  const link = document.createElement("link");
  link.id = "nemo-icon"; link.rel = "icon"; link.type = "image/svg+xml"; link.setAttribute("sizes", "any"); link.href = href;
  if (current) current.replaceWith(link); else document.head.append(link);
}
