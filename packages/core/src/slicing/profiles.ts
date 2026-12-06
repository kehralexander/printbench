import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * The slicer's own profiles, read from its `resources/profiles` folder.
 *
 * OrcaSlicer and its forks (Anycubic Slicer Next, Bambu Studio) keep one JSON
 * file per profile, under `<Vendor>/{machine,process,filament}/`. A profile
 * names its parent in `inherits`, and only the ones with `instantiation: true`
 * are offered to a user; the rest are building blocks.
 *
 * The CLI is handed a profile as a file, and a file whose `inherits` it cannot
 * follow is not an error to it: it slices with defaults instead, which for a
 * filament means PLA temperatures. So every profile is resolved here, parent
 * first, into one flat object before the slicer sees it.
 */

export type ProfileKind = 'machine' | 'process' | 'filament'

const KINDS: readonly ProfileKind[] = ['machine', 'process', 'filament']

export interface CatalogMachine {
  name: string
  vendor: string
  /** As the slicer writes it into G-code: "Anycubic Kobra X". */
  printerModel: string | null
  nozzleMm: number | null
  /** What the vendor pairs it with out of the box. */
  defaultProcess: string | null
  defaultFilament: string | null
}

export interface CatalogProcess {
  name: string
  vendor: string
  /** Machine profile names it is made for; empty is any. */
  compatible: string[]
  layerHeightMm: number | null
}

export interface CatalogFilament {
  name: string
  vendor: string
  compatible: string[]
  /** "PLA", "PETG", … */
  type: string | null
}

/** What the web offers on the Printers page and when slicing. */
export interface SlicerCatalog {
  machines: CatalogMachine[]
  processes: CatalogProcess[]
  filaments: CatalogFilament[]
  scannedAt: string
}

export class ProfileError extends Error {}

type Raw = Record<string, unknown>

interface Entry {
  vendor: string
  data: Raw
}

/** Bounds on what is read, so a stray folder of large JSON cannot stall a boot. */
const MAX_PROFILE_BYTES = 2 * 1024 * 1024
const MAX_DEPTH = 5
const MAX_INHERITS = 20

export class ProfileLibrary {
  /** By kind, then name; several vendors may share a base profile's name. */
  private readonly byName = new Map<ProfileKind, Map<string, Entry[]>>(
    KINDS.map((kind) => [kind, new Map()]),
  )

  /** Reads every profile under `dir`. Files that are not profiles are skipped. */
  static async load(dir: string): Promise<ProfileLibrary> {
    const library = new ProfileLibrary()
    const info = await stat(dir).catch(() => null)
    if (!info?.isDirectory()) throw new ProfileError(`No slicer profiles at ${dir}.`)
    await library.walk(dir, dir, 0)
    return library
  }

  /** Built from objects already in memory; for tests and for callers that have them. */
  static from(profiles: { vendor: string; data: Raw }[]): ProfileLibrary {
    const library = new ProfileLibrary()
    for (const profile of profiles) library.add(profile.vendor, profile.data)
    return library
  }

  private async walk(root: string, dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await this.walk(root, full, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
      const size = (await stat(full).catch(() => null))?.size ?? 0
      if (size === 0 || size > MAX_PROFILE_BYTES) continue
      let data: unknown
      try {
        data = JSON.parse(await readFile(full, 'utf8'))
      } catch {
        continue
      }
      // The vendor is the first folder below the root: "Anycubic/machine/…".
      const vendor = path.relative(root, full).split(path.sep)[0] ?? ''
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        this.add(vendor.endsWith('.json') ? '' : vendor, data as Raw)
      }
    }
  }

  private add(vendor: string, data: Raw): void {
    const kind = data.type
    const name = data.name
    if (typeof kind !== 'string' || typeof name !== 'string' || !name) return
    if (!(KINDS as readonly string[]).includes(kind)) return
    const names = this.byName.get(kind as ProfileKind)!
    const list = names.get(name) ?? []
    list.push({ vendor, data })
    names.set(name, list)
  }

  /** One profile with every parent folded in, child values winning. */
  resolve(kind: ProfileKind, name: string): Raw {
    const entry = this.find(kind, name, null)
    if (!entry) throw new ProfileError(`The slicer has no ${kind} profile called "${name}".`)
    return this.flatten(kind, entry, new Set())
  }

  private find(kind: ProfileKind, name: string, vendor: string | null): Entry | undefined {
    const list = this.byName.get(kind)!.get(name)
    if (!list) return undefined
    // A parent is looked for in its child's vendor first: every vendor has
    // its own "fdm_process_common", and they differ.
    return (
      (vendor != null ? list.find((candidate) => candidate.vendor === vendor) : undefined) ??
      list.find((candidate) => candidate.data.instantiation === 'true') ??
      list[0]
    )
  }

  private flatten(kind: ProfileKind, entry: Entry, seen: Set<string>): Raw {
    const name = entry.data.name as string
    if (seen.has(name) || seen.size > MAX_INHERITS) {
      throw new ProfileError(`The ${kind} profile "${name}" inherits from itself.`)
    }
    seen.add(name)
    const parentName = typeof entry.data.inherits === 'string' ? entry.data.inherits.trim() : ''
    let base: Raw = {}
    if (parentName) {
      const parent = this.find(kind, parentName, entry.vendor)
      if (!parent) {
        throw new ProfileError(
          `The ${kind} profile "${name}" builds on "${parentName}", which the slicer does not have.`,
        )
      }
      base = this.flatten(kind, parent, seen)
    }
    const flat: Raw = { ...base, ...entry.data }
    delete flat.inherits
    return flat
  }

  /** Every profile a user could pick, resolved enough to filter by machine. */
  catalog(now: Date = new Date()): SlicerCatalog {
    const machines: CatalogMachine[] = []
    const processes: CatalogProcess[] = []
    const filaments: CatalogFilament[] = []
    for (const kind of KINDS) {
      for (const [name, list] of this.byName.get(kind)!) {
        const entry = list.find((candidate) => candidate.data.instantiation === 'true')
        if (!entry) continue
        let flat: Raw
        try {
          flat = this.flatten(kind, entry, new Set())
        } catch {
          // A broken chain is the slicer's problem; leaving it out is ours.
          continue
        }
        if (kind === 'machine') {
          machines.push({
            name,
            vendor: entry.vendor,
            printerModel: text(flat.printer_model),
            nozzleMm: number(first(flat.nozzle_diameter)),
            defaultProcess: text(flat.default_print_profile),
            defaultFilament: text(first(flat.default_filament_profile)),
          })
        } else if (kind === 'process') {
          processes.push({
            name,
            vendor: entry.vendor,
            compatible: list_(flat.compatible_printers),
            layerHeightMm: number(flat.layer_height),
          })
        } else {
          filaments.push({
            name,
            vendor: entry.vendor,
            compatible: list_(flat.compatible_printers),
            type: text(first(flat.filament_type)),
          })
        }
      }
    }
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
    return {
      machines: machines.sort(byName),
      processes: processes.sort(byName),
      filaments: filaments.sort(byName),
      scannedAt: now.toISOString(),
    }
  }
}

/** Whether a process or filament profile may be used with a machine profile. */
export function fitsMachine(profile: { compatible: string[] }, machine: string): boolean {
  return profile.compatible.length === 0 || profile.compatible.includes(machine)
}

function first(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function number(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

function list_(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}
