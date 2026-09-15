/**
 * The one and only place untrusted text is allowed to become part of the
 * dashboard's initial HTML document (phase 6, plan revision 2 §6): journal
 * text, approval reasons, agent names read off disk -- none of it is
 * trustworthy, so nothing reaches the served HTML without going through
 * this function first. Every other piece of dynamic data on the page is
 * fetched as JSON by client-side JS and rendered through `textContent` /
 * `createElement`, never `innerHTML`.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
