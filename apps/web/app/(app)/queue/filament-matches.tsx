'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Swatch } from '@/components/ui/swatch'
import { cn } from '@/lib/cn'
import { pinFilament } from './actions'
import type { QueueFilament } from './request-row'

/** One spool (or filament type) a loose wish matches, as the row lists it. */
export interface FilamentMatchView {
  id: string
  label: string
  colorHex: string | null
  group: string
  remainingG: number | null
  /** "in Kobra X slot 2", or "like …" when only its look matches the slot. */
  loadedOn: string | null
  /** How near the requested colour it looks; null when there is no colour to compare. */
  closeness: 'very close' | 'close' | 'noticeably different' | null
  /** A physical spool, which a row can be pinned to; a filament type cannot. */
  pinnable: boolean
}

/** Enough to see the point; the rest is a count. */
const SHOWN = 8

/** "T0 · PLA · in this colour" — what the row asked for, in words. */
function wishLabel(filament: QueueFilament): string {
  return [
    filament.tool != null && `T${filament.tool}`,
    filament.material || 'Any material',
    filament.colorName || (filament.colorHex ? 'in this colour' : 'any colour'),
  ]
    .filter(Boolean)
    .join(' · ')
}

const CLOSENESS_TONE = {
  'very close': 'text-[var(--color-success)]',
  close: 'text-[var(--color-ink-muted)]',
  'noticeably different': 'text-[var(--color-danger)]',
} as const

/**
 * For a request that names a colour or a material but no spool: which spools
 * it would be printed in, nearest colour first, so nobody has to judge by eye
 * which is closest to the RGB a requester typed. Each can be pinned to the
 * row with one click.
 *
 * When nothing is close enough to match on its own, the trigger turns amber
 * and the nearest spools are still offered, each saying how far off it is.
 */
export function FilamentMatches({
  requestId,
  filaments,
  canPin,
}: {
  requestId: string
  /** Every row of the request, in stored order: a row is pinned by its index. */
  filaments: QueueFilament[]
  canPin: boolean
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startPin] = useTransition()
  const [pinning, setPinning] = useState<string | null>(null)

  const loose = filaments
    .map((filament, index) => ({ filament, index }))
    .filter(({ filament }) => filament.matches != null)
  if (loose.length === 0) return null
  const unmatched = loose.filter(({ filament }) => filament.matches!.length === 0)
  const count = loose.reduce((sum, { filament }) => sum + filament.matches!.length, 0)
  const name = (filament: QueueFilament, at: number) =>
    filament.tool != null ? `T${filament.tool}` : `colour ${at + 1}`
  const label =
    unmatched.length > 0
      ? loose.length === 1
        ? 'nothing on hand matches'
        : `nothing matches ${unmatched.map(({ filament }, at) => name(filament, at)).join(', ')}`
      : loose.length === 1
        ? `${count} matching`
        : `matches for ${loose.length} colours`

  function pin(index: number, optionId: string) {
    setError(null)
    setPinning(`${index}:${optionId}`)
    startPin(async () => {
      const result = await pinFilament(requestId, index, optionId)
      setPinning(null)
      if (!result.ok) {
        setError(result.error)
        return
      }
      setOpen(false)
      router.refresh()
    })
  }

  const list = (index: number, entries: FilamentMatchView[]) => (
    <ul className="space-y-0.5">
      {entries.slice(0, SHOWN).map((match) => (
        <li key={match.id} className="flex items-center gap-2 rounded-md py-0.5">
          <Swatch color={match.colorHex} className="size-3.5" />
          <span className="min-w-0 flex-1">
            <span className="block truncate" title={match.label}>
              {match.label}
            </span>
            {(match.closeness || match.loadedOn) && (
              <span className="flex gap-1.5 text-xs">
                {match.closeness && (
                  <span className={CLOSENESS_TONE[match.closeness]}>{match.closeness}</span>
                )}
                {match.loadedOn && (
                  <span className="text-[var(--color-ink-faint)]">· {match.loadedOn}</span>
                )}
              </span>
            )}
          </span>
          {canPin && match.pinnable && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 shrink-0 px-2 text-xs"
              disabled={pending}
              aria-label={`Print it in ${match.label}`}
              onClick={() => pin(index, match.id)}
            >
              {pinning === `${index}:${match.id}` ? 'Using…' : 'Use'}
            </Button>
          )}
        </li>
      ))}
      {entries.length > SHOWN && (
        <li className="text-xs text-[var(--color-ink-faint)]">and {entries.length - SHOWN} more</li>
      )}
    </ul>
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          'inline-flex items-center gap-0.5 rounded-full px-1.5 py-px whitespace-nowrap ring-1 ring-inset hover:bg-[var(--color-surface-2)]',
          unmatched.length > 0
            ? 'bg-[color-mix(in_oklch,var(--color-warning)_14%,transparent)] text-[var(--color-ink)] ring-[color-mix(in_oklch,var(--color-warning)_60%,transparent)]'
            : 'text-[var(--color-ink-muted)] ring-[var(--color-border)]',
        )}
        aria-label={`Filaments this request auto-matches: ${label}`}
      >
        {label}
        <ChevronDown className="size-3" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-96 p-0 text-sm">
        <div className="max-h-[28rem] overflow-y-auto">
          {loose.map(({ filament, index }) => (
            <section
              key={index}
              className="border-b border-[var(--color-border)] px-3 py-2.5 last:border-b-0"
            >
              <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--color-ink-muted)]">
                <Swatch color={filament.colorHex} />
                {wishLabel(filament)}
                {filament.colorHex && (
                  <code className="text-[var(--color-ink-faint)]">{filament.colorHex}</code>
                )}
              </h3>
              {filament.matches!.length > 0 ? (
                list(index, filament.matches!)
              ) : filament.nearest && filament.nearest.length > 0 ? (
                <>
                  <p className="mb-1.5 text-xs text-[var(--color-ink-muted)]">
                    Nothing on hand is close enough to count as this colour. Nearest you have:
                  </p>
                  {list(index, filament.nearest)}
                </>
              ) : (
                <p className="text-xs text-[var(--color-ink-muted)]">
                  Nothing on hand is this material in a close enough colour. Load or buy one, or
                  loosen the request.
                </p>
              )}
            </section>
          ))}
        </div>
        {error && (
          <p
            role="alert"
            className="border-t border-[var(--color-border)] px-3 py-2 text-xs text-[var(--color-danger)]"
          >
            {error}
          </p>
        )}
        <p className="border-t border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2 text-xs text-[var(--color-ink-muted)]">
          Ranked by how alike the colours look. A match is the same material family (PLA Matte
          counts as PLA) in a colour close enough to call the same.
          {canPin && ' Use pins that spool to the request.'}
        </p>
      </PopoverContent>
    </Popover>
  )
}
