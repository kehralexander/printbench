'use client'

import { Fragment, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CalendarClock,
  Loader2,
  Repeat,
  Undo2,
  Wand2,
} from 'lucide-react'
import { formatEstimate } from '@pb/core/requests'
import { cn } from '@/lib/cn'
import { Button } from '@/components/ui/button'
import { Callout } from '@/components/ui/callout'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { Swatch } from '@/components/ui/swatch'
import { reorderQueue, resetQueueOrder } from './actions'
import { AvailabilityEditor, describeAvailability } from './availability-editor'
import {
  applyQueuePlan,
  previewQueuePlan,
  type PlanChange,
  type PlanFilament,
  type PlanPreview,
  type PlanSide,
} from './plan-actions'

type Loaded = Extract<PlanPreview, { ok: true }>

/**
 * "Plan": proposes an order for the open queue — due dates met, prints
 * finishing while someone is around to clear the bed, fewer spool swaps —
 * and shows it next to the current one before anything changes. Applying it
 * can be undone from the button it leaves behind.
 */
export function PlanQueue() {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<Loaded | null>(null)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [undo, setUndo] = useState<string[] | null>(null)
  const [pending, startTransition] = useTransition()

  function load() {
    setError(null)
    startTransition(async () => {
      const result = await previewQueuePlan()
      if (!result.ok) {
        setError(result.error)
        return
      }
      setPreview(result)
    })
  }

  function apply() {
    if (!preview) return
    startTransition(async () => {
      const result = await applyQueuePlan(preview.proposed.rows.map((row) => row.id))
      if (!result.ok) {
        setError(result.error)
        return
      }
      setUndo(result.previous)
      setOpen(false)
      router.refresh()
    })
  }

  function revert() {
    if (!undo) return
    startTransition(async () => {
      // No placed requests before: urgency, due date and age decided, so they do again.
      const result = undo.length > 0 ? await reorderQueue(undo) : await resetQueueOrder()
      if (!result.ok) setError(result.error)
      setUndo(null)
      router.refresh()
    })
  }

  return (
    <>
      {undo && (
        <Button variant="ghost" size="sm" disabled={pending} onClick={revert}>
          <Undo2 />
          Undo plan
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        title="Propose an order: due dates, finishing while someone is around, fewer spool swaps"
        onClick={() => {
          setOpen(true)
          setEditing(false)
          setPreview(null)
          load()
        }}
      >
        <Wand2 />
        Plan
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          size="lg"
          title={editing ? 'When someone is around' : 'Plan the queue'}
          description={
            editing
              ? undefined
              : 'An order that meets due dates, keeps printers from standing finished until someone is around, and needs fewer spool swaps. Each printer takes the first request it has loaded, so the order is scored the way the printers will run it.'
          }
        >
          {editing && preview ? (
            <AvailabilityEditor
              value={preview.availability}
              onCancel={() => setEditing(false)}
              onSaved={() => {
                setEditing(false)
                load()
              }}
            />
          ) : (
            <div className="space-y-4 text-sm">
              {error && <Callout tone="danger">{error}</Callout>}
              {!preview ? (
                pending && (
                  <p className="flex items-center gap-2 text-[var(--color-ink-muted)]">
                    <Loader2 className="size-4 animate-spin" /> Working it out…
                  </p>
                )
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-ink-muted)]">
                    <CalendarClock className="size-4 shrink-0" />
                    {preview.scheduled ? (
                      <span>
                        Planned around: {describeAvailability(preview.availability)}
                        {preview.availability.exceptions.length > 0 &&
                          ` · ${preview.availability.exceptions.length} exception${preview.availability.exceptions.length === 1 ? '' : 's'}`}
                      </span>
                    ) : (
                      <span>
                        No schedule yet, so planned as if someone is always around to clear a bed.
                      </span>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      onClick={() => setEditing(true)}
                    >
                      {preview.scheduled ? 'Edit' : 'Set when you are around'}
                    </Button>
                  </div>

                  <Comparison current={preview.current} proposed={preview.proposed} />

                  {preview.same ? <Callout>The queue is in this order already.</Callout> : null}

                  <PlanList side={preview.proposed} />

                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
                      Cancel
                    </Button>
                    <Button onClick={apply} disabled={pending || preview.same}>
                      {pending ? 'Applying…' : 'Use this order'}
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

/** The current order and the plan, side by side on what each would mean. */
function Comparison({ current, proposed }: { current: PlanSide; proposed: PlanSide }) {
  const lines: {
    label: string
    hint: string
    now: string
    plan: string
    better: boolean | null
  }[] = [
    {
      label: 'All done',
      hint: 'When the last print ends',
      now: when(current.summary.finishAt),
      plan: when(proposed.summary.finishAt),
      better: compare(time(proposed.summary.finishAt), time(current.summary.finishAt), 15 * 60_000),
    },
    {
      label: 'Printers held up',
      hint: 'Time printers stand finished, waiting for someone to clear the bed, while there is more to print',
      now: formatEstimate(current.summary.waitMin),
      plan: formatEstimate(proposed.summary.waitMin),
      better: compare(proposed.summary.waitMin, current.summary.waitMin, 15),
    },
    {
      label: 'Spool swaps',
      hint: 'Filaments to load along the way',
      now: String(current.summary.swaps),
      plan: String(proposed.summary.swaps),
      better: compare(proposed.summary.swaps, current.summary.swaps, 0),
    },
    {
      label: 'Late',
      hint: 'Requests finishing after their due date',
      now: String(current.summary.late),
      plan: String(proposed.summary.late),
      better: compare(proposed.summary.late, current.summary.late, 0),
    },
  ]
  return (
    <div className="overflow-hidden rounded-[var(--radius-control)] border border-[var(--color-border)]">
      <table className="w-full text-sm">
        <thead className="bg-[var(--color-surface-2)] text-xs text-[var(--color-ink-muted)]">
          <tr>
            <th className="px-3 py-1.5 text-left font-medium" />
            <th className="px-3 py-1.5 text-right font-medium">Current order</th>
            <th className="px-3 py-1.5 text-right font-medium">Planned</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--color-border)]">
          {lines.map((line) => (
            <tr key={line.label}>
              <td className="px-3 py-1.5" title={line.hint}>
                {line.label}
              </td>
              <td className="px-3 py-1.5 text-right tabular-nums text-[var(--color-ink-muted)]">
                {line.now}
              </td>
              <td
                className={cn(
                  'px-3 py-1.5 text-right font-medium tabular-nums',
                  line.better === true && 'text-[var(--color-success)]',
                  line.better === false && 'text-[var(--color-danger)]',
                )}
              >
                {line.plan}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {proposed.summary.guessed > 0 && (
        <p className="border-t border-[var(--color-border)] px-3 py-1.5 text-xs text-[var(--color-ink-faint)]">
          {proposed.summary.guessed} without a time estimate, counted as an hour each.
        </p>
      )}
    </div>
  )
}

/**
 * The proposed order, with when each one runs and what it costs. A spool swap
 * is a step of its own, just before the print that needs it: what to take off
 * which printer, and what to put on.
 */
function PlanList({ side }: { side: PlanSide }) {
  return (
    <ol className="max-h-[45vh] divide-y divide-[var(--color-border)] overflow-y-auto rounded-[var(--radius-control)] border border-[var(--color-border)]">
      {side.rows.map((row, index) => {
        const moved = row.was - (index + 1)
        return (
          <Fragment key={row.id}>
            {row.changes.map((change, i) => (
              <SwapRow key={i} change={change} />
            ))}
            <li className="flex items-start gap-3 px-3 py-2">
              <span className="w-6 shrink-0 pt-0.5 text-right text-xs tabular-nums text-[var(--color-ink-faint)]">
                {index + 1}
              </span>
              <span className="w-8 shrink-0 pt-0.5 text-xs tabular-nums">
                {moved > 0 && (
                  <span
                    className="flex items-center text-[var(--color-success)]"
                    title={`Was #${row.was}`}
                  >
                    <ArrowUp className="size-3" />
                    {moved}
                  </span>
                )}
                {moved < 0 && (
                  <span
                    className="flex items-center text-[var(--color-ink-faint)]"
                    title={`Was #${row.was}`}
                  >
                    <ArrowDown className="size-3" />
                    {-moved}
                  </span>
                )}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate">{row.title}</p>
                <p className="flex flex-wrap gap-x-2 text-xs text-[var(--color-ink-muted)]">
                  {row.printing ? (
                    <span>On {row.printerName ?? 'a printer'} now</span>
                  ) : row.held ? (
                    <span>Waiting on its requester, so last</span>
                  ) : row.start && row.end ? (
                    <span>
                      {when(row.start)} – {when(row.end)}
                      {row.printerName && ` · ${row.printerName}`}
                    </span>
                  ) : null}
                  {row.waitMin >= 30 && (
                    <span className="text-[var(--color-warning)]">
                      holds its printer up {formatEstimate(row.waitMin)}
                    </span>
                  )}
                  {row.late && <span className="text-[var(--color-danger)]">late</span>}
                  {row.guessed && !row.printing && (
                    <span className="text-[var(--color-ink-faint)]">no estimate</span>
                  )}
                </p>
              </div>
            </li>
          </Fragment>
        )
      })}
    </ol>
  )
}

function SwapRow({ change }: { change: PlanChange }) {
  const where = [change.printerName ?? 'the printer', change.slot != null && `slot ${change.slot}`]
    .filter(Boolean)
    .join(', ')
  return (
    <li className="flex items-start gap-3 bg-[var(--color-surface-2)] px-3 py-1.5 text-xs">
      <span className="w-6 shrink-0" />
      <span className="flex w-8 shrink-0 justify-center pt-0.5 text-[var(--color-warning)]">
        <Repeat className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {change.out ? 'Swap spool' : 'Load spool'} on {where}
          <span className="font-normal text-[var(--color-ink-muted)]"> · {when(change.at)}</span>
        </p>
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[var(--color-ink-muted)]">
          {change.out ? (
            <>
              take off <Filament filament={change.out} />
              <ArrowRight className="size-3 shrink-0" />
              put on
            </>
          ) : (
            'put on'
          )}{' '}
          <Filament filament={change.in} />
        </p>
      </div>
    </li>
  )
}

function Filament({ filament }: { filament: PlanFilament }) {
  return (
    <span className="inline-flex items-center gap-1 font-medium text-[var(--color-ink)]">
      <Swatch color={filament.colorHex} className="size-2.5" />
      {filament.label}
    </span>
  )
}

function time(iso: string | null): number | null {
  return iso ? Date.parse(iso) : null
}

/** True when the plan is better by more than `margin`, false when worse, null when about the same. */
function compare(plan: number | null, now: number | null, margin: number): boolean | null {
  if (plan == null || now == null) return null
  if (plan < now - margin) return true
  if (plan > now + margin) return false
  return null
}

/** "Tue 08:00", or "08:00" today, in the reader's own zone. */
function when(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  const today = new Date().toDateString() === date.toDateString()
  return date.toLocaleString(undefined, {
    ...(today ? {} : { weekday: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
  })
}
