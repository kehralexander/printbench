'use client'

import { useState, useTransition } from 'react'
import { Plus, X } from 'lucide-react'
import type { Availability, AvailabilityException, WeeklyWindow } from '@pb/core'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { saveAvailability } from './plan-actions'

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const SHORT_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

/** "07:00–08:00, 17:00–23:00" per run of days with the same windows: "Mon–Fri 17:00–23:00 · Sat–Sun 09:00–23:00". */
export function describeAvailability(availability: Availability): string {
  if (availability.weekly.length === 0) return 'No weekly schedule'
  const perDay = DAYS.map((_, day) =>
    availability.weekly
      .filter((window) => window.day === day)
      .map((window) => `${hhmm(window.from)}–${hhmm(window.to)}`)
      .join(', '),
  )
  const runs: string[] = []
  let day = 0
  while (day < 7) {
    let last = day
    while (last + 1 < 7 && perDay[last + 1] === perDay[day]) last++
    if (perDay[day]) {
      const days = last === day ? SHORT_DAYS[day] : `${SHORT_DAYS[day]}–${SHORT_DAYS[last]}`
      runs.push(`${days} ${perDay[day]}`)
    }
    day = last + 1
  }
  return runs.join(' · ')
}

function hhmm(minutes: number): string {
  const h = Math.floor(minutes / 60) % 24
  const m = minutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function minutes(value: string): number {
  const [h, m] = value.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

/** An ISO instant as the browser's local "YYYY-MM-DDTHH:MM", for a datetime-local input. */
function toLocalInput(iso: string): string {
  const date = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fromLocalInput(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

/**
 * When someone is around to clear a bed: a week of windows, in the browser's
 * time zone, and one-off exceptions on top. An end at or before the start
 * runs past midnight, so "22:00–02:00" is a late night.
 */
export function AvailabilityEditor({
  value,
  onSaved,
  onCancel,
}: {
  value: Availability
  onSaved: (availability: Availability) => void
  onCancel: () => void
}) {
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const [weekly, setWeekly] = useState<WeeklyWindow[]>(value.weekly)
  const [exceptions, setExceptions] = useState<AvailabilityException[]>(value.exceptions)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  const setWindow = (index: number, patch: Partial<WeeklyWindow>) =>
    setWeekly((all) => all.map((window, i) => (i === index ? { ...window, ...patch } : window)))
  const setException = (index: number, patch: Partial<AvailabilityException>) =>
    setExceptions((all) => all.map((item, i) => (i === index ? { ...item, ...patch } : item)))

  /** Gives `to` days the windows `from` has. */
  const copyDay = (from: number, to: number[]) =>
    setWeekly((all) => [
      ...all.filter((window) => !to.includes(window.day)),
      ...to.flatMap((day) =>
        all.filter((window) => window.day === from).map((window) => ({ ...window, day })),
      ),
    ])

  function save() {
    setError(null)
    startTransition(async () => {
      // Exceptions that are over have nothing left to say.
      const current = exceptions.filter((exception) => Date.parse(exception.to) > Date.now())
      const result = await saveAvailability({ timeZone: browserZone, weekly, exceptions: current })
      if (!result.ok) {
        setError(result.error)
        return
      }
      onSaved(result.availability)
    })
  }

  return (
    <div className="space-y-5 text-sm">
      <section className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-medium">Every week</h3>
          <span className="text-xs text-[var(--color-ink-faint)]">
            Times in {browserZone}
            {value.timeZone !== browserZone && value.weekly.length > 0 && (
              <> (saved in {value.timeZone}; saving switches to yours)</>
            )}
          </span>
        </div>
        <p className="text-xs text-[var(--color-ink-muted)]">
          When someone can take a print off the bed and start the next. Leave the week empty to plan
          as if someone is always around.
        </p>
        <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-control)] border border-[var(--color-border)]">
          {DAYS.map((name, day) => {
            const windows = weekly
              .map((window, index) => ({ window, index }))
              .filter(({ window }) => window.day === day)
            return (
              <li key={name} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
                <span className="w-24 shrink-0 font-medium">{name}</span>
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  {windows.length === 0 && (
                    <span className="text-xs text-[var(--color-ink-faint)]">Not around</span>
                  )}
                  {windows.map(({ window, index }) => (
                    <span key={index} className="flex items-center gap-1">
                      <Input
                        type="time"
                        aria-label={`${name} from`}
                        className="h-8 w-[6.5rem] px-2"
                        value={hhmm(window.from)}
                        onChange={(event) =>
                          setWindow(index, { from: minutes(event.target.value) })
                        }
                      />
                      –
                      <Input
                        type="time"
                        aria-label={`${name} until`}
                        className="h-8 w-[6.5rem] px-2"
                        value={hhmm(window.to)}
                        onChange={(event) => setWindow(index, { to: minutes(event.target.value) })}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-label={`Remove ${name} ${hhmm(window.from)}–${hhmm(window.to)}`}
                        onClick={() => setWeekly((all) => all.filter((_, i) => i !== index))}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </span>
                  ))}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() =>
                      setWeekly((all) => [...all, { day, from: 18 * 60, to: 22 * 60 }])
                    }
                  >
                    <Plus className="size-3.5" /> Add
                  </Button>
                </div>
                {day === 0 && windows.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => copyDay(0, [1, 2, 3, 4])}
                  >
                    Copy to Tue–Fri
                  </Button>
                )}
                {day === 5 && windows.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => copyDay(5, [6])}
                  >
                    Copy to Sun
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      <section className="space-y-2">
        <h3 className="font-medium">Exceptions</h3>
        <p className="text-xs text-[var(--color-ink-muted)]">
          One-off changes that win over the week: away for a weekend, home on a workday.
        </p>
        {exceptions.length > 0 && (
          <ul className="space-y-2">
            {exceptions.map((exception, index) => (
              <li key={index} className="flex flex-wrap items-center gap-2">
                <div className="w-28">
                  <Select
                    aria-label="Around or away"
                    className="h-8 text-xs"
                    value={exception.available ? 'around' : 'away'}
                    onChange={(event) =>
                      setException(index, { available: event.target.value === 'around' })
                    }
                  >
                    <option value="away">Away</option>
                    <option value="around">Around</option>
                  </Select>
                </div>
                <Input
                  type="datetime-local"
                  aria-label="From"
                  className="h-8 w-auto px-2 text-xs"
                  value={exception.from ? toLocalInput(exception.from) : ''}
                  onChange={(event) =>
                    setException(index, { from: fromLocalInput(event.target.value) })
                  }
                />
                –
                <Input
                  type="datetime-local"
                  aria-label="Until"
                  className="h-8 w-auto px-2 text-xs"
                  value={exception.to ? toLocalInput(exception.to) : ''}
                  onChange={(event) =>
                    setException(index, { to: fromLocalInput(event.target.value) })
                  }
                />
                <Input
                  aria-label="Note"
                  placeholder="Note (optional)"
                  className="h-8 min-w-32 flex-1 px-2 text-xs"
                  value={exception.note ?? ''}
                  maxLength={100}
                  onChange={(event) => setException(index, { note: event.target.value })}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  aria-label="Remove exception"
                  onClick={() => setExceptions((all) => all.filter((_, i) => i !== index))}
                >
                  <X className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            // Defaults to tomorrow, all day: the usual "away tomorrow".
            const start = new Date()
            start.setDate(start.getDate() + 1)
            start.setHours(0, 0, 0, 0)
            const end = new Date(start)
            end.setDate(end.getDate() + 1)
            setExceptions((all) => [
              ...all,
              { from: start.toISOString(), to: end.toISOString(), available: false, note: null },
            ])
          }}
        >
          <Plus /> Add exception
        </Button>
      </section>

      {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        <Button onClick={save} disabled={pending}>
          {pending ? 'Saving…' : 'Save schedule'}
        </Button>
      </div>
    </div>
  )
}
