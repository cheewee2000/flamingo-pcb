/**
 * Which parts JLCPCB assembles.
 */

import type { DrcViolation } from './drc/types.js';
import type { Board, ComponentInst } from './types.js';

const LCSC_ID = /^C\d+$/i;

/**
 * Whether JLCPCB assembles this part: it has an LCSC number and is not
 * marked do-not-place. Everything else stays out of the BOM, CPL and stock check.
 */
export function isAssembled(c: ComponentInst): boolean {
  return LCSC_ID.test(c.lcsc) && c.fields.dnp !== true;
}

/** Rule name of the advisory {@link missingLcscAdvisory} returns. */
export const NO_LCSC_RULE = 'bom-no-lcsc';

/**
 * The parts {@link isAssembled} leaves out, split by why: no LCSC number
 * (possibly a real part still waiting for one), or marked do-not-place.
 */
export function unassembledParts(board: Board): { noLcsc: ComponentInst[]; dnp: ComponentInst[] } {
  const noLcsc: ComponentInst[] = [];
  const dnp: ComponentInst[] = [];
  for (const c of board.components) {
    if (isAssembled(c)) continue;
    (c.fields.dnp === true ? dnp : noLcsc).push(c);
  }
  return { noLcsc, dnp };
}

/**
 * A non-gating advisory naming every part that stays out of the BOM and CPL
 * only because it has no LCSC number. Test points and hand-soldered headers
 * belong here, but so does a real part whose number was never filled in, and
 * that one would come back as an empty footprint. Parts marked do-not-place
 * were left out on purpose and are not listed. Null when there is none.
 */
export function missingLcscAdvisory(board: Board): DrcViolation | null {
  const { noLcsc } = unassembledParts(board);
  if (noLcsc.length === 0) return null;
  const refs = noLcsc.map((c) => c.refdes);
  return {
    rule: NO_LCSC_RULE,
    message: `${refs.length} part(s) have no LCSC number and are left out of the BOM and CPL, so JLCPCB will not place them: ${refs.join(', ')}. Give a part its LCSC number to have it assembled.`,
    at: { x: noLcsc[0]!.at.x, y: noLcsc[0]!.at.y },
    items: refs,
  };
}
