import { createWriteStream } from 'node:fs'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { eq, sql } from 'drizzle-orm'
import { getDb, schema } from '@pb/db'
import {
  ProfileLibrary,
  PLATES_VERSION,
  checkSlicedFor,
  claimSlice,
  completeSlice,
  failSlice,
  getSliceStore,
  publishSlicerCatalog,
  plateProblem,
  readProjectFilaments,
  readProjectPlates,
  readSlicedGcode,
  runSlicer,
  sliceKey,
  slicerConfigFromEnv,
  type SlicerConfig,
} from '@pb/core'
import type { JOB, JobPayload } from '@pb/jobs'
import { loadFile } from './analyze'

/**
 * Slicing a queued 3MF for the printer it is about to go to.
 *
 * The slicer is an outside program (see docs/slicing.md); this job lays out
 * its inputs in a directory of their own, runs it, checks what came out and
 * files the G-code under DATA_DIR/sliced. Failures are recorded on the slice
 * and not thrown: a slicer that refused a file refuses it again, and a retry
 * would only make the person at the printer wait three times as long.
 */

/** A project larger than this is not an easy print, and is read whole into memory. */
const MAX_SOURCE_BYTES = 512 * 1024 * 1024
/** The ends of a G-code the slicer writes its summary into. */
const END_BYTES = 256 * 1024

let profiles: { dir: string; library: ProfileLibrary } | null = null

async function profileLibrary(config: SlicerConfig): Promise<ProfileLibrary> {
  if (profiles?.dir !== config.profilesDir) {
    profiles = { dir: config.profilesDir, library: await ProfileLibrary.load(config.profilesDir) }
  }
  return profiles.library
}

/**
 * Tells the web which profiles there are. Run at boot: with no slicer set up
 * the catalogue is cleared, and the web stops offering to slice.
 */
export async function publishCatalog(): Promise<void> {
  const config = slicerConfigFromEnv(process.env, os.tmpdir())
  if (!config) {
    await publishSlicerCatalog(getDb(), null)
    return
  }
  try {
    profiles = null
    const catalog = (await profileLibrary(config)).catalog()
    await publishSlicerCatalog(getDb(), catalog)
    console.log(
      `[slice] ${catalog.machines.length} machine, ${catalog.processes.length} process and ` +
        `${catalog.filaments.length} filament profiles from ${config.profilesDir}`,
    )
  } catch (error) {
    await publishSlicerCatalog(getDb(), null)
    console.warn(`[slice] slicer profiles unusable: ${message(error)}`)
  }
}

export async function handlePrintSlice(payload: JobPayload<typeof JOB.printSlice>): Promise<void> {
  const db = getDb()
  const config = slicerConfigFromEnv(process.env, os.tmpdir())
  const slice = await claimSlice(db, payload.sliceId)
  if (!slice) return
  if (!config) {
    await failSlice(db, slice.id, 'No slicer is set up on the worker. See docs/slicing.md.')
    return
  }

  const work = path.join(config.workDir, slice.id)
  try {
    const context = slice.modelFileId ? await loadFile(slice.modelFileId) : null
    if (!context) {
      await failSlice(db, slice.id, 'The file is no longer in the library.')
      return
    }
    if ((context.file.size ?? 0) > MAX_SOURCE_BYTES) {
      await failSlice(db, slice.id, 'The file is too large to slice at print time.')
      return
    }

    await rm(work, { recursive: true, force: true })
    await mkdir(path.join(work, 'out'), { recursive: true })

    const extension = context.file.extension.toLowerCase()
    const input = path.join(work, `model.${extension}`)
    await pipeline(
      await context.storage.createReadStream(context.relativePath),
      createWriteStream(input),
    )

    const library = await profileLibrary(config)
    const machine = library.resolve('machine', slice.machineProfile)
    const process_ = library.resolve('process', slice.processProfile)
    const filament = library.resolve('filament', slice.filamentProfile)

    const source = extension === '3mf' ? new Uint8Array(await readFile(input)) : null
    const project = source
      ? readProjectFilaments(source)
      : { colours: [null], count: 1, isProject: false }
    if (source) {
      // The plates as the file has them now, which the queue may not have read yet.
      const plates = readProjectPlates(source)
      await db
        .update(schema.modelFiles)
        .set({ plates, platesVersion: PLATES_VERSION })
        .where(eq(schema.modelFiles.id, context.file.id))
      const problem = plateProblem(plates, slice.plate)
      if (problem) {
        await failSlice(db, slice.id, problem)
        return
      }
    }
    const wished = await requestColours(slice.requestId)

    const machineFile = path.join(work, 'machine.json')
    const processFile = path.join(work, 'process.json')
    await writeFile(machineFile, JSON.stringify(machine))
    await writeFile(processFile, JSON.stringify(process_))
    // One filament file per tool, each in the colour asked for, else the designer's.
    const filamentFiles: string[] = []
    for (let tool = 0; tool < project.count; tool++) {
      const colour = wished.get(tool) ?? project.colours[tool] ?? null
      const file = path.join(work, `filament-${tool}.json`)
      await writeFile(
        file,
        JSON.stringify(colour ? { ...filament, filament_colour: [colour] } : filament),
      )
      filamentFiles.push(file)
    }

    const run = await runSlicer(
      config,
      {
        machineFile,
        processFile,
        filamentFiles,
        input,
        outputDir: path.join(work, 'out'),
        // A project keeps the plate it was laid out on; a loose mesh needs placing.
        arrange: !project.isProject,
        plate: slice.plate,
      },
      work,
    )
    if (!run.ok) {
      await failSlice(db, slice.id, run.error)
      return
    }

    const { head, tail } = await readEnds(run.gcodePath)
    const facts = readSlicedGcode(head, tail)
    const expected = typeof machine.printer_model === 'string' ? machine.printer_model : null
    const mismatch = checkSlicedFor(facts, expected)
    if (mismatch) {
      await failSlice(db, slice.id, mismatch)
      return
    }

    const sizeBytes = await getSliceStore().put(sliceKey(slice.id), run.gcodePath)
    await completeSlice(db, slice.id, { sizeBytes, facts })
    console.log(`[slice] ${slice.remoteName} for ${slice.machineProfile} done`)
  } catch (error) {
    await failSlice(db, slice.id, message(error))
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

/** The request's colour per tool, where it named one. */
async function requestColours(requestId: string | null): Promise<Map<number, string>> {
  if (!requestId) return new Map()
  const rows = await getDb().execute<{ tool: number | null; color_hex: string | null }>(sql`
    SELECT tool, color_hex FROM print_request_filaments
    WHERE request_id = ${requestId} AND color_hex IS NOT NULL
    ORDER BY position`)
  const colours = new Map<number, string>()
  rows.rows.forEach((row, index) => {
    // A wish made before there was a file has no tool; it is for the first one.
    const tool = row.tool ?? index
    if (row.color_hex && /^#[0-9a-f]{6}$/i.test(row.color_hex) && !colours.has(tool)) {
      colours.set(tool, row.color_hex.toUpperCase())
    }
  })
  return colours
}

async function readEnds(file: string): Promise<{ head: string; tail: string }> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const head = Buffer.alloc(Math.min(END_BYTES, size))
    await handle.read(head, 0, head.length, 0)
    const tailLength = Math.min(END_BYTES, Math.max(size - head.length, 0))
    const tail = Buffer.alloc(tailLength)
    if (tailLength > 0) await handle.read(tail, 0, tailLength, size - tailLength)
    return { head: head.toString('utf8'), tail: tail.toString('utf8') }
  } finally {
    await handle.close()
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
