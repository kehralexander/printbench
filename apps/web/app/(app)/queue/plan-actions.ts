'use server'

import { revalidatePath } from 'next/cache'
import {
  PolicyError,
  RequestValidationError,
  SettingsValidationError,
  assertCan,
  availableWindows,
  describeFilament,
  getSettings,
  hasSchedule,
  heldForRequester,
  listRequests,
  listSpoolmanSpools,
  planQueue,
  printerSnapshots,
  reorderRequests,
  requestPrinterFit,
  spoolmanEnabled,
  updateSettings,
  type Availability,
  type FilamentSlot,
  type PlanPrinter,
  type PlanRequest,
  type PlanSummary,
  type QueuePlan,
  type SpoolmanSpool,
  type WantedFilament,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb, schema } from '@pb/db'
import { audit } from '@/lib/audit'

/** How far ahead the schedule is laid out; a queue longer than this is planned as if always around past it. */
const HORIZON_MS = 30 * 24 * 60 * 60_000

/** A filament, named the way someone would go and find it. */
export interface PlanFilament {
  label: string
  colorHex: string | null
}

/** A spool to swap before the print it belongs to. */
export interface PlanChange {
  /** ISO: when the print that needs it starts. */
  at: string
  printerName: string | null
  /** 1-based, as printers show it; null when the printer does not report slots. */
  slot: number | null
  /** Null when the slot is empty or what is on it is not known. */
  out: PlanFilament | null
  in: PlanFilament
}

export interface PlanRow {
  id: string
  title: string
  printerName: string | null
  /** ISO. */
  start: string | null
  end: string | null
  waitMin: number
  swaps: number
  /** The swaps it needs first, in the order they happen. */
  changes: PlanChange[]
  late: boolean
  guessed: boolean
  printing: boolean
  held: boolean
  /** Where it is in the queue now, 1-based. */
  was: number
}

export interface PlanSide {
  summary: Omit<PlanSummary, 'finishAt'> & { finishAt: string | null }
  rows: PlanRow[]
}

export type PlanPreview =
  | {
      ok: true
      current: PlanSide
      proposed: PlanSide
      availability: Availability
      scheduled: boolean
      /** The proposal is the order it is in already. */
      same: boolean
    }
  | { ok: false; error: string }

async function manager() {
  const user = await requireUser()
  assertCan(
    { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
    'request:manage',
  )
  return user
}

/** The open queue, planned, next to how the current order would go. */
export async function previewQueuePlan(): Promise<PlanPreview> {
  try {
    await manager()
    const db = getDb()
    const [open, printers, { pricing, availability }, spoolman] = await Promise.all([
      listRequests(db, { status: ['requested', 'printing'], limit: 200 }),
      printerSnapshots(db),
      getSettings(db),
      // Only to name the spools; when Spoolman is down they go by their numbers.
      spoolmanEnabled() ? listSpoolmanSpools() : null,
    ])
    const now = Date.now()

    // Printer-aware: a request sliced for one printer, or one model, plans only there.
    const hosts = await db
      .select({
        id: schema.printHosts.id,
        name: schema.printHosts.name,
        printerModel: schema.printHosts.printerModel,
        slicing: schema.printHosts.slicing,
      })
      .from(schema.printHosts)
    const onlyOn = (request: (typeof open)[number]) => {
      // Slicing again for another printer is possible, but the plan follows
      // the slice there is.
      if (request.slice && request.slice.status !== 'failed') return [request.slice.hostId]
      const fit = requestPrinterFit(request, hosts)
      return fit.refused.length > 0 ? [...new Set([...fit.send, ...fit.slice])] : null
    }

    const queue: PlanRequest[] = open.map((request) => ({
      id: request.id,
      title: request.title,
      status: request.status === 'printing' ? 'printing' : 'requested',
      filaments: request.filaments,
      minutesEach: request.estimatedMin,
      left: Math.max(1, request.quantity - request.printsDone),
      runningMin: request.live?.remainingMin ?? null,
      printerName: request.live?.printerName ?? null,
      priority: request.priority,
      dueAt: request.dueAt?.getTime() ?? null,
      createdAt: request.createdAt.getTime(),
      onlyOn: onlyOn(request),
      held:
        heldForRequester(
          {
            priceStatus: request.priceStatus,
            quotedPrice: request.quotedPrice,
            paid: request.paid,
          },
          pricing,
        ) != null,
    }))

    // The printers someone could start a print on: watched, and answering.
    const machines: PlanPrinter[] = printers
      .filter(
        (printer) =>
          printer.fresh &&
          printer.status &&
          printer.status.state !== 'offline' &&
          printer.status.state !== 'error',
      )
      .map((printer) => ({
        id: printer.id,
        name: printer.name,
        slots: printer.status!.slots ?? [],
        freeAt: printer.status!.busy ? now + (printer.status!.remainingSec ?? 3600) * 1000 : now,
      }))

    const scheduled = hasSchedule(availability)
    const options = {
      now,
      windows: scheduled ? availableWindows(availability, now, now + HORIZON_MS) : null,
    }
    const proposed = planQueue(queue, machines, options, 'best')
    const current = planQueue(queue, machines, options, 'as-is')

    const spools = new Map(spoolman?.ok ? spoolman.spools.map((spool) => [spool.id, spool]) : [])
    const position = new Map(open.map((request, index) => [request.id, index + 1]))
    const byId = new Map(queue.map((request) => [request.id, request]))
    const side = (plan: QueuePlan): PlanSide => {
      const steps = new Map(plan.requests.map((step) => [step.id, step]))
      return {
        summary: {
          ...plan.summary,
          finishAt: plan.summary.finishAt != null ? iso(plan.summary.finishAt) : null,
        },
        rows: plan.order.map((id) => {
          const request = byId.get(id)!
          const step = steps.get(id)
          return {
            id,
            title: request.title,
            printerName: step?.printerName ?? null,
            start: step ? iso(step.start) : null,
            end: step ? iso(step.end) : null,
            waitMin: Math.round(step?.waitMin ?? 0),
            swaps: step?.swaps ?? 0,
            changes: (step?.changes ?? []).map((change) => ({
              at: iso(change.at),
              printerName: change.printerName,
              slot: change.slot != null ? change.slot + 1 : null,
              out: change.out ? slotFilament(change.out, spools) : null,
              in: wantedFilament(change.in, spools),
            })),
            late: step?.late ?? false,
            guessed: step?.guessed ?? false,
            printing: request.status === 'printing',
            held: request.held && request.status === 'requested',
            was: position.get(id)!,
          }
        }),
      }
    }

    return {
      ok: true,
      current: side(current),
      proposed: side(proposed),
      availability,
      scheduled,
      same: proposed.order.every((id, index) => open[index]?.id === id),
    }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not plan the queue.') }
  }
}

/**
 * Puts the queue in the planned order. Hands back the order it replaces —
 * the requests that had a place, in their places — so it can be undone.
 */
export async function applyQueuePlan(
  order: string[],
): Promise<{ ok: true; previous: string[] } | { ok: false; error: string }> {
  try {
    const user = await manager()
    if (!Array.isArray(order) || order.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) {
      return { ok: false, error: 'That order did not make sense.' }
    }
    const db = getDb()
    const open = await listRequests(db, { status: ['requested', 'printing'], limit: 500 })
    const previous = open
      .filter((request) => request.position != null)
      .sort((a, b) => a.position! - b.position!)
      .map((request) => request.id)
    await reorderRequests(db, order)
    await audit(user, 'request.reordered', undefined, { count: order.length, planned: true })
    revalidatePath('/queue')
    revalidatePath('/')
    return { ok: true, previous }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not reorder the queue.') }
  }
}

/** Saves when someone is around to clear a bed. */
export async function saveAvailability(
  availability: Availability,
): Promise<{ ok: true; availability: Availability } | { ok: false; error: string }> {
  try {
    const user = await manager()
    const saved = await updateSettings(getDb(), { availability })
    await audit(user, 'settings.updated', undefined, { changed: 'availability' })
    revalidatePath('/queue')
    return { ok: true, availability: saved.availability }
  } catch (error) {
    if (error instanceof SettingsValidationError) return { ok: false, error: error.message }
    return { ok: false, error: describe(error, 'Could not save the schedule.') }
  }
}

/** "#21 Elegoo PLA Galaxy Black": the spool's number first, as it is labelled on the shelf. */
function spoolLabel(spool: SpoolmanSpool): string {
  return [`#${spool.id}`, spool.vendor, spool.filamentName ?? spool.material]
    .filter(Boolean)
    .join(' ')
}

function wantedFilament(wanted: WantedFilament, spools: Map<number, SpoolmanSpool>): PlanFilament {
  const spool = wanted.spoolmanSpoolId != null ? spools.get(wanted.spoolmanSpoolId) : undefined
  if (spool) return { label: spoolLabel(spool), colorHex: spool.colorHex ?? wanted.colorHex }
  return { label: describeFilament(wanted), colorHex: wanted.colorHex }
}

function slotFilament(slot: FilamentSlot, spools: Map<number, SpoolmanSpool>): PlanFilament {
  const spool = slot.spoolmanSpoolId != null ? spools.get(slot.spoolmanSpoolId) : undefined
  if (spool) return { label: spoolLabel(spool), colorHex: spool.colorHex ?? slot.colorHex ?? null }
  const label =
    slot.spoolmanSpoolId != null
      ? `spool #${slot.spoolmanSpoolId}`
      : slot.name || [slot.material, slot.colorHex].filter(Boolean).join(' ') || 'what is loaded'
  return { label, colorHex: slot.colorHex ?? null }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function describe(error: unknown, fallback: string): string {
  if (error instanceof RequestValidationError) return error.message
  if (error instanceof PolicyError) return 'Not permitted.'
  console.error('[queue plan]', error)
  return fallback
}
