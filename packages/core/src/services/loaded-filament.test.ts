// @contract core/loaded-filament
import { describe, expect, it } from 'vitest'
import {
  closestFilaments,
  colourWord,
  isLooseWish,
  matchingFilaments,
  perceptualDistance,
  pickNotes,
} from './filament-match'
import { colourDistance, loadedFilament, materialFamily } from './loaded-filament'
import type { FilamentSlot } from './printer-status'

const slot = (index: number, extra: Partial<FilamentSlot> = {}): FilamentSlot => ({
  index,
  loaded: true,
  active: false,
  ...extra,
})

const ace = [
  {
    printerName: 'Kobra X',
    slots: [
      slot(0, { material: 'PLA', colorHex: '#ffffff', spoolmanSpoolId: 12 }),
      slot(1, { material: 'PLA MATTE', colorHex: '#17223b', spoolmanSpoolId: 17 }),
      slot(2, { loaded: false }),
      slot(3, { material: 'PETG', colorHex: '#101010', spoolmanSpoolId: 21 }),
    ],
  },
]

describe('is the filament loaded', () => {
  it('finds a Spoolman spool by id', () => {
    expect(
      loadedFilament({ spoolmanSpoolId: 17, material: 'PLA', colorHex: '#17223b' }, ace),
    ).toMatchObject({ loaded: true, printerName: 'Kobra X', slot: { index: 1 } })
  })

  it('says a spool is not loaded when the printer tracks spools and that one is absent', () => {
    // Even though a black-ish PETG is loaded, the spool asked for is not.
    const verdict = loadedFilament(
      { spoolmanSpoolId: 99, material: 'PETG', colorHex: '#000000' },
      ace,
    )
    expect(verdict).toMatchObject({ loaded: false })
    expect(verdict?.loaded === false && verdict.instead.map((s) => s.index)).toEqual([0, 1, 3])
  })

  it('does not trust a spool binding the slot contradicts', () => {
    // The bridge still says spool 12 is in slot 0, but slot 0 reports white
    // and spool 12 is yellow: the yellow spool was swapped out.
    const verdict = loadedFilament(
      { spoolmanSpoolId: 12, material: 'PLA', colorHex: '#f5e400' },
      ace,
    )
    expect(verdict).toMatchObject({ loaded: false })
  })

  it('trusts a spool binding when the printer only rounded its colour', () => {
    // Elegoo Matte Teal Green #74cdc7, reported by the Kobra X as #23a3c7.
    const printers = [
      {
        printerName: 'Kobra X',
        slots: [slot(2, { material: 'PLA Matte', colorHex: '#23a3c7', spoolmanSpoolId: 87 })],
      },
    ]
    expect(
      loadedFilament({ spoolmanSpoolId: 87, material: 'PLA', colorHex: '#74cdc7' }, printers),
    ).toMatchObject({ loaded: true, slot: { index: 2 } })
  })

  it('matches material family and a close colour without a spool', () => {
    expect(
      loadedFilament({ spoolmanSpoolId: null, material: 'PETG', colorHex: '#000000' }, ace),
    ).toMatchObject({ loaded: true, slot: { index: 3 } })
    expect(
      loadedFilament({ spoolmanSpoolId: null, material: 'PLA', colorHex: '#1a2540' }, ace),
    ).toMatchObject({ loaded: true, slot: { index: 1 } })
  })

  it('does not call a different colour the same', () => {
    expect(
      loadedFilament({ spoolmanSpoolId: null, material: 'PLA', colorHex: '#ff0000' }, ace),
    ).toMatchObject({ loaded: false })
  })

  it('does not call a different material the same', () => {
    expect(
      loadedFilament({ spoolmanSpoolId: null, material: 'ABS', colorHex: '#ffffff' }, ace),
    ).toMatchObject({ loaded: false })
  })

  it('has no opinion without slots or without a wish', () => {
    expect(loadedFilament({ spoolmanSpoolId: 17, material: null, colorHex: null }, [])).toBeNull()
    expect(
      loadedFilament({ spoolmanSpoolId: null, material: null, colorHex: null }, ace),
    ).toBeNull()
  })

  it('needs every filament of a multi-colour print on one printer', () => {
    const red = { spoolmanSpoolId: null, material: 'PLA', colorHex: '#ff0000' }
    const white = { spoolmanSpoolId: null, material: 'PLA', colorHex: '#ffffff' }
    const navy = { spoolmanSpoolId: null, material: 'PLA', colorHex: '#17223b' }
    expect(loadedFilament([white, navy], ace)).toMatchObject({
      loaded: true,
      matches: [{ slot: { index: 0 } }, { slot: { index: 1 } }],
    })
    // White and red: one colour is loaded, the other is not, so the print is not ready.
    expect(loadedFilament([white, red], ace)).toMatchObject({ loaded: false, missing: [red] })
  })

  it('does not count both colours as loaded when each is on a different printer', () => {
    const printers = [
      { printerName: 'A', slots: [slot(0, { material: 'PLA', colorHex: '#ff0000' })] },
      { printerName: 'B', slots: [slot(0, { material: 'PLA', colorHex: '#0000ff' })] },
    ]
    const verdict = loadedFilament(
      [
        { spoolmanSpoolId: null, material: 'PLA', colorHex: '#ff0000' },
        { spoolmanSpoolId: null, material: 'PLA', colorHex: '#0000ff' },
      ],
      printers,
    )
    expect(verdict).toMatchObject({ loaded: false })
    expect(verdict?.loaded === false && verdict.missing).toHaveLength(1)
  })

  it('ignores filament rows that ask for nothing', () => {
    expect(
      loadedFilament(
        [
          { spoolmanSpoolId: null, material: null, colorHex: null },
          { spoolmanSpoolId: 17, material: null, colorHex: null },
        ],
        ace,
      ),
    ).toMatchObject({ loaded: true, matches: [{ slot: { index: 1 } }] })
  })

  it('groups material variants into families', () => {
    expect(materialFamily('PLA Matte')).toBe('PLA')
    expect(materialFamily('PLA+')).toBe('PLA')
    expect(materialFamily('petg-cf')).toBe('PETG')
    expect(colourDistance('#000000', '#ffffff')).toBeCloseTo(441.67, 1)
  })
})

describe('which spools a loose wish matches', () => {
  const spools = [
    { id: 'navy-petg', material: 'PETG', colorHex: '#1a2440' },
    { id: 'white', material: 'PLA', colorHex: '#ffffff' },
    { id: 'navy-matte', material: 'PLA Matte', colorHex: '#17223b' },
    { id: 'blue', material: 'PLA', colorHex: '#1e2a55' },
    { id: 'uncoloured', material: 'PLA', colorHex: null },
  ]
  const ids = (wish: { material?: string; colorHex?: string }) =>
    matchingFilaments(wish, spools).map((match) => match.candidate.id)

  it.each([
    // Colour alone crosses materials, nearest first.
    [{ colorHex: '#17223b' }, ['navy-matte', 'navy-petg', 'blue']],
    // Material and colour: the family must agree too. A spool with no colour
    // recorded can only be judged on material, so it comes last, not never.
    [{ material: 'PLA', colorHex: '#17223b' }, ['navy-matte', 'blue', 'uncoloured']],
    // Material alone: every one of that family, in the given order.
    [{ material: 'pla+' }, ['white', 'navy-matte', 'blue', 'uncoloured']],
    // Nothing asked: nothing to match, rather than everything.
    [{}, []],
  ])('%o matches %o', (wish, expected) => {
    expect(ids(wish)).toEqual(expected)
  })

  it.each([
    [{ colorHex: '#ff0000' }, true],
    [{ material: 'PLA' }, true],
    [{ material: 'PLA', spoolmanSpoolId: 4 }, false],
    [{ colorHex: '#ff0000', spoolId: 'abc' }, false],
    [{}, false],
  ])('%o is a loose wish: %s', (wish, expected) => {
    expect(isLooseWish(wish)).toBe(expected)
  })
})

describe('whether a pick makes sense', () => {
  it('warns when the file was sliced for another material family', () => {
    expect(
      pickNotes({ material: 'PLA Silk' }, { sliced: { material: 'PETG' } }).map((n) => n.kind),
    ).toEqual(['material'])
    expect(pickNotes({ material: 'PLA Silk' }, { sliced: { material: 'PLA' } })).toEqual([])
  })

  it('warns when the spool has less left than the remaining prints need', () => {
    expect(pickNotes({ remainingG: 80 }, { needG: 120.4 })).toEqual([
      { kind: 'short', needG: 120, haveG: 80 },
    ])
    expect(pickNotes({ remainingG: 200 }, { needG: 120 })).toEqual([])
    // A filament type has no remaining weight to judge.
    expect(pickNotes({}, { needG: 120 })).toEqual([])
  })

  it('puts problems before the note that it is loaded', () => {
    expect(
      pickNotes(
        { material: 'PLA', remainingG: 10, loadedOn: 'Kobra X slot 1' },
        { sliced: { material: 'ABS' }, needG: 50 },
      ).map((n) => n.kind),
    ).toEqual(['material', 'short', 'loaded'])
  })
})

describe('the everyday word for a filament colour', () => {
  it.each([
    ['#17223b', 'blue'], // navy
    ['#1e88e5', 'blue'],
    ['#101010', 'black'],
    ['#2b2b2b', 'black'], // "charcoal" reads as black on a spool
    ['#808080', 'grey'],
    ['#c0c0c0', 'grey'],
    ['#ffffff', 'white'],
    ['#f5f0e6', 'white'], // ivory
    ['#d32f2f', 'red'],
    ['#ff9800', 'orange'],
    ['#6d4c2f', 'brown'],
    ['#fdd835', 'yellow'],
    ['#43a047', 'green'],
    ['#74cdc7', 'teal'],
    ['#8e24aa', 'purple'],
    ['#f48fb1', 'pink'],
    [null, null],
    ['not a colour', null],
  ])('%s is %s', (hex, word) => {
    expect(colourWord(hex)).toBe(word)
  })
})

describe('how close two colours look', () => {
  it.each([
    ['#000000', '#ffffff', 100],
    ['#17223b', '#17223b', 0],
    ['#ff0000', '#00ff00', 86.6],
  ])('%s to %s is about %d', (a, b, expected) => {
    expect(perceptualDistance(a, b)).toBeCloseTo(expected, 0)
    expect(perceptualDistance(b, a)).toBeCloseTo(expected, 0)
  })

  it('ranks another navy nearer navy than charcoal is, which RGB distance does not', () => {
    const navy = '#17223b'
    expect(perceptualDistance(navy, '#1e2a55')).toBeLessThan(perceptualDistance(navy, '#2b2b2b'))
    expect(colourDistance(navy, '#1e2a55')).toBeGreaterThan(colourDistance(navy, '#2b2b2b'))
  })
})

describe('the spools nearest a requested colour', () => {
  const spools = [
    { id: 'fire-red', material: 'PLA', colorHex: '#d32f2f' },
    { id: 'gold', material: 'PLA Silk', colorHex: '#d4af37' },
    { id: 'orange-petg', material: 'PETG', colorHex: '#ff6f00' },
    { id: 'green', material: 'PLA', colorHex: '#43a047' },
    { id: 'no-colour', material: 'PLA', colorHex: null },
  ]

  it('suggests the nearest in the asked-for material even when nothing is close enough to match', () => {
    const orange = { material: 'PLA', colorHex: '#ff7a00' }
    // Nothing coloured is close enough for the match rule…
    expect(
      matchingFilaments(
        orange,
        spools.filter((s) => s.colorHex),
      ),
    ).toEqual([])
    // …yet the nearest are still offered, without the spool that has no colour to rank.
    const near = closestFilaments(orange, spools, 2)
    expect(near.map((n) => n.candidate.id)).toEqual(['gold', 'fire-red'])
    expect(near[0]!.closeness).toBe('noticeably different')
  })

  it('calls a near-identical colour very close, and needs a colour to rank by', () => {
    expect(closestFilaments({ colorHex: '#d22e2e' }, spools, 1)[0]).toMatchObject({
      candidate: { id: 'fire-red' },
      closeness: 'very close',
    })
    expect(closestFilaments({ material: 'PLA' }, spools)).toEqual([])
  })
})
