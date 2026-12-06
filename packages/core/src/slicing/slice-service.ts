import { eq, sql } from 'drizzle-orm'
import type { Database, HostSlicing, ProjectPlate } from '@pb/db'
import { schema } from '@pb/db'
import { fitsMachine, type SlicerCatalog } from './profiles'
import { canSlice } from './printer-fit'
import { sliceKey } from './slice-store'
import type { SlicedGcodeFacts } from './run-slicer'

/**
 * Print-time slices in the database: made for one printer, bound to one
 * request, done by the worker.
 */

export class SliceValidationError extends Error {}

const CATALOG_ID = 'current'

/** Replaces the catalogue the worker found; null when slicing is not set up. */
export async function publishSlicerCatalog(
  db: Database,
  catalog: SlicerCatalog | null,
): Promise<void> {
  if (!catalog) {
    await db.delete(schema.slicerCatalog).where(eq(schema.slicerCatalog.id, CATALOG_ID))
    return
  }
  await db
    .insert(schema.slicerCatalog)
    .values({ id: CATALOG_ID, data: catalog, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: schema.slicerCatalog.id,
      set: { data: catalog, updatedAt: new Date() },
    })
}

export async function getSlicerCatalog(db: Database): Promise<SlicerCatalog | null> {
  const [row] = await db
    .select({ data: schema.slicerCatalog.data })
    .from(schema.slicerCatalog)
    .where(eq(schema.slicerCatalog.id, CATALOG_ID))
    .limit(1)
  return (row?.data as SlicerCatalog | undefined) ?? null
}

/**
 * Checks a printer's slicing setup against the catalogue, so a typo or a
 * profile the slicer since dropped is caught on the Printers page and not on
 * the first print.
 */
export function validateHostSlicing(
  catalog: SlicerCatalog | null,
  slicing: HostSlicing,
): string | null {
  if (!catalog) return 'No slicer is set up on the worker. See docs/slicing.md.'
  if (!catalog.machines.some((machine) => machine.name === slicing.machine)) {
    return `The slicer has no machine profile called "${slicing.machine}".`
  }
  return (
    checkProfile(catalog, 'process', slicing.process, slicing.machine) ??
    checkProfile(catalog, 'filament', slicing.filament, slicing.machine)
  )
}

function checkProfile(
  catalog: SlicerCatalog,
  kind: 'process' | 'filament',
  name: string,
  machine: string,
): string | null {
  const list = kind === 'process' ? catalog.processes : catalog.filaments
  const profile = list.find((candidate) => candidate.name === name)
  if (!profile) return `The slicer has no ${kind} profile called "${name}".`
  if (!fitsMachine(profile, machine)) return `"${name}" is not made for ${machine}.`
  return null
}

/**
 * "Benchy (v2).3mf" → "Benchy_v2_1a2b3c4d.gcode", and plate 3 of it
 * "Benchy_v2_p3_1a2b3c4d.gcode": readable on a printer's screen, and unique.
 */
export function sliceRemoteName(
  sourceFilename: string,
  sliceId: string,
  plate: number | null = null,
): string {
  const base =
    (sourceFilename.split('/').pop() ?? '')
      .replace(/\.[^.]+$/, '')
      .replace(/[^\w.-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[_.]+|[_.]+$/g, '')
      .slice(0, 60) || 'print'
  const plateTag = plate != null ? `_p${plate}` : ''
  return `${base}${plateTag}_${sliceId.replace(/-/g, '').slice(0, 8)}.gcode`
}

export interface NewSlice {
  modelFileId: string
  requestId: string | null
  hostId: string
  /** Defaults to the printer's own. */
  process?: string | null
  filament?: string | null
  userId: string | null
}

/**
 * Records a slice to be made and binds the request to it, replacing any slice
 * it had. Returns the G-code keys of the slices it replaced, for the caller to
 * delete once this has committed.
 */
export async function createSlice(
  db: Database,
  input: NewSlice,
): Promise<{ id: string; replacedKeys: string[] }> {
  const [host] = await db
    .select()
    .from(schema.printHosts)
    .where(eq(schema.printHosts.id, input.hostId))
    .limit(1)
  if (!host) throw new SliceValidationError('That printer is no longer configured.')
  if (!host.slicing) throw new SliceValidationError(`${host.name} has no slicing set up.`)

  const slicing: HostSlicing = {
    machine: host.slicing.machine,
    process: input.process?.trim() || host.slicing.process,
    filament: input.filament?.trim() || host.slicing.filament,
  }
  const problem = validateHostSlicing(await getSlicerCatalog(db), slicing)
  if (problem) throw new SliceValidationError(problem)

  const [file] = await db
    .select({
      filename: schema.modelFiles.filename,
      extension: schema.modelFiles.extension,
      plates: schema.modelFiles.plates,
    })
    .from(schema.modelFiles)
    .where(eq(schema.modelFiles.id, input.modelFileId))
    .limit(1)
  if (!file) throw new SliceValidationError('That file is no longer in the library.')
  if (!canSlice(file.extension)) {
    throw new SliceValidationError('Only a 3MF, STL or OBJ can be sliced here.')
  }
  const plate = input.requestId ? await requestPlate(db, input.requestId) : null
  const plateIssue = plateProblem(file.plates, plate)
  if (plateIssue) throw new SliceValidationError(plateIssue)

  return db.transaction(async (tx) => {
    const id = crypto.randomUUID()
    const replaced = input.requestId
      ? await tx.execute<{ id: string; gcode_key: string | null }>(sql`
          DELETE FROM print_slices WHERE request_id = ${input.requestId}
          RETURNING id, gcode_key`)
      : { rows: [] }
    await tx.insert(schema.printSlices).values({
      id,
      modelFileId: input.modelFileId,
      requestId: input.requestId,
      hostId: host.id,
      plate,
      machineProfile: slicing.machine,
      processProfile: slicing.process,
      filamentProfile: slicing.filament,
      remoteName: sliceRemoteName(file.filename, id, plate),
      createdBy: input.userId,
    })
    if (input.requestId) {
      await tx.execute(sql`
        UPDATE print_requests SET slice_id = ${id}, updated_at = now()
        WHERE id = ${input.requestId}`)
    }
    return {
      id,
      replacedKeys: replaced.rows.map((row) => row.gcode_key).filter((key): key is string => !!key),
    }
  })
}

async function requestPlate(db: Database, requestId: string): Promise<number | null> {
  const rows = await db.execute<{ plate: number | null }>(sql`
    SELECT plate FROM print_requests WHERE id = ${requestId}`)
  return rows.rows[0]?.plate ?? null
}

/**
 * Why a plate of a project cannot be sliced, or null when it can. A project of
 * several plates is sliced a plate at a time, each for a request of its own;
 * slicing "the file" would quietly print plate 1 and nothing else. Plates not
 * read yet are checked again by the worker, which has the file.
 */
export function plateProblem(
  plates: readonly ProjectPlate[] | null,
  plate: number | null,
): string | null {
  if (!plates) return null
  if (plate == null) {
    return plates.length > 1
      ? `This 3MF has ${plates.length} plates. Split the request into one per plate first.`
      : null
  }
  return plates.some((candidate) => candidate.index === plate)
    ? null
    : `The 3MF no longer has a plate ${plate}.`
}

export type SliceRow = typeof schema.printSlices.$inferSelect

export async function getSlice(db: Database, sliceId: string): Promise<SliceRow | null> {
  const [row] = await db
    .select()
    .from(schema.printSlices)
    .where(eq(schema.printSlices.id, sliceId))
    .limit(1)
  return row ?? null
}

/**
 * Takes a queued slice for slicing. Null when it is gone or already taken, which
 * is how a job delivered twice does nothing the second time. A slice stuck in
 * `slicing` for longer than any slicer runs was a worker that died under it,
 * and is taken again.
 */
export async function claimSlice(
  db: Database,
  sliceId: string,
  staleAfterSec = 1800,
): Promise<SliceRow | null> {
  const rows = await db
    .update(schema.printSlices)
    .set({ status: 'slicing', startedAt: new Date() })
    .where(
      sql`${schema.printSlices.id} = ${sliceId}
          AND (${schema.printSlices.status} = 'queued'
               OR (${schema.printSlices.status} = 'slicing'
                   AND ${schema.printSlices.startedAt} < now() - make_interval(secs => ${staleAfterSec})))`,
    )
    .returning()
  return rows[0] ?? null
}

export async function completeSlice(
  db: Database,
  sliceId: string,
  result: { sizeBytes: number; facts: SlicedGcodeFacts },
): Promise<void> {
  await db
    .update(schema.printSlices)
    .set({
      status: 'done',
      gcodeKey: sliceKey(sliceId),
      sizeBytes: result.sizeBytes,
      estimatedMin: result.facts.estimatedMin,
      filamentG: result.facts.filamentG == null ? null : result.facts.filamentG.toFixed(2),
      printerModel: result.facts.printerModel,
      slicerVersion: result.facts.slicerVersion,
      error: null,
      finishedAt: new Date(),
    })
    .where(eq(schema.printSlices.id, sliceId))
  // The slicer's estimate fills a request's time only where nobody gave one.
  if (result.facts.estimatedMin != null) {
    await db.execute(sql`
      UPDATE print_requests SET estimated_min = ${result.facts.estimatedMin}, updated_at = now()
      WHERE slice_id = ${sliceId} AND estimated_min IS NULL`)
  }
}

export async function failSlice(db: Database, sliceId: string, error: string): Promise<void> {
  await db
    .update(schema.printSlices)
    .set({ status: 'failed', error: error.slice(0, 1000), finishedAt: new Date() })
    .where(eq(schema.printSlices.id, sliceId))
}

/**
 * The library file a printer job came from, when the job is a slice of ours:
 * printers report the name it was uploaded under, which is the slice's own.
 */
export async function sliceSourceByRemoteName(
  db: Database,
  printerFilename: string,
): Promise<{ modelFileId: string; requestId: string | null } | null> {
  const name = printerFilename.split('/').pop()?.trim()
  if (!name) return null
  const rows = await db.execute<{ model_file_id: string; request_id: string | null }>(sql`
    SELECT model_file_id, request_id FROM print_slices
    WHERE lower(remote_name) = lower(${name}) AND model_file_id IS NOT NULL
    LIMIT 1`)
  const row = rows.rows[0]
  return row ? { modelFileId: row.model_file_id, requestId: row.request_id } : null
}
