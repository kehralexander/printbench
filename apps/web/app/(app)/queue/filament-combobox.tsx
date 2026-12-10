'use client'

import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { AlertTriangle, Check, ChevronDown, Printer, Search } from 'lucide-react'
import {
  COLOUR_SYNONYMS,
  closestFilaments,
  colourWord,
  type Closeness,
  matchingFilaments,
  pickNotes,
  sameMaterialFamily,
  type MatchableFilament,
  type PickNote,
} from '@pb/core/requests'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Swatch } from '@/components/ui/swatch'
import { cn } from '@/lib/cn'
import type { FilamentOption } from '@/lib/filament-options'

/** The choices that are not a filament: no preference, and typing one in. */
export const ANY = ''
export const CUSTOM = '__custom'

/** What a pick is judged against: what the file was sliced in, and grams to come. */
export interface PickContext {
  sliced?: MatchableFilament | null
  /** The colour the requester asked for: spools are ranked against it at the top. */
  requested?: MatchableFilament | null
  needG?: number | null
}

/** Everything a search term can hit: the label, its parts, and its colour in words. */
function haystack(option: FilamentOption): string {
  return [
    option.label,
    option.material,
    option.colorName,
    option.group,
    colourWord(option.colorHex),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function matchesQuery(text: string, query: string): boolean {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => text.includes(term) || text.includes(COLOUR_SYNONYMS[term] ?? '\0'))
}

/** One note as a chip: problems loud, good news quiet. */
export function NoteChip({ note, className }: { note: PickNote; className?: string }) {
  const base =
    'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[11px] font-medium'
  if (note.kind === 'loaded') {
    return (
      <span
        className={cn(
          base,
          'bg-[color-mix(in_oklch,var(--color-success)_14%,transparent)] text-[var(--color-success)]',
          className,
        )}
      >
        <Printer className="size-3" />
        {note.where}
      </span>
    )
  }
  return (
    <span
      className={cn(
        base,
        note.kind === 'short'
          ? 'bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
          : 'bg-[color-mix(in_oklch,var(--color-warning)_18%,transparent)] text-[var(--color-ink)]',
        className,
      )}
    >
      <AlertTriangle className="size-3" />
      {noteText(note)}
    </span>
  )
}

export function noteText(note: PickNote): string {
  switch (note.kind) {
    case 'material':
      return `sliced for ${note.sliced}`
    case 'short':
      return `${note.haveG} g left, needs ${note.needG} g`
    case 'loaded':
      return note.where
  }
}

interface Item {
  id: string
  option: FilamentOption | null
}

/** A run of the list under one heading; the heading is null when there is only one. */
interface Section {
  key: 'closest' | 'fits' | 'other' | 'all'
  title: string | null
  /** Said under the heading when nothing is in it. */
  empty?: string
  options: FilamentOption[]
  groups?: string[]
  /** For the closest section: how near each looks to the requested colour. */
  near?: Map<string, Closeness>
}

/**
 * The filament picker: a searchable list with each choice's colour, and what
 * picking it would mean for this print — loaded already, sliced for another
 * material, or too little left on the spool.
 *
 * A listbox rather than the native select the rest of the forms use: an
 * inventory runs to dozens of spools, a native select cannot be searched
 * past its first letter, and it cannot draw a colour or a warning beside an
 * option. Those are the three things this choice needs.
 *
 * Search matches every word against the label, material, location and the
 * colour in words, so "blue petg" finds "PETG · Navy".
 */
export function FilamentCombobox({
  id,
  value,
  onChange,
  options,
  candidates,
  context,
}: {
  id?: string
  /** An option id, `ANY` or `CUSTOM`. */
  value: string
  onChange: (value: string) => void
  options: FilamentOption[]
  /** What a filament-type choice (no spool) is matched against, to say how many it would match. */
  candidates: FilamentOption[]
  context: PickContext
}) {
  const fallbackId = useId()
  const listId = `${id ?? fallbackId}-list`
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLUListElement>(null)

  const selected = options.find((option) => option.id === value) ?? null
  const notesFor = (option: FilamentOption) => pickNotes(option, context)

  /*
   * With a file, the list splits in two: what prints with its slice, then
   * everything else. Picking across that line means re-slicing, so it should
   * take a deliberate scroll, not a slip. Without a file there is no line to
   * draw, and the list is grouped only by where things are.
   */
  const spoolsOnHand = candidates.some(
    (candidate) => candidate.spoolId != null || candidate.spoolmanSpoolId != null,
  )
  const sliced = context.sliced?.material ?? null
  const hits = options.filter((option) => matchesQuery(haystack(option), query))
  const sections: Section[] = sliced
    ? [
        {
          key: 'fits',
          title: `Sliced material · ${sliced}`,
          empty: `Nothing on hand prints as ${sliced}.`,
          options: hits.filter((option) => sameMaterialFamily(sliced, option.material)),
        },
        {
          key: 'other',
          title: 'Other materials · needs a re-slice',
          options: hits.filter((option) => !sameMaterialFamily(sliced, option.material)),
        },
      ]
    : [{ key: 'all', title: null, options: hits }]
  for (const section of sections) {
    section.groups = [...new Set(section.options.map((option) => option.group))]
  }
  /*
   * A requested colour puts the nearest spools first, ranked by how alike
   * they look, so matching "#1b2a4a" to a spool is a glance rather than a
   * judgement. Only while not searching: a search is its own ranking.
   */
  const requested = context.requested?.colorHex ? context.requested : null
  const closest =
    requested && !query ? closestFilaments(requested, spoolsOnHand ? candidates : options, 5) : []
  if (closest.length > 0) {
    sections.unshift({
      key: 'closest',
      title: 'Closest to requested',
      options: closest.map((near) => near.candidate),
      // One flat list in rank order (the empty group means every option); locations would break the ranking up.
      groups: [''],
      near: new Map(closest.map((near) => [near.candidate.id, near.closeness])),
    })
  }

  // In the order they are drawn, section by section and group by group, so
  // arrow keys walk the list as seen.
  const items: Item[] = [
    ...(query ? [] : [{ id: ANY, option: null }]),
    ...sections.flatMap((section) =>
      section.groups!.flatMap((group) =>
        section.options
          .filter((option) => !group || option.group === group)
          .map((option) => ({ id: option.id, option })),
      ),
    ),
    { id: CUSTOM, option: null },
  ]

  function choose(next: string) {
    onChange(next)
    setOpen(false)
    setQuery('')
  }

  function move(delta: number) {
    const next = Math.max(0, Math.min(items.length - 1, active + delta))
    setActive(next)
    listRef.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: 'nearest' })
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const item = items[active]
      if (item) choose(item.id)
    }
  }

  const selectedNotes = selected ? notesFor(selected) : []

  const row = (item: Item, index: number, inOther = false, near?: Closeness) => {
    const option = item.option
    // Under "Other materials" the heading already says so; keep the chip for what it does not.
    const notes = option
      ? notesFor(option).filter((note) => !(inOther && note.kind === 'material'))
      : []
    // A filament type (no spool) is itself a loose choice: say what it covers.
    const covers =
      option && spoolsOnHand && option.spoolId == null && option.spoolmanSpoolId == null
        ? matchingFilaments(option, candidates).length
        : null
    return (
      <li
        key={item.id || 'any'}
        id={`${listId}-${index}`}
        data-index={index}
        role="option"
        aria-selected={item.id === value}
        onMouseEnter={() => setActive(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => choose(item.id)}
        className={cn(
          'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5',
          index === active && 'bg-[var(--color-surface-2)]',
        )}
      >
        {option ? (
          <Swatch color={option.colorHex} className="size-3.5" />
        ) : (
          <span className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate">
            {option ? option.label : item.id === ANY ? 'Any — no preference' : 'Other…'}
          </span>
          {near && (
            <span
              className={cn(
                'block text-xs',
                near === 'very close'
                  ? 'text-[var(--color-success)]'
                  : near === 'close'
                    ? 'text-[var(--color-ink-muted)]'
                    : 'text-[var(--color-danger)]',
              )}
            >
              {near}
            </span>
          )}
          {item.id === CUSTOM && (
            <span className="block text-xs text-[var(--color-ink-faint)]">
              Type a material and colour; it is matched against what is on hand
            </span>
          )}
          {covers != null && (
            <span className="block text-xs text-[var(--color-ink-faint)]">
              {covers === 0
                ? 'no spool on hand matches'
                : `matches ${covers} spool${covers === 1 ? '' : 's'}`}
            </span>
          )}
        </span>
        {notes.slice(0, 2).map((note) => (
          <NoteChip key={note.kind} note={note} />
        ))}
        {item.id === value && <Check className="size-4 shrink-0 text-[var(--color-accent)]" />}
      </li>
    )
  }

  let index = 0
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next)
          setActive(
            Math.max(
              0,
              items.findIndex((item) => item.id === value),
            ),
          )
        else setQuery('')
      }}
    >
      <PopoverTrigger
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        className={cn(
          'flex h-10 w-full items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-border)]',
          'bg-[var(--color-surface)] px-3 text-left text-sm text-[var(--color-ink)]',
          'transition-colors focus:border-[var(--color-accent)] focus:outline-none',
          selectedNotes.some((note) => note.kind !== 'loaded') &&
            'border-[color-mix(in_oklch,var(--color-warning)_70%,transparent)]',
        )}
      >
        {selected && <Swatch color={selected.colorHex} className="size-3.5" />}
        <span className="min-w-0 flex-1 truncate">
          {selected ? selected.label : value === CUSTOM ? 'Other…' : 'Any — no preference'}
        </span>
        {selectedNotes[0] && <NoteChip note={selectedNotes[0]} />}
        <ChevronDown aria-hidden className="size-4 shrink-0 text-[var(--color-ink-faint)]" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[var(--radix-popover-trigger-width)] min-w-80 p-0 text-sm"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).querySelector('input')?.focus()
        }}
      >
        <div className="flex items-center gap-2 border-b border-[var(--color-border)] px-3">
          <Search aria-hidden className="size-4 text-[var(--color-ink-faint)]" />
          <input
            role="searchbox"
            aria-label="Search filaments"
            aria-controls={listId}
            aria-activedescendant={`${listId}-${active}`}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActive(0)
            }}
            onKeyDown={onKeyDown}
            placeholder="Search material, colour, location…"
            className="h-10 w-full bg-transparent text-sm outline-none placeholder:text-[var(--color-ink-faint)]"
          />
        </div>
        <ul ref={listRef} id={listId} role="listbox" className="max-h-80 overflow-y-auto p-1">
          {items[0]?.id === ANY && row(items[0], index++)}
          {sections.map((section) => (
            <li key={section.key} role="presentation">
              {section.title && (
                <div
                  className={cn(
                    'mt-1 flex items-center gap-1.5 border-t border-[var(--color-border)] px-2 pt-2.5 pb-0.5 text-xs font-semibold',
                    section.key === 'fits'
                      ? 'text-[var(--color-success)]'
                      : section.key === 'closest'
                        ? 'text-[var(--color-ink)]'
                        : 'text-[var(--color-ink-muted)]',
                  )}
                >
                  {section.key === 'closest' ? (
                    <Swatch color={requested?.colorHex} className="size-3.5" />
                  ) : section.key === 'fits' ? (
                    <Check className="size-3.5" />
                  ) : (
                    <AlertTriangle className="size-3.5" />
                  )}
                  {section.title}
                  <span className="font-normal text-[var(--color-ink-faint)]">
                    {section.options.length}
                  </span>
                </div>
              )}
              {section.options.length === 0 && section.empty && (
                <p className="px-2 py-1.5 text-xs text-[var(--color-ink-muted)]">{section.empty}</p>
              )}
              <ul role="presentation" className={cn(section.key === 'other' && 'opacity-75')}>
                {section.groups!.map((group) => (
                  <li key={group} role="presentation">
                    {group && (
                      <div className="px-2 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-[var(--color-ink-faint)] uppercase">
                        {group}
                      </div>
                    )}
                    <ul role="presentation">
                      {section.options
                        .filter((option) => !group || option.group === group)
                        .map((option) =>
                          row(
                            { id: option.id, option },
                            index++,
                            section.key === 'other',
                            section.near?.get(option.id),
                          ),
                        )}
                    </ul>
                  </li>
                ))}
              </ul>
            </li>
          ))}
          {query && items.length === 1 && (
            <li role="presentation" className="px-2 py-2 text-xs text-[var(--color-ink-muted)]">
              Nothing on hand matches “{query}”.
            </li>
          )}
          {row(items[items.length - 1]!, index++)}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
