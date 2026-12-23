/**
 * Flamingo Engine - item ids
 *
 * Ids of board items (tracks, vias, zones, holes, keepouts, silk...) are
 * derived from the item's own content, not drawn at random: replaying the
 * same ops on the same board gives the same ids, so a generator-built board
 * saves byte-identical from one build to the next. An id only has to be
 * unique within its board; a second identical item gets a "-2" suffix.
 */

import type { Board } from './types.js';

/** 64 bits of FNV-1a-style hash over the string, as 16 hex digits. */
function hash16(s: string): string {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9747b28c | 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
    h2 ^= h2 >>> 15;
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b) ^ Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 0x85ebca6b) ^ Math.imul(h1 ^ (h1 >>> 13), 0xc2b2ae35);
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  return hex(h1) + hex(h2);
}

function boardIds(b: Board): Set<string> {
  const ids = new Set<string>();
  const lists: unknown[] = [b.tracks, b.vias, b.zones, b.holes, b.keepouts, b.silk, b.silkLines, b.dimensions];
  for (const key of Object.keys(b) as (keyof Board)[]) {
    const v = b[key];
    if (Array.isArray(v) && !lists.includes(v)) lists.push(v);
  }
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const it of list) {
      const id = (it as { id?: unknown } | null)?.id;
      if (typeof id === 'string') ids.add(id);
    }
  }
  return ids;
}

/**
 * An id source for items about to be added to `b`: `next(kind, content)`
 * returns an id not used on the board (nor handed out by this source before).
 */
export function idSource(b: Board): (kind: string, content: unknown) => string {
  let used: Set<string> | null = null;
  return (kind, content) => {
    used ??= boardIds(b);
    const base = hash16(kind + JSON.stringify(content));
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  };
}
