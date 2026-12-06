import { nextAvailable, type TimeWindow } from './availability'
import { loadedFilament, namesFilament, type WantedFilament } from './loaded-filament'
import type { FilamentSlot } from './printer-status'

/**
 * Proposes an order for the open queue.
 *
 * Applying a plan stores an order and nothing else — not which printer gets
 * what. So every order, the current one and each candidate, is scored the
 * same way: by simulating how the queue actually runs in that order. A
 * printer that finishes waits until someone is around to clear the bed; then
 * it takes the first request in the queue it has the filament loaded for,
 * or the head of the queue (with a spool swap) when it has none — the same
 * rule the queue's "next up" hints follow.
 *
 * Candidates come from a greedy pass that, at each start, picks what does
 * best on due dates, finishing while someone is around, spool swaps and
 * priority; from the current order; and from plain urgency order. The
 * cheapest is then improved by moving single requests to the place they do
 * best, while that helps and within a time budget. Ties go
 * to the current order, so planning a queue that is fine changes nothing.
 *
 * A plain function over what the page already has, so it costs no reads and
 * is easy to test.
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
  /**
   * The printers it may go to, by id, when not every one: G-code sliced for
   * one printer or one model prints nowhere else. Absent is any.
   */
  onlyOn?: string[] | null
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

/** One spool to take off a printer and the one to put on, before a print can start. */
export interface PlannedSwap {
  /** Epoch milliseconds: when the print that needs it starts. */
  at: number
  printerName: string | null
  /** 0-based slot; null for a printer that does not report its slots. */
  slot: number | null
  /** What comes off; null when the slot is empty or what is on it is not known. */
  out: FilamentSlot | null
  /** What goes on. */
  in: WantedFilament
}

export interface PlannedStep {
  id: string
  /** The printer it runs on; the first one when its prints are spread over several. */
  printerName: string | null
  /** Epoch milliseconds: its first print starts, its last ends. */
  start: number
  end: number
  /** Minutes its prints sit done on the bed, holding up the printer's next print. */
  waitMin: number
  swaps: number
  /** The swaps, in the order they happen. */
  changes: PlannedSwap[]
  late: boolean
  /** Planned with the default duration. */
  guessed: boolean
}

export interface PlanSummary {
  /** When the last print ends. */
  finishAt: number | null
  /**
   * Minutes printers stand finished, in all, waiting for someone to clear the
   * bed while there is more to print. A printer's last print does not count:
   * it holds nothing up.
   */
  waitMin: number
  swaps: number
  late: number
  /** Requests planned with a guessed duration. */
  guessed: number
}

export interface QueuePlan {
  /** Open requests in order: on a printer first, held ones last. */
  order: string[]
  requests: PlannedStep[]
  summary: PlanSummary
}

const DEFAULT_MINUTES = 60
const MIN = 60_000

/* Costs, in minutes of a print sitting done on a bed. */
const SWAP_COST = 45
const LATE_COST = 100_000
const LATE_PER_MIN = 10
/** Per minute a request waits to be done: sooner is better, more so for higher priority. */
const DONE_WEIGHT = { high: 0.05, normal: 0.02, low: 0.01 } as const
/** The greedy pass: how hard a due date within two days pulls. */
const DUE_HORIZON_MIN = 2 * 24 * 60
const PRIORITY_PULL = { high: -240, normal: 0, low: 240 } as const
/** How long improving a proposal may take: orders tried, and wall-clock time. */
const IMPROVE_MAX_TRIES = 3000
const IMPROVE_MAX_MS = 400

/**
 * `best` proposes an order; `as-is` simulates the queue in the order given,
 * which is how the current order is scored.
 */
export function planQueue(
  queue: PlanRequest[],
  printers: PlanPrinter[],
  options: PlanOptions,
  mode: 'best' | 'as-is' = 'best',
): QueuePlan {
  const running = queue.filter((request) => request.status === 'printing')
  const held = queue.filter((request) => request.status === 'requested' && request.held)
  const waiting = queue.filter((request) => request.status === 'requested' && !request.held)

  const finish = (order: PlanRequest[]): QueuePlan => {
    const plan = simulate([...running, ...order], queue, printers, options)
    const ids = [...running, ...order, ...held].map((request) => request.id)
    const steps = new Map(plan.steps.map((step) => [step.id, step]))
    return {
      order: ids,
      requests: ids.flatMap((id) => steps.get(id) ?? []),
      summary: plan.summary,
    }
  }
  if (mode === 'as-is' || waiting.length < 2) return finish(waiting)

  const cost = (order: PlanRequest[]) =>
    simulate([...running, ...order], queue, printers, options).cost

  // The current order first, so a tie keeps it.
  const candidates = [
    waiting,
    greedyOrder(running, waiting, queue, printers, options),
    [...waiting].sort(
      (a, b) =>
        PRIORITY_PULL[a.priority] - PRIORITY_PULL[b.priority] ||
        (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
        a.createdAt - b.createdAt,
    ),
  ]
  let best = candidates[0]!
  let bestCost = cost(best)
  for (const candidate of candidates.slice(1)) {
    const candidateCost = cost(candidate)
    if (candidateCost < bestCost) {
      best = candidate
      bestCost = candidateCost
    }
  }

  // Then move single requests to wherever they do better, while that helps.
  best = improve(best, bestCost, cost)
  return finish(best)
}

/**
 * Local search: takes each request out and tries it at every other place,
 * keeping the first move that lowers the cost, until a full round finds none
 * or the budget runs out.
 */
function improve(
  start: PlanRequest[],
  startCost: number,
  cost: (order: PlanRequest[]) => number,
): PlanRequest[] {
  let best = start
  let bestCost = startCost
  let tries = 0
  const deadline = Date.now() + IMPROVE_MAX_MS
  const spent = () => tries >= IMPROVE_MAX_TRIES || Date.now() > deadline
  let improved = true
  while (improved && !spent()) {
    improved = false
    for (let from = 0; from < best.length && !spent(); from++) {
      for (let to = 0; to < best.length && !spent(); to++) {
        if (to === from) continue
        const trial = [...best]
        const [moved] = trial.splice(from, 1)
        trial.splice(to, 0, moved!)
        tries++
        const trialCost = cost(trial)
        if (trialCost < bestCost) {
          best = trial
          bestCost = trialCost
          improved = true
          break
        }
      }
    }
  }
  return best
}

/* ------------------------------------------------------------------ *
 * The printers, as the simulation sees them
 * ------------------------------------------------------------------ */

interface Machine {
  id: string
  name: string | null
  /** Whether the printer says what it has loaded; one that does not takes the head of the queue. */
  reportsSlots: boolean
  /** What is loaded: reported, or — for one that does not say — what its last print used. */
  slots: FilamentSlot[]
  /** Colours it holds at once. */
  capacity: number
  lastUsed: Map<number, number>
  freeAt: number
  /** Its last print, and how long that sits done: it only counts once another print follows. */
  lastPrint: { id: string; waitMin: number } | null
}

function machinesFor(
  queue: PlanRequest[],
  printers: PlanPrinter[],
  now: number,
): { machines: Machine[]; runningEnds: Map<string, number> } {
  // Nothing watched: plan as if there were one printer, free now.
  const machines: Machine[] = (
    printers.length > 0 ? printers : [{ id: '', name: '', slots: [], freeAt: now }]
  ).map((printer) => ({
    id: printer.id,
    name: printer.name || null,
    reportsSlots: printer.slots.length > 0,
    slots: printer.slots.map((slot) => ({ ...slot })),
    capacity: Math.max(1, printer.slots.length),
    lastUsed: new Map(),
    freeAt: Math.max(printer.freeAt, now),
    lastPrint: null,
  }))
  // What is running keeps its printer busy until it ends.
  const runningEnds = new Map<string, number>()
  for (const request of queue.filter((r) => r.status === 'printing')) {
    const end = now + Math.max(0, request.runningMin ?? 0) * MIN
    runningEnds.set(request.id, end)
    const machine = machines.find((m) => m.name != null && m.name === request.printerName)
    if (machine) machine.freeAt = Math.max(machine.freeAt, end)
  }
  return { machines, runningEnds }
}

function named(request: PlanRequest): WantedFilament[] {
  return request.filaments.filter(namesFilament)
}

/**
 * Whether a printer can take it: one it may print on, with enough slots. When
 * no printer qualifies the rule is dropped rather than leaving it unplanned, the
 * same as for a print wider than any printer.
 */
function fits(machine: Machine, request: PlanRequest, machines: Machine[]): boolean {
  const allowed = (candidate: Machine) => !request.onlyOn || request.onlyOn.includes(candidate.id)
  if (!allowed(machine) && machines.some(allowed)) return false
  const colours = named(request).length
  const widest = Math.max(...machines.map((candidate) => candidate.capacity))
  return colours <= machine.capacity || colours > widest
}

/** The filaments it needs that the printer does not have loaded. */
function missingOn(machine: Machine, request: PlanRequest): WantedFilament[] {
  if (machine.slots.length === 0) return []
  const verdict = loadedFilament(request.filaments, [
    { printerName: machine.name ?? '', slots: machine.slots },
  ])
  return verdict && !verdict.loaded ? verdict.missing : []
}

/**
 * Puts it on the printer: loads what is missing over what was used longest
 * ago. Returns the swaps, each with what comes off and what goes on.
 */
function mount(machine: Machine, request: PlanRequest, at: number): PlannedSwap[] {
  const wanted = named(request)
  const here = [{ printerName: machine.name ?? '', slots: machine.slots }]
  const missing = missingOn(machine, request)
  const change = (slot: FilamentSlot | null, filament: WantedFilament): PlannedSwap => ({
    at,
    printerName: machine.name,
    slot: machine.reportsSlots && slot ? slot.index : null,
    out: slot && slot.loaded ? { ...slot } : null,
    in: filament,
  })

  if (!machine.reportsSlots) {
    // Not reported: what it has is what the last print used; the first one is unknown.
    const kept = new Set<number>()
    for (const filament of wanted) {
      if (missing.includes(filament)) continue
      const match = loadedFilament(filament, here)
      if (match?.loaded) kept.add(match.slot.index)
    }
    const spare = machine.slots.filter((slot) => !kept.has(slot.index))
    const changes = missing.map((filament, index) => change(spare[index] ?? null, filament))
    if (wanted.length > 0) {
      machine.slots = wanted.map((filament, index) => ({
        index,
        loaded: true,
        active: false,
        material: filament.material ?? undefined,
        colorHex: filament.colorHex ?? undefined,
        spoolmanSpoolId: filament.spoolmanSpoolId ?? undefined,
      }))
    }
    return changes
  }
  const using = new Set<number>()
  for (const filament of wanted) {
    if (missing.includes(filament)) continue
    const kept = loadedFilament(filament, here)
    if (kept?.loaded) using.add(kept.slot.index)
  }
  const changes: PlannedSwap[] = []
  for (const filament of missing) {
    const slot = machine.slots
      .filter((candidate) => !using.has(candidate.index))
      .sort(
        (a, b) => (machine.lastUsed.get(a.index) ?? -1) - (machine.lastUsed.get(b.index) ?? -1),
      )[0]
    changes.push(change(slot ?? null, filament))
    if (!slot) continue
    slot.loaded = true
    slot.material = filament.material ?? undefined
    slot.colorHex = filament.colorHex ?? undefined
    slot.spoolmanSpoolId = filament.spoolmanSpoolId ?? undefined
    slot.name = undefined
    using.add(slot.index)
  }
  for (const index of using) machine.lastUsed.set(index, at)
  return changes
}

/** The printer someone can get to first, and when. */
function nextMachine(machines: Machine[], windows: TimeWindow[] | null) {
  return machines
    .map((machine) => ({ machine, at: nextAvailable(windows, machine.freeAt) }))
    .sort((a, b) => a.at - b.at)[0]!
}

/** Leaves a printer nothing fits on idle until another one moves things on. */
function idle(machine: Machine, machines: Machine[]): void {
  machine.freeAt = Math.max(
    machine.freeAt + 60 * MIN,
    ...machines.filter((m) => m !== machine).map((m) => m.freeAt),
  )
}

/* ------------------------------------------------------------------ *
 * Running an order
 * ------------------------------------------------------------------ */

interface Simulation {
  steps: PlannedStep[]
  summary: PlanSummary
  cost: number
}

/**
 * The queue run in `order`: each printer, once someone is around, takes the
 * first request it has loaded, or the head of the queue when it has none.
 */
function simulate(
  order: PlanRequest[],
  queue: PlanRequest[],
  printers: PlanPrinter[],
  options: PlanOptions,
): Simulation {
  const { now, windows } = options
  const defaultMinutes = options.defaultMinutes ?? DEFAULT_MINUTES
  const { machines, runningEnds } = machinesFor(queue, printers, now)

  const steps = new Map<string, PlannedStep>()
  for (const request of order.filter((r) => r.status === 'printing')) {
    steps.set(request.id, {
      id: request.id,
      printerName: request.printerName ?? null,
      start: now,
      end: runningEnds.get(request.id) ?? now,
      waitMin: 0,
      swaps: 0,
      changes: [],
      late: false,
      guessed: request.runningMin == null,
    })
  }

  const pending = new Map(order.map((request) => [request.id, toStart(request)]))
  let waitMin = 0
  let swaps = 0
  let stalls = 0

  while (order.some((request) => (pending.get(request.id) ?? 0) > 0)) {
    const { machine, at: start } = nextMachine(machines, windows)
    const open = order.filter(
      (request) => (pending.get(request.id) ?? 0) > 0 && fits(machine, request, machines),
    )
    if (open.length === 0) {
      if (machines.length === 1 || ++stalls > order.length * machines.length) break
      idle(machine, machines)
      continue
    }
    const choice = machine.reportsSlots
      ? (open.find((request) => missingOn(machine, request).length === 0) ?? open[0]!)
      : open[0]!

    // The print before this one held the printer up for as long as it sat done.
    if (machine.lastPrint) {
      waitMin += machine.lastPrint.waitMin
      const before = steps.get(machine.lastPrint.id)
      if (before) before.waitMin += machine.lastPrint.waitMin
    }
    const changes = mount(machine, choice, start)
    const swapped = changes.length
    const end = start + (choice.minutesEach ?? defaultMinutes) * MIN
    machine.freeAt = end
    machine.lastPrint = { id: choice.id, waitMin: (nextAvailable(windows, end) - end) / MIN }
    pending.set(choice.id, pending.get(choice.id)! - 1)
    swaps += swapped

    const step = steps.get(choice.id)
    if (step) {
      step.end = Math.max(step.end, end)
      step.swaps += swapped
      step.changes.push(...changes)
    } else {
      steps.set(choice.id, {
        id: choice.id,
        printerName: machine.name,
        start,
        end,
        waitMin: 0,
        swaps: swapped,
        changes,
        late: false,
        guessed: choice.minutesEach == null,
      })
    }
  }

  let cost = waitMin + SWAP_COST * swaps
  const byId = new Map(queue.map((request) => [request.id, request]))
  for (const step of steps.values()) {
    const request = byId.get(step.id)!
    if (request.dueAt != null && step.end > request.dueAt) {
      step.late = true
      cost += LATE_COST + ((step.end - request.dueAt) / MIN) * LATE_PER_MIN
    }
    cost += ((step.end - now) / MIN) * DONE_WEIGHT[request.priority]
  }
  // What could not be placed at all counts as very late.
  for (const request of order) if (!steps.has(request.id)) cost += LATE_COST

  const list = [...steps.values()]
  return {
    steps: list,
    cost,
    summary: {
      finishAt: list.length > 0 ? Math.max(...list.map((step) => step.end)) : null,
      waitMin: Math.round(waitMin),
      swaps,
      late: list.filter((step) => step.late).length,
      guessed: list.filter((step) => step.guessed).length,
    },
  }
}

/** Prints still to start: for one on a printer, the ones after the running print. */
function toStart(request: PlanRequest): number {
  return request.status === 'printing' ? request.left - 1 : request.left
}

/**
 * A first proposal: at each start, the request that does best on due dates,
 * finishing while someone is around, spool swaps, priority and age, in the
 * order the printers start them.
 */
function greedyOrder(
  running: PlanRequest[],
  waiting: PlanRequest[],
  queue: PlanRequest[],
  printers: PlanPrinter[],
  options: PlanOptions,
): PlanRequest[] {
  const { now, windows } = options
  const defaultMinutes = options.defaultMinutes ?? DEFAULT_MINUTES
  const { machines } = machinesFor(queue, printers, now)
  const all = [...running, ...waiting]
  const pending = new Map(all.map((request) => [request.id, toStart(request)]))
  const position = new Map(waiting.map((request, index) => [request.id, index]))
  const order: PlanRequest[] = []
  let stalls = 0

  while (all.some((request) => (pending.get(request.id) ?? 0) > 0)) {
    const { machine, at: start } = nextMachine(machines, windows)
    const open = all.filter(
      (request) => (pending.get(request.id) ?? 0) > 0 && fits(machine, request, machines),
    )
    if (open.length === 0) {
      if (machines.length === 1 || ++stalls > all.length * machines.length) break
      idle(machine, machines)
      continue
    }
    const score = (request: PlanRequest) => {
      const minutes = request.minutesEach ?? defaultMinutes
      const end = start + minutes * MIN
      let due = 0
      if (request.dueAt != null) {
        const slack = (request.dueAt - (start + minutes * pending.get(request.id)! * MIN)) / MIN
        due = slack < 0 ? -3 * DUE_HORIZON_MIN : -Math.max(0, DUE_HORIZON_MIN - slack) / 2
      }
      const ageDays = Math.min(30, Math.max(0, (now - request.createdAt) / (24 * 60 * MIN)))
      return (
        (nextAvailable(windows, end) - end) / MIN +
        SWAP_COST * missingOn(machine, request).length +
        due +
        PRIORITY_PULL[request.priority] -
        4 * ageDays +
        (position.get(request.id) ?? -1)
      )
    }
    const choice = open
      .map((request) => ({ request, score: score(request) }))
      .sort((a, b) => a.score - b.score)[0]!.request
    mount(machine, choice, start)
    machine.freeAt = start + (choice.minutesEach ?? defaultMinutes) * MIN
    pending.set(choice.id, pending.get(choice.id)! - 1)
    if (choice.status === 'requested' && !order.includes(choice)) order.push(choice)
  }
  // Anything it could not place keeps its place after the rest.
  return [...order, ...waiting.filter((request) => !order.includes(request))]
}
