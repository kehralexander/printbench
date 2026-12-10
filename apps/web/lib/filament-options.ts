import {
  describeSpoolmanSpool,
  loadedFilament,
  printerSnapshots,
  listFilaments,
  listSpoolmanSpools,
  listSpools,
  spoolmanEnabled,
  type PrinterSlots,
} from '@pb/core'
import type { Database } from '@pb/db'

/** One pickable material and colour, as the queue's picker shows it. */
export interface FilamentOption {
  id: string
  label: string
  material: string
  colorName: string | null
  colorHex: string | null
  /** Set when the option is a Spoolman spool rather than a filament type. */
  spoolmanSpoolId?: number
  /** Set when the option is one of PrintBench's own spools. */
  spoolId?: string
  /** Picker group heading. */
  group: string
  /** Grams left, for a spool; absent for a filament type. */
  remainingG?: number | null
  /**
   * "in Kobra X slot 2" when the slot reports this very spool; "like Kobra X
   * slot 2" when it holds the same material and colour, which is all a
   * printer without spool tracking can tell.
   */
  loadedOn?: string | null
}

/**
 * The material-and-colour choices for a print request.
 *
 * With Spoolman configured these are its spools — the physical ones, since a
 * request for "the navy on the printer" means that spool — grouped by where
 * they are. Empty and archived spools are left out. Spoolman being down gives
 * an empty list, leaving the picker's free-text "Other…"; PrintBench's own
 * inventory is never offered in its place.
 *
 * Without Spoolman these are PrintBench's own filaments on hand, with two
 * brands of the same material and colour collapsed into one choice, since a
 * request names a look, not a supplier — and then the spools themselves, for
 * when it matters which one: a spool picked here is what a finished print
 * records its usage against, and what prices it.
 */
export async function filamentOptions(db: Database): Promise<FilamentOption[]> {
  if (spoolmanEnabled()) {
    const result = await listSpoolmanSpools()
    if (!result.ok) return []
    return result.spools
      .filter((spool) => !spool.archived && (spool.remainingG == null || spool.remainingG > 0))
      .map((spool) => ({
        id: `spoolman-${spool.id}`,
        label: [
          describeSpoolmanSpool(spool),
          `#${spool.id}`,
          spool.remainingG != null ? `${Math.round(spool.remainingG)} g` : null,
        ]
          .filter(Boolean)
          .join(' · '),
        material: spool.material ?? '',
        colorName: spool.filamentName,
        colorHex: spool.colorHex,
        spoolmanSpoolId: spool.id,
        group: spool.location ?? 'No location',
        remainingG: spool.remainingG,
      }))
      .sort((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label))
  }

  const seen = new Set<string>()
  const options: FilamentOption[] = []

  for (const filament of await listFilaments(db)) {
    if (filament.archived) continue
    const colorName = filament.colorName?.trim() || null
    const colorHex = filament.colorHex?.toLowerCase() || null
    const key = [filament.material.toLowerCase(), colorName?.toLowerCase(), colorHex].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    options.push({
      id: filament.id,
      label: [filament.material, colorName ?? filament.name].join(' · '),
      material: filament.material,
      colorName,
      colorHex,
      group: 'On hand',
    })
  }

  options.sort((a, b) => a.label.localeCompare(b.label))

  const spools = (await listSpools(db))
    .filter((spool) => !spool.archived && !spool.spoolArchived && spool.remainingG > 0)
    .map((spool) => ({
      id: `spool-${spool.id}`,
      label: [
        spool.filament.material,
        spool.filament.colorName?.trim() || spool.filament.name,
        spool.label,
        `${Math.round(spool.remainingG)} g`,
      ]
        .filter(Boolean)
        .join(' · '),
      material: spool.filament.material,
      colorName: spool.filament.colorName?.trim() || null,
      colorHex: spool.filament.colorHex?.toLowerCase() || null,
      spoolId: spool.id,
      group: 'Spools',
      remainingG: spool.remainingG,
    }))
    .sort((a, b) => a.label.localeCompare(b.label))

  return [...options, ...spools]
}

/**
 * The options, each marked with the printer slot it is loaded in.
 *
 * Asked the same way the queue asks whether a request is loaded: a Spoolman
 * spool by its id, anything else by material and a close colour. So the
 * picker's "on Kobra X" agrees with the queue row's once saved.
 */
export function withLoadedOn(
  options: FilamentOption[],
  printers: PrinterSlots[],
): FilamentOption[] {
  if (options.length === 0 || printers.length === 0) return options
  return options.map((option) => {
    const verdict = loadedFilament(
      {
        material: option.material || null,
        colorHex: option.colorHex,
        spoolmanSpoolId: option.spoolmanSpoolId ?? null,
      },
      printers,
    )
    if (!verdict?.loaded) return option
    const exact =
      option.spoolmanSpoolId != null && verdict.slot.spoolmanSpoolId === option.spoolmanSpoolId
    return {
      ...option,
      loadedOn: `${exact ? 'in' : 'like'} ${verdict.printerName} slot ${verdict.slot.index + 1}`,
    }
  })
}

/** What the watched printers have loaded, from the worker's last reading. */
export async function loadedSlots(db: Database): Promise<PrinterSlots[]> {
  return (await printerSnapshots(db))
    .filter((printer) => printer.fresh && printer.status?.slots)
    .map((printer) => ({ printerName: printer.name, slots: printer.status!.slots! }))
}
