import { describe, expect, it } from 'vitest'
import {
  availableWindows,
  nextAvailable,
  validateAvailability,
  type Availability,
} from './availability'
import { planQueue, type PlanPrinter, type PlanRequest } from './queue-plan'

const H = 60 * 60_000
// Monday 2026-11-30, 00:00 UTC.
const MONDAY = Date.parse('2026-11-30T00:00:00Z')

const evenings: Availability = {
  timeZone: 'UTC',
  // Every day 08:00–09:00 and 18:00–23:00.
  weekly: [0, 1, 2, 3, 4, 5, 6].flatMap((day) => [
    { day, from: 8 * 60, to: 9 * 60 },
    { day, from: 18 * 60, to: 23 * 60 },
  ]),
  exceptions: [],
}

describe('availability', () => {
  it('turns the week into windows in its zone', () => {
    const windows = availableWindows(evenings, MONDAY, MONDAY + 24 * H)
    expect(windows).toEqual([
      { start: MONDAY + 8 * H, end: MONDAY + 9 * H },
      { start: MONDAY + 18 * H, end: MONDAY + 23 * H },
    ])
  })

  it('follows the zone, daylight saving included', () => {
    const berlin = { ...evenings, timeZone: 'Europe/Berlin' }
    // Berlin is UTC+1 in winter: 08:00 there is 07:00 UTC.
    expect(availableWindows(berlin, MONDAY, MONDAY + 12 * H)[0]!.start).toBe(MONDAY + 7 * H)
  })

  it('runs an overnight window into the next morning', () => {
    const night = validateAvailability({
      timeZone: 'UTC',
      weekly: [{ day: 0, from: 22 * 60, to: 2 * 60 }],
    })
    expect(availableWindows(night, MONDAY, MONDAY + 48 * H)).toEqual([
      { start: MONDAY + 22 * H, end: MONDAY + 26 * H },
    ])
  })

  it('lets exceptions take time away and add it', () => {
    const away = {
      ...evenings,
      exceptions: [
        {
          from: new Date(MONDAY).toISOString(),
          to: new Date(MONDAY + 20 * H).toISOString(),
          available: false,
        },
        {
          from: new Date(MONDAY + 12 * H).toISOString(),
          to: new Date(MONDAY + 13 * H).toISOString(),
          available: true,
        },
      ],
    }
    expect(availableWindows(away, MONDAY, MONDAY + 24 * H)).toEqual([
      { start: MONDAY + 12 * H, end: MONDAY + 13 * H },
      { start: MONDAY + 20 * H, end: MONDAY + 23 * H },
    ])
  })

  it('is always around without a weekly schedule', () => {
    const always = validateAvailability({ timeZone: 'UTC' })
    expect(availableWindows(always, MONDAY, MONDAY + 2 * H)).toEqual([
      { start: MONDAY, end: MONDAY + 2 * H },
    ])
  })

  it('finds the next time someone is around', () => {
    const windows = availableWindows(evenings, MONDAY, MONDAY + 24 * H)
    expect(nextAvailable(windows, MONDAY + 8.5 * H)).toBe(MONDAY + 8.5 * H)
    expect(nextAvailable(windows, MONDAY + 10 * H)).toBe(MONDAY + 18 * H)
    expect(nextAvailable(null, MONDAY + 10 * H)).toBe(MONDAY + 10 * H)
  })

  it('refuses nonsense', () => {
    expect(() => validateAvailability({ timeZone: 'Mars/Olympus' })).toThrow(/time zone/)
    expect(() =>
      validateAvailability({ timeZone: 'UTC', weekly: [{ day: 7, from: 0, to: 60 }] }),
    ).toThrow(/day/)
    expect(() =>
      validateAvailability({
        timeZone: 'UTC',
        exceptions: [{ from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }],
      }),
    ).toThrow(/end after/)
  })
})

const request = (id: string, extra: Partial<PlanRequest> = {}): PlanRequest => ({
  id,
  title: id,
  status: 'requested',
  filaments: [],
  minutesEach: 60,
  left: 1,
  priority: 'normal',
  dueAt: null,
  createdAt: MONDAY,
  held: false,
  ...extra,
})

const printer = (extra: Partial<PlanPrinter> = {}): PlanPrinter => ({
  id: 'p',
  name: 'Kobra',
  slots: [],
  freeAt: MONDAY,
  ...extra,
})

const slot = (index: number, spoolmanSpoolId: number) => ({
  index,
  loaded: true,
  active: false,
  material: 'PLA',
  spoolmanSpoolId,
})

describe('queue plan', () => {
  it('runs the long print through the night instead of leaving a short one on the bed', () => {
    // 22:30, half an hour before bed: the short one would sit done until 08:00.
    const now = MONDAY + 22.5 * H
    const windows = availableWindows(evenings, now, now + 7 * 24 * H)
    const queue = [request('short', { minutesEach: 60 }), request('long', { minutesEach: 570 })]
    const plan = planQueue(queue, [printer({ freeAt: now })], { now, windows })
    expect(plan.order).toEqual(['long', 'short'])

    const asIs = planQueue(queue, [printer({ freeAt: now })], { now, windows }, 'as-is')
    expect(asIs.order).toEqual(['short', 'long'])
    expect(plan.summary.finishAt).toBe(MONDAY + 33 * H)
    expect(asIs.summary.finishAt).toBe(MONDAY + 41.5 * H)
  })

  it('prints what is loaded before what needs a swap', () => {
    const plan = planQueue(
      [
        request('needs-red', {
          filaments: [{ material: 'PLA', colorHex: null, spoolmanSpoolId: 5 }],
        }),
        request('loaded', { filaments: [{ material: 'PLA', colorHex: null, spoolmanSpoolId: 9 }] }),
      ],
      [printer({ slots: [slot(0, 9)] })],
      { now: MONDAY, windows: null },
    )
    expect(plan.order).toEqual(['loaded', 'needs-red'])
    expect(plan.summary.swaps).toBe(1)
  })

  it('puts a request due soon first, and says when one will be late', () => {
    const plan = planQueue(
      [request('whenever'), request('due', { dueAt: MONDAY + 90 * 60_000 })],
      [printer()],
      { now: MONDAY, windows: null },
    )
    expect(plan.order).toEqual(['due', 'whenever'])
    expect(plan.summary.late).toBe(0)

    const tooLate = planQueue([request('due', { dueAt: MONDAY + 30 * 60_000 })], [printer()], {
      now: MONDAY,
      windows: null,
    })
    expect(tooLate.summary.late).toBe(1)
  })

  it('keeps what is printing first and held requests last', () => {
    const plan = planQueue(
      [
        request('held', { held: true, priority: 'high' }),
        request('next'),
        request('running', { status: 'printing', printerName: 'Kobra', runningMin: 20 }),
      ],
      [printer({ freeAt: MONDAY + 20 * 60_000 })],
      { now: MONDAY, windows: null },
    )
    expect(plan.order).toEqual(['running', 'next', 'held'])
    expect(plan.requests.find((r) => r.id === 'next')!.start).toBe(MONDAY + 20 * 60_000)
  })

  it('shares the queue out over several printers', () => {
    const plan = planQueue(
      [request('a', { minutesEach: 120 }), request('b', { minutesEach: 120 })],
      [printer({ id: '1', name: 'One' }), printer({ id: '2', name: 'Two' })],
      { now: MONDAY, windows: null },
    )
    expect(plan.requests.map((r) => r.printerName).sort()).toEqual(['One', 'Two'])
    expect(plan.summary.finishAt).toBe(MONDAY + 2 * H)
  })

  it('assumes a duration for prints without an estimate, and says so', () => {
    const plan = planQueue([request('unknown', { minutesEach: null })], [], {
      now: MONDAY,
      windows: null,
    })
    expect(plan.summary).toMatchObject({ guessed: 1, finishAt: MONDAY + H })
  })
})
