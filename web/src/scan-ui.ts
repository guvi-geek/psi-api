/**
 * Daily scan helpers for the UI, with no React, so tests import them (#20).
 */

/** Every scanned page is on this site, so a path alone is enough to add one. */
export const SITE = 'https://www.guvi.in';

/** Endings that make "name.ending" a file on the site, not a website. */
const FILE = /\.(html?|php|aspx?|jsp|xml|json|txt|pdf|js|css|png|jpe?g|gif|svg|webp|ico)$/i;

/**
 * Whether the start of a scheme-less address is a website: one with a port, "www.", "localhost",
 * an IP address, or a dotted name ending in letters ("example.co.uk"). A dotted name ending in a
 * file extension ("courses.html") or in digits ("v2.0") is a path on the site.
 */
export function isHost(first: string): boolean {
  if (/:\d+$/.test(first) || /^www\./i.test(first) || /^localhost$/i.test(first)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(first)) return true;
  return /\.[a-z]{2,24}$/i.test(first) && !FILE.test(first);
}

/**
 * What the address box holds, as the full page address. A path ("/mlp/x", "mlp/x",
 * "courses.html", "v2.0/landing") is on {@link SITE}; a host without its scheme
 * ("www.guvi.in/x", "staging.example.com/") gets https. Null when it is not an http(s) address.
 */
export function pageAddress(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  // The host ends at the first /, ? or #: "guvi.in?utm=1" is the host guvi.in.
  const first = text.split(/[/?#]/)[0]!;
  const isPath = text.startsWith('/') || (!hasScheme && !isHost(first));
  const full = isPath ? `${SITE}/${text.replace(/^\/+/, '')}` : hasScheme ? text : `https://${text}`;
  try {
    const parsed = new URL(full);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}
