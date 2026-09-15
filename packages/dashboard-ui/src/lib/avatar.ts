/**
 * A stable colour per agent name.
 *
 * PORTED FROM `packages/web/src/page.ts` (`AVATAR_PALETTE`, `hashStr`,
 * `avatarColor`), so an agent keeps the exact same colour it had on the
 * legacy dashboard — in the kanban avatars, the cost chart and its legend.
 *
 * The palette is fixed hex rather than a theme token on purpose: these
 * colours must stay DISTINGUISHABLE from one another (they identify agents),
 * not blend into the surface, and they are legible on both the light and the
 * dark background.
 */
const AVATAR_PALETTE = [
  '#7c6cf6',
  '#22d3ee',
  '#34d399',
  '#f59e0b',
  '#f472b6',
  '#60a5fa',
  '#fb7185',
  '#a3e635',
] as const;

/** Deterministic 32-bit string hash — the same one the legacy page used. */
function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

export function avatarColor(name: string): string {
  return AVATAR_PALETTE[hashString(name) % AVATAR_PALETTE.length] as string;
}

/** The single uppercase letter shown inside a small avatar disc. */
export function avatarInitial(name: string): string {
  return name.length > 0 ? name.charAt(0).toUpperCase() : '?';
}
