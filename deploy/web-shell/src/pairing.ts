import { isIP } from "node:net";
import type { HeadscaleNode } from "./types.js";

/** Accepts an overlay IP or tailnet DNS origin on port 443, never a browser-selected public host. */
export function isOverlayOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || (url.protocol === "http:" && url.port !== "443") || url.username || url.password || url.port && url.port !== "443" || url.pathname !== "/" || url.search || url.hash) return false;
    const host = url.hostname.toLowerCase();
    if (host.endsWith(".ts.net")) return true;
    const unwrapped = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    if (isIP(unwrapped) === 6) {
      const [left, right = ""] = unwrapped.split("::");
      const leftParts = left ? left.split(":") : [];
      const rightParts = right ? right.split(":") : [];
      const groups = [...leftParts, ...Array(Math.max(0, 8 - leftParts.length - rightParts.length)).fill("0"), ...rightParts].map((part) => part.padStart(4, "0").toLowerCase());
      return groups.slice(0, 3).join(":") === "fd7a:115c:a1e0";
    }
    const parts = unwrapped.split(".").map(Number);
    return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
  } catch { return false; }
}

/** Selects an overlay address from Headscale's node record, never from browser input. */
export function overlayOriginForNode(node: HeadscaleNode): string | null {
  for (const address of node.ipAddresses) {
    const host = address.includes(":") ? `[${address}]` : address;
    const origin = `http://${host}:443`;
    if (isOverlayOrigin(origin)) return origin;
  }
  return null;
}
