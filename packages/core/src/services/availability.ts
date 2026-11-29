/**
 * When someone is around to clear a print bed and start the next print.
 *
 * One schedule for the whole workshop: a week of recurring windows, in the
 * workshop's own time zone, plus one-off exceptions on top — "away all
 * weekend", "home on Wednesday". The queue planner uses it to line finish
 * times up with someone being there, so a short print does not sit done on
 * the bed all night while a long one could have run through it.
 *
 * No weekly windows means "no schedule": always around, so planning still
 * works (on spool swaps, due dates and priority) before anyone sets one.
 */

export interface WeeklyWindow {
  /** 0 is Monday, 6 is Sunday. */
  day: number
  /** Minutes after local midnight. */
  from: number
  /** Minutes after local midnight; at or before `from` runs past midnight into the next day. */
  to: number
}

export interface AvailabilityException {
  /** ISO instants. */
  from: string
  to: string
  /** True adds time (home on a workday), false takes it away (away for the weekend). */
  available: boolean
  note?: string | null
}

export interface Availability {
  /** IANA zone the weekly windows are in, e.g. "Europe/Berlin". */
  timeZone: string
  weekly: WeeklyWindow[]
  exceptions: AvailabilityException[]
}

/** A stretch of time, in epoch milliseconds, end exclusive. */
export interface TimeWindow {
  start: number
  end: number
}

export const DEFAULT_AVAILABILITY: Availability = {
  timeZone: 'UTC',
  weekly: [],
  exceptions: [],
}

export class AvailabilityValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AvailabilityValidationError'
  }
}

const MAX_WINDOWS = 100
const MAX_EXCEPTIONS = 200

/** Checks and tidies a schedule from a form, or from jsonb written by an older version. */
export function validateAvailability(value: unknown): Availability {
  if (!value || typeof value !== 'object') {
    throw new AvailabilityValidationError('That is not a schedule.')
  }
  const input = value as Partial<Record<keyof Availability, unknown>>
  const timeZone = String(input.timeZone ?? 'UTC')
  if (!validTimeZone(timeZone)) {
    throw new AvailabilityValidationError(`Unknown time zone: ${timeZone}`)
  }

  const weeklyIn = Array.isArray(input.weekly) ? input.weekly : []
  if (weeklyIn.length > MAX_WINDOWS) {
    throw new AvailabilityValidationError('That is too many weekly windows.')
  }
  const weekly = weeklyIn.map((raw): WeeklyWindow => {
    const window = (raw ?? {}) as Record<string, unknown>
    const day = Number(window.day)
    const from = Number(window.from)
    const to = Number(window.to)
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new AvailabilityValidationError('A weekly window needs a day.')
    }
    if (!minuteOfDay(from) || !minuteOfDay(to)) {
      throw new AvailabilityValidationError('Times must be between 00:00 and 24:00.')
    }
    if (from === to) {
      throw new AvailabilityValidationError('A window needs a different start and end.')
    }
    return { day, from, to }
  })
  weekly.sort((a, b) => a.day - b.day || a.from - b.from)

  const exceptionsIn = Array.isArray(input.exceptions) ? input.exceptions : []
  if (exceptionsIn.length > MAX_EXCEPTIONS) {
    throw new AvailabilityValidationError('That is too many exceptions.')
  }
  const exceptions = exceptionsIn.map((raw): AvailabilityException => {
    const exception = (raw ?? {}) as Record<string, unknown>
    const from = Date.parse(String(exception.from ?? ''))
    const to = Date.parse(String(exception.to ?? ''))
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      throw new AvailabilityValidationError('An exception needs a start and an end.')
    }
    if (to <= from) {
      throw new AvailabilityValidationError('An exception must end after it starts.')
    }
    const note = exception.note == null ? null : String(exception.note).trim().slice(0, 100)
    return {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      available: Boolean(exception.available),
      note: note || null,
    }
  })
  exceptions.sort((a, b) => a.from.localeCompare(b.from))

  return { timeZone, weekly, exceptions }
}

function minuteOfDay(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 24 * 60
}

function validTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** Whether there is a schedule at all, rather than "always around". */
export function hasSchedule(availability: Availability): boolean {
  return availability.weekly.length > 0 || availability.exceptions.length > 0
}

/** Resolution of the schedule: windows start and end on these steps. */
const STEP_MS = 5 * 60_000

/**
 * The times someone is around between `from` and `to`, merged and in order.
 *
 * Walks the range in five-minute steps and asks each one's local weekday and
 * time, which handles daylight-saving changes without date arithmetic.
 */
export function availableWindows(
  availability: Availability,
  from: number,
  to: number,
): TimeWindow[] {
  const always = availability.weekly.length === 0
  const local = localClock(availability.timeZone)
  const exceptions = availability.exceptions.map((exception) => ({
    start: Date.parse(exception.from),
    end: Date.parse(exception.to),
    available: exception.available,
  }))

  const windows: TimeWindow[] = []
  const first = Math.floor(from / STEP_MS) * STEP_MS
  for (let step = first; step < to; step += STEP_MS) {
    // The last exception that covers the step wins, so a later one can refine an earlier one.
    let around: boolean | null = null
    for (const exception of exceptions) {
      if (step >= exception.start && step < exception.end) around = exception.available
    }
    if (around === null) {
      around = always || inWeekly(availability.weekly, local(step))
    }
    if (!around) continue
    const last = windows[windows.length - 1]
    if (last && last.end === step) last.end = step + STEP_MS
    else windows.push({ start: step, end: step + STEP_MS })
  }
  if (windows[0] && windows[0].start < from) windows[0].start = from
  return windows
}

function inWeekly(weekly: WeeklyWindow[], at: { day: number; minute: number }): boolean {
  return weekly.some((window) => {
    if (window.from < window.to) {
      return window.day === at.day && at.minute >= window.from && at.minute < window.to
    }
    // Overnight: the evening of its own day and the morning of the next.
    return (
      (window.day === at.day && at.minute >= window.from) ||
      ((window.day + 1) % 7 === at.day && at.minute < window.to)
    )
  })
}

const WEEKDAYS: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }

/** Local weekday and minute of the day, for an instant, in a zone. */
function localClock(timeZone: string): (at: number) => { day: number; minute: number } {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  return (at) => {
    let day = 0
    let hour = 0
    let minute = 0
    for (const part of format.formatToParts(at)) {
      if (part.type === 'weekday') day = WEEKDAYS[part.value] ?? 0
      else if (part.type === 'hour') hour = Number(part.value)
      else if (part.type === 'minute') minute = Number(part.value)
    }
    return { day, minute: hour * 60 + minute }
  }
}

/**
 * The first moment at or after `at` that someone is around. Past the end of
 * the windows nothing is known, so `at` itself — the plan does not pretend
 * to see further than it looked.
 */
export function nextAvailable(windows: TimeWindow[] | null, at: number): number {
  if (!windows) return at
  for (const window of windows) {
    if (window.end > at) return Math.max(window.start, at)
  }
  return at
}
