import { nextAvailable, type TimeWindow } from './availability'
import { loadedFilament, namesFilament, type WantedFilament } from './loaded-filament'
import type { FilamentSlot } from './printer-status'

/**
 * Proposes an order for the open queue.
 *
 * Simulates the printers working through it, print by print: a printer that
 * finishes waits until someone is around to clear the bed, and only then
 * starts the next one. At each start it picks, from what is left, the print
 * that does best on — in rough order of weight —
 *
 *   1. due dates: a request close to (or past) its due date goes first;
 *   2. finishing while someone is around: a print that would sit done on the
 *      bed all night loses to one that runs through the night;
 *   3. fewer spool swaps: what the printer has loaded beats what it has not;
 *   4. priority, then age, then where it already was in the queue.
 *
 * The same simulation run over the current order gives the numbers to
 * compare the proposal against. A plain function over what the page already
 * has, so it costs no reads and is easy to test.
 */

export interface PlanRequest {
  id: string
  title: string
  status: 'requested' | 'printing'
  /** Every filament it prints in; empty for "any". */
  filaments: WantedFilament[]
  /** Minutes for one print; null when nobody knows. */
  minutesEach: number | null
  /** Prints still to do, the running one included. */
  left: number
  /** For one on a printer: minutes its running print has left. */
  runningMin?: number | null
  /** For one on a printer: which one, by name. */
  printerName?: string | null
  priority: 'low' | 'normal' | 'high'
  /** Epoch milliseconds. */
  dueAt: number | null
  createdAt: number
  /** Waiting on its requester, so it cannot be started; kept at the end. */
  held: boolean
}

export interface PlanPrinter {
  id: string
  name: string
  /** What it has loaded; empty when it does not say. */
  slots: FilamentSlot[]
  /** Epoch milliseconds when it is free: now when idle, when the running print ends when busy. */
  freeAt: number
}

export interface PlanOptions {
  now: number
  /** When someone is around; null for always. */
  windows: TimeWindow[] | null
  /** Minutes to assume for a print without an estimate. */
  defaultMinutes?: number
}

export interface PlannedStep {
  id: string
  printerName: string | null
  /** Epoch milliseconds: its first print starts, its last ends. */
  start: number
  end: number
  /** Minutes its prints sit done on the bed before someone is around. */
  waitMin: number
  swaps: number
  late: boolean
  /** Planned with the default duration. */
  guessed: boolean
}

export interface PlanSummary {
  /** When the last print ends. */
  finishAt: number | null
  /** Minutes prints sit done on a bed, in all, before someone is around to clear it. */
  waitMin: number
  swaps: number
  late: number
  /** Requests planned with a guessed duration. */
  guessed: number
}

export interface QueuePlan {
  /** Open requests in the proposed order: on a printer first, held ones last. */
  order: string[]
  requests: PlannedStep[]
  summary: PlanSummary
}

const DEFAULT_MINUTES = 60
const MIN = 60_000

/** Weights, in minutes of bed waiting each is worth. */
const SWAP_COST = 45
const PRIORITY_COST = { high: -240, normal: 0, low: 240 } as const
const SAME_REQUEST_BONUS = 15
const DUE_HORIZON_MIN = 2 * 24 * 60
const LATE_BONUS = 3000
const AGE_PER_DAY = 4
const AGE_CAP_DAYS = 30
const ORDER_COST = 1

/**
 * `best` picks freely by the weights above; `as-is` takes the queue in the
 * order given, which is how the current order is scored.
 */
export function planQueue(
  queue: PlanRequest[],
  printers: PlanPrinter[],
  options: PlanOptions,
  mode: 'best' | 'as-is' = 'best',
): QueuePlan {
  const { now, windows } = options
  const defaultMinutes = options.defaultMinutes ?? DEFAULT_MINUTES
  const running = queue.filter((request) => request.status === 'printing')
  const held = queue.filter((request) => request.status === 'requested' && request.held)

  // Nothing watched: plan as if there were one printer, free now.
  const machines = (
    printers.length > 0 ? printers : [{ id: '', name: '', slots: [], freeAt: now }]
  ).map((printer) => ({
    name: printer.name || null,
    slots: printer.slots.map((slot) => ({ ...slot })),
    lastUsed: new Map<number, number>(),
    freeAt: Math.max(printer.freeAt, now),
    lastRequest: null as string | null,
  }))
  const capacity = (machine: (typeof machines)[number]) => Math.max(1, machine.slots.length)

  const planned = new Map<string, PlannedStep>()
  let waitMin = 0
  let swapTotal = 0

  // What is running occupies its printer; a printer the request names is busy until then.
  for (const request of running) {
    const machine = machines.find((m) => m.name != null && m.name === request.printerName)
    const end = now + Math.max(0, request.runningMin ?? 0) * MIN
    if (machine) {
      machine.freeAt = Math.max(machine.freeAt, end)
      machine.lastRequest = request.id
    }
    planned.set(request.id, {
      id: request.id,
      printerName: request.printerName ?? null,
      start: now,
      end,
      waitMin: 0,
      swaps: 0,
      late: false,
      guessed: request.runningMin == null,
    })
  }

  // Each print still to start, as a count per request.
  const pending = new Map<string, number>()
  const candidates: PlanRequest[] = []
  for (const request of queue) {
    if (request.held && request.status === 'requested') continue
    const toStart = request.status === 'printing' ? request.left - 1 : request.left
    if (toStart <= 0) continue
    pending.set(request.id, toStart)
    candidates.push(request)
  }
  const indexOf = new Map(queue.map((request, index) => [request.id, index]))
  const firstStart: string[] = []
  const widest = Math.max(...machines.map(capacity))

  while (candidates.some((request) => (pending.get(request.id) ?? 0) > 0)) {
    // The printer someone can get to first.
    const machine = machines
      .map((m) => ({ m, at: nextAvailable(windows, m.freeAt) }))
      .sort((a, b) => a.at - b.at)[0]!
    const start = machine.at
    const printer = machine.m

    const open = candidates.filter((request) => (pending.get(request.id) ?? 0) > 0)
    // A print in more colours than the printer holds goes elsewhere, unless nothing holds it.
    const fits = (request: PlanRequest) =>
      request.filaments.filter(namesFilament).length <= capacity(printer) ||
      request.filaments.filter(namesFilament).length > widest
    const eligible = open.filter(fits)
    if (eligible.length === 0) {
      // Nothing for this printer: it sits until another one moves things on.
      printer.freeAt = Math.max(
        printer.freeAt + 60 * MIN,
        ...machines.filter((m) => m !== printer).map((m) => m.freeAt),
      )
      if (machines.length === 1) break
      continue
    }

    const choice =
      mode === 'as-is'
        ? eligible[0]!
        : eligible
            .map((request) => ({ request, score: score(request) }))
            .sort((a, b) => a.score - b.score)[0]!.request

    function score(request: PlanRequest): number {
      const minutes = request.minutesEach ?? defaultMinutes
      const end = start + minutes * MIN
      const wait = (nextAvailable(windows, end) - end) / MIN
      const swaps = swapsFor(request).length
      let due = 0
      if (request.dueAt != null) {
        const slack =
          (request.dueAt - (start + minutes * (pending.get(request.id) ?? 1) * MIN)) / MIN
        due = slack < 0 ? -LATE_BONUS : -Math.max(0, DUE_HORIZON_MIN - slack) / 2
      }
      const ageDays = Math.min(
        AGE_CAP_DAYS,
        Math.max(0, (now - request.createdAt) / (24 * 60 * MIN)),
      )
      return (
        wait +
        SWAP_COST * swaps +
        due +
        PRIORITY_COST[request.priority] -
        AGE_PER_DAY * ageDays -
        (printer.lastRequest === request.id ? SAME_REQUEST_BONUS : 0) +
        ORDER_COST * (indexOf.get(request.id) ?? 0)
      )
    }

    /** The filaments the printer would need loaded for it. */
    function swapsFor(request: PlanRequest): WantedFilament[] {
      if (printer.slots.length === 0) return []
      const verdict = loadedFilament(request.filaments, [
        { printerName: printer.name ?? '', slots: printer.slots },
      ])
      return verdict && !verdict.loaded ? verdict.missing : []
    }

    // Put it on the printer: load what is missing over what was used longest ago.
    const missing = swapsFor(choice)
    if (printer.slots.length > 0) {
      const here = [{ printerName: printer.name ?? '', slots: printer.slots }]
      // The slots already holding one of its filaments stay as they are.
      const using = new Set<number>()
      for (const wanted of choice.filaments.filter(namesFilament)) {
        if (missing.includes(wanted)) continue
        const kept = loadedFilament(wanted, here)
        if (kept?.loaded) using.add(kept.slot.index)
      }
      for (const wanted of missing) {
        const slot = printer.slots
          .filter((candidate) => !using.has(candidate.index))
          .sort(
            (a, b) => (printer.lastUsed.get(a.index) ?? -1) - (printer.lastUsed.get(b.index) ?? -1),
          )[0]
        if (!slot) break
        slot.loaded = true
        slot.material = wanted.material ?? undefined
        slot.colorHex = wanted.colorHex ?? undefined
        slot.spoolmanSpoolId = wanted.spoolmanSpoolId ?? undefined
        slot.name = undefined
        using.add(slot.index)
      }
      for (const index of using) printer.lastUsed.set(index, start)
    }

    const minutes = choice.minutesEach ?? defaultMinutes
    const end = start + minutes * MIN
    const wait = (nextAvailable(windows, end) - end) / MIN
    printer.freeAt = end
    printer.lastRequest = choice.id
    pending.set(choice.id, (pending.get(choice.id) ?? 1) - 1)
    waitMin += wait
    swapTotal += missing.length

    const entry = planned.get(choice.id)
    if (!entry) {
      firstStart.push(choice.id)
      planned.set(choice.id, {
        id: choice.id,
        printerName: printer.name,
        start,
        end,
        waitMin: wait,
        swaps: missing.length,
        late: false,
        guessed: choice.minutesEach == null,
      })
    } else {
      entry.end = Math.max(entry.end, end)
      entry.waitMin += wait
      entry.swaps += missing.length
      if (entry.printerName !== printer.name) entry.printerName = entry.printerName ?? printer.name
    }
  }

  const byId = new Map(queue.map((request) => [request.id, request]))
  for (const entry of planned.values()) {
    const dueAt = byId.get(entry.id)?.dueAt
    entry.late = dueAt != null && entry.end > dueAt
  }

  const order = [
    ...running.map((request) => request.id),
    ...firstStart.filter((id) => byId.get(id)?.status !== 'printing'),
    // Anything the simulation could not place keeps its place, then held ones.
    ...queue
      .filter(
        (request) =>
          request.status === 'requested' && !request.held && !firstStart.includes(request.id),
      )
      .map((request) => request.id),
    ...held.map((request) => request.id),
  ]
  const requests = order.flatMap((id) => planned.get(id) ?? [])
  return {
    order,
    requests,
    summary: {
      finishAt: requests.length > 0 ? Math.max(...requests.map((request) => request.end)) : null,
      waitMin: Math.round(waitMin),
      swaps: swapTotal,
      late: requests.filter((request) => request.late).length,
      guessed: requests.filter((request) => request.guessed).length,
    },
  }
}
