import { materialFamily, sameFilament } from './loaded-filament'

/**
 * Which filaments on hand a loose request ("something navy", "any PETG")
 * would be printed in, and whether a particular pick makes sense.
 *
 * Pure and free of any database import: the queue page lists a row's matches
 * on the server, and the request form shows the same matches live while the
 * wish is typed. Both go through `sameFilament`, the rule the planner uses on
 * printer slots, so what the page says matches is what will be accepted.
 */

/** Anything with a material and a colour: a spool, a filament type, a slot. */
export interface MatchableFilament {
  material?: string | null
  colorHex?: string | null
}

/**
 * Whether two materials print alike: "PLA Matte" and "PLA+" are both PLA.
 * Unknown on either side is not a mismatch; there is nothing to go on.
 */
export function sameMaterialFamily(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return !a || !b || materialFamily(a) === materialFamily(b)
}

/** What a request row asks for, as far as matching goes. */
export interface FilamentWish extends MatchableFilament {
  spoolmanSpoolId?: number | null
  spoolId?: string | null
}

export interface FilamentMatch<T> {
  candidate: T
  /** CIEDE2000 from the wished colour; null when either side has none. */
  distance: number | null
}

/**
 * A wish rather than a pick: it says something about the filament but names
 * no spool, so which spool it ends up on is the matcher's call. A colour name
 * alone does not count; the matcher cannot compare names, and neither does
 * the planner.
 */
export function isLooseWish(wish: FilamentWish): boolean {
  if (wish.spoolmanSpoolId != null || wish.spoolId != null) return false
  return Boolean(wish.material) || Boolean(wish.colorHex)
}

/**
 * The candidates a wish matches, the closest colour first. Ties keep the
 * candidates' own order, so the caller's sorting (by location, by name) holds
 * among equals.
 */
export function matchingFilaments<T extends MatchableFilament>(
  wish: MatchableFilament,
  candidates: readonly T[],
): FilamentMatch<T>[] {
  if (!wish.material && !wish.colorHex) return []
  return (
    candidates
      .map((candidate, order) => ({
        candidate,
        order,
        distance:
          wish.colorHex && candidate.colorHex
            ? perceptualDistance(wish.colorHex, candidate.colorHex)
            : null,
      }))
      .filter(({ candidate }) => sameFilament(wish, candidate))
      // Measured distances first, nearest first; then the rest in their own order.
      .sort(
        (a, b) =>
          Number(a.distance == null) - Number(b.distance == null) ||
          (a.distance ?? 0) - (b.distance ?? 0) ||
          a.order - b.order,
      )
      .map(({ candidate, distance }) => ({ candidate, distance }))
  )
}

/**
 * Something worth saying about a pick, beside it in the picker and under it
 * once chosen.
 *
 * - `material`: the file was sliced for another material family. Temperatures
 *   and cooling come from the slice, so PLA in a PETG slice is a failed print,
 *   not a colour choice.
 * - `short`: the spool has less left than the prints still to do need.
 * - `loaded`: it is in a printer already, so it can start without a swap.
 */
export type PickNote =
  | { kind: 'material'; sliced: string; picked: string }
  | { kind: 'short'; needG: number; haveG: number }
  | { kind: 'loaded'; where: string }

export interface PickCandidate extends MatchableFilament {
  /** Grams left on the spool; absent for a filament type rather than a spool. */
  remainingG?: number | null
  /** "in Kobra X slot 2", or "like …" when only its look matches the slot. */
  loadedOn?: string | null
}

/**
 * What to say about picking `candidate` for a row whose file was sliced in
 * `sliced` and needs `needG` grams for every print still to do. Problems come
 * first, so a list that shows only the first note shows the one that matters.
 */
export function pickNotes(
  candidate: PickCandidate,
  context: { sliced?: MatchableFilament | null; needG?: number | null },
): PickNote[] {
  const notes: PickNote[] = []
  const sliced = context.sliced?.material
  if (sliced && candidate.material && !sameMaterialFamily(sliced, candidate.material)) {
    notes.push({ kind: 'material', sliced, picked: candidate.material })
  }
  if (
    context.needG != null &&
    context.needG > 0 &&
    candidate.remainingG != null &&
    candidate.remainingG < context.needG
  ) {
    notes.push({
      kind: 'short',
      needG: Math.round(context.needG),
      haveG: Math.round(candidate.remainingG),
    })
  }
  if (candidate.loadedOn) notes.push({ kind: 'loaded', where: candidate.loadedOn })
  return notes
}

/**
 * The everyday word for a colour — "blue" for navy #17223b — so a search for
 * "blue" finds spools whose names never say it. Coarse on purpose: these are
 * the words people type, not a colour model.
 */
export function colourWord(hex: string | null | undefined): string | null {
  if (!hex || !/^#?[0-9a-f]{6}$/i.test(hex)) return null
  const clean = hex.replace(/^#/, '')
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(clean.slice(at, at + 2), 16) / 255) as [
    number,
    number,
    number,
  ]
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const light = (max + min) / 2
  const chroma = max - min
  const saturation = chroma === 0 ? 0 : chroma / (1 - Math.abs(2 * light - 1))
  if (light < 0.12) return 'black'
  if (saturation < 0.18 || chroma < 0.08) {
    return light > 0.85 ? 'white' : light < 0.2 ? 'black' : 'grey'
  }
  if (light > 0.94) return 'white'
  let hue =
    max === r ? ((g - b) / chroma) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4
  hue = (hue * 60 + 360) % 360
  if (hue < 15 || hue >= 345) return light > 0.7 ? 'pink' : 'red'
  if (hue < 40) return light < 0.35 ? 'brown' : 'orange'
  if (hue < 65) return light < 0.3 ? 'brown' : 'yellow'
  if (hue < 165) return 'green'
  if (hue < 195) return 'teal'
  if (hue < 255) return 'blue'
  if (hue < 290) return 'purple'
  return 'pink'
}

/** Words people type for the same colour, folded onto `colourWord`'s. */
export const COLOUR_SYNONYMS: Readonly<Record<string, string>> = {
  gray: 'grey',
  silver: 'grey',
  violet: 'purple',
  magenta: 'pink',
  cyan: 'teal',
  turquoise: 'teal',
  navy: 'blue',
  gold: 'yellow',
}

/* ------------------------------------------------------------------ *
 * How close two colours look
 * ------------------------------------------------------------------ */

type Lab = [number, number, number]

/** sRGB hex to CIELAB under D65, the space colour difference is defined in. */
function lab(hex: string): Lab {
  const clean = hex.replace(/^#/, '').padEnd(6, '0')
  const [r, g, b] = [0, 2, 4].map((at) => {
    const c = (parseInt(clean.slice(at, at + 2), 16) || 0) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047
  const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175
  const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t) / 116 + 16 / 116)
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}

/**
 * CIEDE2000 colour difference: about 1 is the smallest a person notices, and
 * under ~5 two filaments read as the same colour on a shelf.
 *
 * For ranking which spool is closest to a requested colour. Plain RGB
 * distance ranks dark colours badly — it puts charcoal about as near navy as
 * another navy — because equal steps in RGB are not equal steps to the eye.
 * The yes/no "is this the same filament" rule stays on RGB (`sameFilament`),
 * since its threshold was tuned against what printers report.
 */
export function perceptualDistance(a: string, b: string): number {
  const [l1, a1, b1] = lab(a)
  const [l2, a2, b2] = lab(b)
  const rad = Math.PI / 180
  const c1 = Math.hypot(a1, b1)
  const c2 = Math.hypot(a2, b2)
  const cBar7 = ((c1 + c2) / 2) ** 7
  const g = 0.5 * (1 - Math.sqrt(cBar7 / (cBar7 + 25 ** 7)))
  const ap1 = a1 * (1 + g)
  const ap2 = a2 * (1 + g)
  const cp1 = Math.hypot(ap1, b1)
  const cp2 = Math.hypot(ap2, b2)
  const hue = (bb: number, ap: number) => {
    if (bb === 0 && ap === 0) return 0
    const h = Math.atan2(bb, ap) / rad
    return h >= 0 ? h : h + 360
  }
  const hp1 = hue(b1, ap1)
  const hp2 = hue(b2, ap2)

  const dL = l2 - l1
  const dC = cp2 - cp1
  let dh = 0
  if (cp1 * cp2 !== 0) {
    dh = hp2 - hp1
    if (dh > 180) dh -= 360
    else if (dh < -180) dh += 360
  }
  const dH = 2 * Math.sqrt(cp1 * cp2) * Math.sin((dh / 2) * rad)

  const lBar = (l1 + l2) / 2
  const cBar = (cp1 + cp2) / 2
  let hBar = hp1 + hp2
  if (cp1 * cp2 !== 0) {
    hBar = Math.abs(hp1 - hp2) <= 180 ? hBar / 2 : hBar < 360 ? (hBar + 360) / 2 : (hBar - 360) / 2
  }
  const t =
    1 -
    0.17 * Math.cos((hBar - 30) * rad) +
    0.24 * Math.cos(2 * hBar * rad) +
    0.32 * Math.cos((3 * hBar + 6) * rad) -
    0.2 * Math.cos((4 * hBar - 63) * rad)
  const sl = 1 + (0.015 * (lBar - 50) ** 2) / Math.sqrt(20 + (lBar - 50) ** 2)
  const sc = 1 + 0.045 * cBar
  const sh = 1 + 0.015 * cBar * t
  const cBar7p = cBar ** 7
  const rt =
    -2 *
    Math.sqrt(cBar7p / (cBar7p + 25 ** 7)) *
    Math.sin(60 * Math.exp(-(((hBar - 275) / 25) ** 2)) * rad)
  return Math.sqrt((dL / sl) ** 2 + (dC / sc) ** 2 + (dH / sh) ** 2 + rt * (dC / sc) * (dH / sh))
}

export type Closeness = 'very close' | 'close' | 'noticeably different'

/** In words, for beside a swatch. */
export function closeness(distance: number): Closeness {
  return distance <= 5 ? 'very close' : distance <= 12 ? 'close' : 'noticeably different'
}

export interface NearFilament<T> {
  candidate: T
  /** CIEDE2000 from the requested colour. */
  distance: number
  closeness: Closeness
}

/**
 * The spools nearest a requested colour, nearest first, however far: for
 * picking one when nothing is close enough to match on its own. Only the
 * requested material family, when one was named; candidates without a
 * colour cannot be ranked and are left out.
 */
export function closestFilaments<T extends MatchableFilament>(
  wish: MatchableFilament,
  candidates: readonly T[],
  limit = 5,
): NearFilament<T>[] {
  if (!wish.colorHex) return []
  return candidates
    .filter(
      (candidate) => candidate.colorHex && sameMaterialFamily(wish.material, candidate.material),
    )
    .map((candidate) => {
      const distance = perceptualDistance(wish.colorHex!, candidate.colorHex!)
      return { candidate, distance, closeness: closeness(distance) }
    })
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit)
}
