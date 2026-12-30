// Lightweight part simulation role lookup (used by Check stage without pulling in the compilers).
import { boardOf } from '../third_party/perfwright/core/boards.mjs';
import type { PwCatalog } from '../third_party/perfwright/core/doc.mjs';
import { isSimulated } from '../third_party/perfwright/core/sim.mjs';
import { matchPerfwrightPart, useSimTest } from './doc.ts';
import type { SimPartRole } from './engine.ts';

useSimTest(isSimulated);

export const DISPLAY_ID_RE = /^(ssd1306|sh1106|lcd-|st77|ili9|max7219|tm1637|ca56|cc56|sa56|sc56|sevenseg)/;
export const LIGHT_ID_RE = /^(led-|rgb-led|ky-009|ky-016|ws2812)/;
export const PRESS_ID_RE = /^(tact-|slide-spdt|toggle-spdt|ss-12d00|dipsw-|keypad-)/;

export function classifyPartRole(matchedId: string | null, status: 'simulated' | 'passive' | 'unknown', cat: PwCatalog): SimPartRole {
  if (status === 'unknown' || !matchedId) return 'not simulated';
  if (boardOf(matchedId)) return 'runs code';
  const def = cat.get(matchedId);
  if (DISPLAY_ID_RE.test(matchedId) || def?.cat === 'display') return 'shows a picture';
  if (LIGHT_ID_RE.test(matchedId) || def?.cat === 'led') return 'lights up';
  if (PRESS_ID_RE.test(matchedId) || def?.cat === 'switch') return 'you press it';
  return 'works';
}

/** The role Try it's part list gives one part; Check asks it whether Try has something to show. */
export function partSimRole(part: { label: string; source?: string; pins: string[]; kind?: string }, cat: PwCatalog): SimPartRole {
  const { matchedId, status } = matchPerfwrightPart(part, cat);
  return classifyPartRole(matchedId, status, cat);
}
