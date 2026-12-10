import { eq, sql } from 'drizzle-orm'
import { customAlphabet } from 'nanoid'
import type { Database, ProjectPlate } from '@pb/db'
import { schema } from '@pb/db'
import { deletePrint, logPrint } from './print-service'
import { FilamentValidationError } from './filament-fields'
import type { PriceStatus } from './pricing'
import {
  FilamentRowError,
  cleanFilaments,
  mergeFilaments,
  totalGrams,
  type RequestFilament,
  type RequestFilamentInput,
} from './request-filaments'
import {
  isParsableSlicerFile,
  readGcodeMetadata,
  readGcodeWithTools,
  storedSlicerMeta,
} from './slicer-metadata-service'
import type { GcodeTool } from '../slicer/gcode-tools'
import { createStorageAdapter } from '../storage/factory'
import { resolveLibraryLocation } from './s3-connection-service'
import {
  MAX_BULK_REQUESTS,
  MAX_ESTIMATE_MIN,
  MAX_NAME,
  MAX_NOTES,
  MAX_QUANTITY,
  MAX_TITLE,
  REQUEST_PRIORITIES,
  REQUEST_STATUSES,
  type PrintRequestPriority,
  type PrintRequestStatus,
} from './request-lines'

/**
 * The print queue.
 *
 * People ask for prints in batches and in prose — "can you do the dragon, two
 * cable clips and something to hold the kitchen roll" — so the queue is built
 * around that rather than around the library. A request needs nothing but a
 * title; the link to a model is optional, added later if the file turns up.
 *
 * The queue is shared across the instance, unlike lists, which are private. A
 * request is addressed to whoever runs the printer, so a queue only its author
 * could see would be a note to self, not a request.
 */

/*
 * The pure half lives in request-lines.ts so client components can reach it
 * without dragging the database in, and is re-exported here so server callers
 * still have one import for the whole feature.
 */
export * from './request-lines'

/** Closed states. Drives the ordering and when `closed_at` is stamped. */
const CLOSED: readonly PrintRequestStatus[] = ['done', 'cancelled']

export interface RequestInput {
  title: string
  notes?: string | null
  requestedBy?: string | null
  requestedByUserId?: string | null
  modelId?: string | null
  modelFileId?: string | null
  quantity?: number | null
  priority?: PrintRequestPriority | null
  /**
   * The filaments it prints in. Empty is "any". When a G-code file is linked
   * these are merged with its tools: numbered and weighed by the file.
   */
  filaments?: RequestFilamentInput[] | null
  /**
   * Minutes for one print. `undefined` lets the queue suggest one from the
   * linked model; `null` is an explicit "no estimate".
   */
  estimatedMin?: number | null
  /**
   * Who pays. `undefined` links a customer whose name matches `requestedBy`
   * exactly (case aside); `null` links none.
   */
  customerId?: string | null
  /** A pricing tier key; null uses the customer's, then the instance default. */
  pricingTier?: string | null
  dueAt?: Date | null
}

export class RequestValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestValidationError'
  }
}

/** A request's print-time slice, as the queue shows it. */
export interface RequestSlice {
  id: string
  status: 'queued' | 'slicing' | 'done' | 'failed'
  hostId: string
  hostName: string
  error: string | null
  estimatedMin: number | null
  filamentG: number | null
  processProfile: string
  filamentProfile: string
}

export interface PrintRequest {
  id: string
  title: string
  notes: string | null
  requestedBy: string | null
  requestedByUserId: string | null

  modelId: string | null
  /** For linking onward: the model page addresses models by public id. */
  modelPublicId: string | null
  modelName: string | null
  /** Whichever of the model's files has a thumbnail, for the row's image. */
  thumbFileId: string | null
  modelFileId: string | null
  filename: string | null
  /** Of the chosen file, lower-case without the dot. */
  fileExtension: string | null
  /** The machine a chosen G-code was sliced for, as its own config says. */
  filePrinterModel: string | null
  /** The print-time slice of its file, while it has one for that file. */
  slice: RequestSlice | null
  /** The plate of a multi-plate project it prints, from 1; null is the whole file. */
  plate: number | null
  /**
   * The plates of its file when that is a slicer project, as last read; null
   * when not read yet or not a project.
   */
  filePlates: ProjectPlate[] | null
  /** True when the linked model has since gone missing from disk. */
  modelMissing: boolean

  quantity: number
  priority: PrintRequestPriority
  status: PrintRequestStatus
  /** Every filament it prints in, in tool order; empty for "any". */
  filaments: RequestFilament[]
  /** Minutes for one print; the whole request takes this times `quantity`. */
  estimatedMin: number | null
  /** Set while it is on the printer. */
  startedAt: Date | null
  /** Grams for one print across every filament, from the chosen G-code. */
  filamentG: number | null
  /** Prints finished towards `quantity`, counted from the printer. */
  printsDone: number
  /** The printer it is on, while a watched printer is printing it. */
  live: LivePrint | null
  /** A manual place in the queue, once someone has dragged it; lower first. */
  position: number | null
  /** The requester's status link, once one has been made. */
  shareToken: string | null

  pricingTier: string | null
  customerId: string | null
  customerName: string | null
  priceStatus: PriceStatus
  /** Frozen when quoted; what the requester is charged. */
  quotedPrice: number | null
  /** What it was expected to cost to make. Admin side only. */
  quotedCost: number | null
  quoteBreakdown: { label: string; amount: number }[] | null
  quotedAt: Date | null
  quoteExpiresAt: Date | null
  acceptedAt: Date | null
  declinedAt: Date | null
  priceManual: boolean
  /** Something the price depends on changed after it was quoted. */
  needsRequote: boolean
  invoiceId: string | null
  invoiceNumber: number | null
  /** Received so far, across every payment. */
  paid: number

  dueAt: Date | null
  closedAt: Date | null
  /** The print history entry this created when it was marked printed. */
  printRunId: string | null
  createdBy: string | null
  createdByName: string | null
  createdAt: Date
}

export interface LivePrint {
  printerName: string
  /** Null when the printer's last status is too old to trust. */
  progress: number | null
  remainingMin: number | null
  /** Seconds since the printer was read, by the database's clock; null when not live. */
  ageSec: number | null
  /** Paused on the printer, so nothing should count down. */
  paused: boolean
}

/** A printer status older than this is not "live" any more. */
const LIVE_STATUS_MAX_AGE = sql`interval '2 minutes'`

export interface QueueStats {
  waiting: number
  printing: number
  done: number
  cancelled: number
  /** Open requests whose due date has passed. */
  overdue: number
  /**
   * Printing time left in the open queue, in minutes: every waiting request's
   * estimate times its quantity, plus what remains of the ones printing.
   */
  remainingMin: number
  /** Open requests with no estimate, which `remainingMin` cannot include. */
  unestimated: number
}

/* ------------------------------------------------------------------ *
 * Validation
 * ------------------------------------------------------------------ */

function cleanTitle(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new RequestValidationError('A request needs a title.')
  return trimmed.slice(0, MAX_TITLE)
}

function cleanPriority(value: PrintRequestPriority | null | undefined): PrintRequestPriority {
  if (!value) return 'normal'
  if (!REQUEST_PRIORITIES.includes(value)) {
    throw new RequestValidationError('That is not a priority.')
  }
  return value
}

function cleanStatus(value: PrintRequestStatus): PrintRequestStatus {
  if (!REQUEST_STATUSES.includes(value)) {
    throw new RequestValidationError('That is not a status.')
  }
  return value
}

function cleanQuantity(value: number | null | undefined): number {
  if (value == null) return 1
  if (!Number.isFinite(value) || value < 1) {
    throw new RequestValidationError('Quantity must be at least 1.')
  }
  if (value > MAX_QUANTITY) {
    throw new RequestValidationError(`Quantity cannot be more than ${MAX_QUANTITY}.`)
  }
  return Math.trunc(value)
}

function cleanEstimate(value: number | null | undefined): number | null {
  if (value == null) return null
  if (!Number.isFinite(value) || value < 1 || value > MAX_ESTIMATE_MIN) {
    throw new RequestValidationError('The estimate must be between a minute and a month.')
  }
  return Math.round(value)
}

function trimTo(value: string | null | undefined, max: number): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed.slice(0, max) : null
}

/* ------------------------------------------------------------------ *
 * Linking to the library
 * ------------------------------------------------------------------ */

/**
 * The one model this title can only mean, or null.
 *
 * Deliberately an exact, case-insensitive name match and nothing cleverer. A
 * fuzzy match would attach "Dragon" to whichever of eleven dragons ranked
 * highest, and a wrong link is worse than no link — it sends someone to print
 * the wrong thing, and nobody re-checks a field that is already filled in.
 * Anything less certain than this is left to the picker.
 */
export async function findExactModelMatch(db: Database, title: string): Promise<string | null> {
  const trimmed = title.trim()
  if (trimmed.length === 0) return null

  const rows = await db.execute<{ id: string }>(sql`
    SELECT id FROM models
    WHERE missing_at IS NULL AND lower(name) = lower(${trimmed})
    LIMIT 2`)

  // Two matches means the name is ambiguous, so it is not an answer.
  return rows.rows.length === 1 ? rows.rows[0]!.id : null
}

/** Confirms a file belongs to the model it is being filed under. */
async function fileBelongsToModel(
  db: Database,
  modelId: string,
  modelFileId: string,
): Promise<boolean> {
  const rows = await db.execute<{ id: string }>(sql`
    SELECT id FROM model_files WHERE id = ${modelFileId} AND model_id = ${modelId} LIMIT 1`)
  return rows.rows.length > 0
}

export interface EstimateSuggestion {
  minutes: number
  /** Where it came from, so the form can say so instead of looking authoritative. */
  source: 'gcode' | 'history'
}

/**
 * A starting point for "how long will one print take", or null.
 *
 * The slicer knows best, so a G-code file wins: the chosen one, or the model's
 * only one when none was chosen. Several G-code files with none chosen are
 * different plates with different times, and picking one would be a guess.
 * Failing that, the median of earlier successful prints of the same file, then
 * of the model — only runs with a real duration count.
 *
 * Only ever a suggestion. Callers apply it to an empty estimate and never over
 * one somebody typed.
 */
export async function suggestEstimate(
  db: Database,
  modelId: string,
  modelFileId: string | null = null,
): Promise<EstimateSuggestion | null> {
  const plate = await readPlate(db, modelId, modelFileId)
  if (plate.durationMin != null) return { minutes: plate.durationMin, source: 'gcode' }
  return historyEstimate(db, modelId, modelFileId)
}

/** What the slicer wrote into the G-code a request points at. */
interface PlateFacts {
  durationMin: number | null
  /** Filament for one print, in grams, across every tool. */
  filamentG: number | null
  /**
   * The file's tools, when it is a G-code. Null when there is no G-code to
   * read, which is different from a G-code that names no filament (empty).
   */
  tools: GcodeTool[] | null
}

/**
 * Reads the request's G-code: the chosen file, or the model's only G-code
 * when none was chosen. Several with none chosen are different plates, and
 * picking one would be a guess.
 *
 * From the stored read when the job has made one. Until then the file itself
 * is read, and `scanTools` reads all of it to see which tools it really
 * changes to — for linking a file, once, never for a suggestion in a form.
 */
async function readPlate(
  db: Database,
  modelId: string,
  modelFileId: string | null,
  options: { scanTools?: boolean } = {},
): Promise<PlateFacts> {
  const files = await db
    .select({
      id: schema.modelFiles.id,
      filename: schema.modelFiles.filename,
      extension: schema.modelFiles.extension,
      size: schema.modelFiles.size,
      missingAt: schema.modelFiles.missingAt,
      slicerMeta: schema.modelFiles.slicerMeta,
      slicerMetaVersion: schema.modelFiles.slicerMetaVersion,
      model: schema.models,
      library: schema.libraries,
    })
    .from(schema.modelFiles)
    .innerJoin(schema.models, eq(schema.models.id, schema.modelFiles.modelId))
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(eq(schema.modelFiles.modelId, modelId))

  const gcodes = files.filter((file) => !file.missingAt && isParsableSlicerFile(file.extension))
  const gcode = modelFileId
    ? gcodes.find((file) => file.id === modelFileId)
    : gcodes.length === 1
      ? gcodes[0]
      : undefined
  if (!gcode) return { durationMin: null, filamentG: null, tools: null }

  const metadata = storedSlicerMeta(gcode) ?? (await readPlateFile(db, gcode, options.scanTools))
  const minutes = metadata.durationMin
  const tools = (metadata.filaments ?? []).map((tool) => ({
    ...tool,
    grams: tool.grams != null && tool.grams < 100_000 ? Math.round(tool.grams * 100) / 100 : null,
  }))
  // A file that gives grams but names no filament is still one tool's worth.
  if (tools.length === 0 && metadata.filamentUsedG != null && metadata.filamentUsedG < 100_000) {
    tools.push({
      tool: 0,
      material: null,
      colorHex: null,
      grams: Math.round(metadata.filamentUsedG * 100) / 100,
      used: true,
    })
  }
  const grams = metadata.filamentUsedG ?? totalGrams(tools.filter((tool) => tool.used))
  return {
    durationMin:
      minutes != null && minutes >= 1 && minutes <= MAX_ESTIMATE_MIN ? Math.round(minutes) : null,
    filamentG: grams != null && grams > 0 && grams < 100_000 ? Math.ceil(grams) : null,
    tools,
  }
}

async function readPlateFile(
  db: Database,
  gcode: {
    filename: string
    size: number | null
    model: typeof schema.models.$inferSelect
    library: typeof schema.libraries.$inferSelect
  },
  scanTools = false,
) {
  const relativePath = gcode.model.isFileModel
    ? gcode.model.path
    : `${gcode.model.path}/${gcode.filename}`
  const storage = createStorageAdapter(await resolveLibraryLocation(db, gcode.library))
  return scanTools
    ? await readGcodeWithTools(storage, relativePath, gcode.size)
    : await readGcodeMetadata(storage, relativePath, gcode.size)
}

/** Grams of filament the slicer says one print of this file takes, or null. */
export async function plateFilamentG(
  db: Database,
  modelId: string,
  modelFileId: string | null,
): Promise<number | null> {
  try {
    return (await readPlate(db, modelId, modelFileId)).filamentG
  } catch {
    return null
  }
}

/**
 * The filaments of the file a request would print, for a form to fill its
 * rows from. Without a stored read this reads the whole file, so only on
 * choosing one.
 */
export async function plateFilaments(
  db: Database,
  modelId: string,
  modelFileId: string | null,
): Promise<{ tools: GcodeTool[] | null; durationMin: number | null }> {
  try {
    const plate = await readPlate(db, modelId, modelFileId, { scanTools: true })
    return { tools: plate.tools, durationMin: plate.durationMin }
  } catch {
    return { tools: null, durationMin: null }
  }
}

/** The median duration of earlier successful prints: the same file first, then the model. */
async function historyEstimate(
  db: Database,
  modelId: string,
  modelFileId: string | null,
): Promise<EstimateSuggestion | null> {
  const history = await db.execute<{ same_file: number | null; model: number | null }>(sql`
    SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_min)
             FILTER (WHERE ${modelFileId}::uuid IS NOT NULL AND model_file_id = ${modelFileId}::uuid)
             AS same_file,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_min) AS model
    FROM print_runs
    WHERE model_id = ${modelId} AND status = 'success' AND duration_min > 0`)
  const median = history.rows[0]?.same_file ?? history.rows[0]?.model
  if (median != null && Number(median) >= 1) {
    return { minutes: Math.min(Math.round(Number(median)), MAX_ESTIMATE_MIN), source: 'history' }
  }
  return null
}

/**
 * The plate facts and a suggested estimate in one pass, swallowing failures:
 * neither is ever worth failing a write over.
 */
async function quietFacts(
  db: Database,
  modelId: string | null,
  modelFileId: string | null,
): Promise<{ estimatedMin: number | null; tools: GcodeTool[] | null }> {
  if (!modelId) return { estimatedMin: null, tools: null }
  try {
    const plate = await readPlate(db, modelId, modelFileId, { scanTools: true })
    const estimatedMin =
      plate.durationMin ?? (await historyEstimate(db, modelId, modelFileId))?.minutes ?? null
    return { estimatedMin, tools: plate.tools }
  } catch (error) {
    console.warn(`[queue] could not read details for model ${modelId}: ${String(error)}`)
    return { estimatedMin: null, tools: null }
  }
}

function filamentRows(input: RequestFilamentInput[] | null | undefined): RequestFilament[] {
  try {
    return cleanFilaments(input)
  } catch (error) {
    if (error instanceof FilamentRowError) throw new RequestValidationError(error.message)
    throw error
  }
}

/** Swaps a request's filament rows for these, in order. */
async function writeFilaments(
  db: Pick<Database, 'execute'>,
  requestId: string,
  rows: RequestFilament[],
): Promise<void> {
  await db.execute(sql`DELETE FROM print_request_filaments WHERE request_id = ${requestId}`)
  for (const [position, row] of rows.entries()) {
    await db.execute(sql`
      INSERT INTO print_request_filaments
        (request_id, position, tool, material, color_hex, color_name, spoolman_spool_id, spool_id, grams)
      VALUES (${requestId}, ${position}, ${row.tool}, ${row.material}, ${row.colorHex},
              ${row.colorName}, ${row.spoolmanSpoolId}, ${row.spoolId}::uuid, ${row.grams})`)
  }
}

async function readFilaments(
  db: Pick<Database, 'execute'>,
  requestId: string,
): Promise<RequestFilament[]> {
  const rows = await db.execute<{
    tool: number | null
    material: string | null
    color_hex: string | null
    color_name: string | null
    spoolman_spool_id: number | null
    spool_id: string | null
    grams: string | null
  }>(sql`
    SELECT tool, material, color_hex, color_name, spoolman_spool_id, spool_id, grams
    FROM print_request_filaments WHERE request_id = ${requestId}
    ORDER BY position, tool NULLS LAST`)
  return rows.rows.map((row) => ({
    tool: row.tool,
    material: row.material,
    colorHex: row.color_hex,
    colorName: row.color_name,
    spoolmanSpoolId: row.spoolman_spool_id,
    spoolId: row.spool_id,
    grams: row.grams == null ? null : Number(row.grams),
  }))
}

/** The customer whose name this is, exactly but for case, or null. */
async function customerNamed(db: Database, name: string | null): Promise<string | null> {
  if (!name) return null
  const rows = await db.execute<{ id: string }>(sql`
    SELECT id FROM customers WHERE lower(name) = lower(${name}) LIMIT 1`)
  return rows.rows[0]?.id ?? null
}

function cleanTier(value: string | null | undefined): string | null {
  const key = value?.trim()
  if (!key) return null
  if (!/^[a-z0-9-]{1,60}$/.test(key))
    throw new RequestValidationError('That is not a pricing tier.')
  return key
}

function cleanCustomerId(value: string | null | undefined): string | null {
  if (!value) return null
  if (!/^[0-9a-f-]{36}$/i.test(value)) throw new RequestValidationError('That is not a customer.')
  return value
}

/* ------------------------------------------------------------------ *
 * Writes
 * ------------------------------------------------------------------ */

export async function createRequest(
  db: Database,
  input: RequestInput,
  createdBy: string | null,
): Promise<{ id: string; autoLinked: boolean }> {
  const title = cleanTitle(input.title)

  /*
   * Only reach for a match when the caller has not supplied one. Coming from
   * the model page the link is already known, and searching for it again could
   * only ever disagree with the model the user was looking at.
   */
  let modelId = input.modelId ?? null
  let autoLinked = false
  if (modelId == null) {
    modelId = await findExactModelMatch(db, title)
    autoLinked = modelId != null
  }

  const modelFileId = input.modelFileId ?? null
  if (modelFileId && (!modelId || !(await fileBelongsToModel(db, modelId, modelFileId)))) {
    throw new RequestValidationError('That file does not belong to the linked model.')
  }

  const facts = await quietFacts(db, modelId, modelFileId)
  const estimatedMin =
    input.estimatedMin === undefined ? facts.estimatedMin : cleanEstimate(input.estimatedMin)
  const wished = filamentRows(input.filaments)
  const filaments = facts.tools ? mergeFilaments(wished, facts.tools) : wished
  const requestedBy = trimTo(input.requestedBy, MAX_NAME)
  const customerId =
    input.customerId === undefined
      ? await customerNamed(db, requestedBy)
      : cleanCustomerId(input.customerId)

  const id = await db.transaction(async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      INSERT INTO print_requests
        (title, notes, requested_by, requested_by_user_id, model_id, model_file_id,
         quantity, priority, estimated_min, customer_id, pricing_tier, due_at, created_by)
      VALUES (${title}, ${trimTo(input.notes, MAX_NOTES)}, ${requestedBy},
              ${input.requestedByUserId ?? null}, ${modelId}, ${modelFileId},
              ${cleanQuantity(input.quantity)},
              ${cleanPriority(input.priority)}::print_request_priority,
              ${estimatedMin}, ${customerId}, ${cleanTier(input.pricingTier)},
              ${input.dueAt ?? null}, ${createdBy})
      RETURNING id`)
    const id = rows.rows[0]!.id
    await writeFilaments(tx, id, filaments)
    return id
  })

  return { id, autoLinked }
}

/**
 * Creates a batch in one go, which is the case this feature exists for.
 *
 * Each row is inserted on its own rather than as one multi-row statement:
 * every title needs its own auto-link lookup anyway, and one bad line should
 * not cost the person the other nine.
 */
export async function createRequests(
  db: Database,
  inputs: RequestInput[],
  createdBy: string | null,
): Promise<{ created: number; autoLinked: number; failed: { title: string; error: string }[] }> {
  if (inputs.length === 0) throw new RequestValidationError('Nothing to add.')
  if (inputs.length > MAX_BULK_REQUESTS) {
    throw new RequestValidationError(`Add at most ${MAX_BULK_REQUESTS} requests at a time.`)
  }

  let created = 0
  let autoLinked = 0
  const failed: { title: string; error: string }[] = []

  for (const input of inputs) {
    try {
      const result = await createRequest(db, input, createdBy)
      created += 1
      if (result.autoLinked) autoLinked += 1
    } catch (error) {
      failed.push({
        title: input.title,
        error: error instanceof RequestValidationError ? error.message : 'Could not add this one.',
      })
    }
  }

  return { created, autoLinked, failed }
}

/**
 * A partial edit. Every field is optional and `undefined` means "leave alone",
 * which is what lets a caller change one thing without restating the rest —
 * and is why `null` has to stay meaningful as "clear this".
 */
export type RequestPatch = Partial<
  Pick<
    RequestInput,
    | 'title'
    | 'notes'
    | 'requestedBy'
    | 'quantity'
    | 'priority'
    | 'filaments'
    | 'estimatedMin'
    | 'customerId'
    | 'pricingTier'
    | 'dueAt'
  >
>

export async function updateRequest(
  db: Database,
  requestId: string,
  patch: RequestPatch,
): Promise<void> {
  const sets: ReturnType<typeof sql>[] = []

  const current = (
    await db.execute<{ quantity: number; pricing_tier: string | null; price_status: PriceStatus }>(
      sql`SELECT quantity, pricing_tier, price_status FROM print_requests WHERE id = ${requestId}`,
    )
  ).rows[0]
  if (!current) throw new RequestValidationError('That request is no longer in the queue.')
  /** What the quote was worked out from has changed under it. */
  let requote = false

  if (patch.title !== undefined) sets.push(sql`title = ${cleanTitle(patch.title)}`)
  if (patch.notes !== undefined) sets.push(sql`notes = ${trimTo(patch.notes, MAX_NOTES)}`)
  if (patch.requestedBy !== undefined) {
    sets.push(sql`requested_by = ${trimTo(patch.requestedBy, MAX_NAME)}`)
  }
  if (patch.quantity !== undefined) {
    const quantity = cleanQuantity(patch.quantity)
    if (quantity !== current.quantity) requote = true
    sets.push(sql`quantity = ${quantity}`)
  }
  if (patch.priority !== undefined) {
    sets.push(sql`priority = ${cleanPriority(patch.priority)}::print_request_priority`)
  }
  if (patch.estimatedMin !== undefined) {
    sets.push(sql`estimated_min = ${cleanEstimate(patch.estimatedMin)}`)
  }
  if (patch.customerId !== undefined) {
    sets.push(sql`customer_id = ${cleanCustomerId(patch.customerId)}`)
  }
  if (patch.pricingTier !== undefined) {
    const tier = cleanTier(patch.pricingTier)
    if (tier !== current.pricing_tier) requote = true
    sets.push(sql`pricing_tier = ${tier}`)
  }
  if (patch.dueAt !== undefined) sets.push(sql`due_at = ${patch.dueAt ?? null}`)

  let filaments: RequestFilament[] | null = null
  if (patch.filaments !== undefined) {
    filaments = filamentRows(patch.filaments)
    if (!sameFilaments(filaments, await readFilaments(db, requestId))) requote = true
    else filaments = null
  }

  // Nothing to change is not an error — it is a form submitted untouched.
  if (sets.length === 0 && filaments === null) return

  if (requote) sets.push(REQUOTE)
  sets.push(sql`updated_at = now()`)
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      UPDATE print_requests SET ${sql.join(sets, sql`, `)} WHERE id = ${requestId}`)
    if (filaments) await writeFilaments(tx, requestId, filaments)
  })
}

/** The spool to print one filament row in, as the inventory describes it. */
export interface FilamentPick {
  material: string | null
  colorName: string | null
  colorHex: string | null
  spoolId?: string | null
  spoolmanSpoolId?: number | null
}

/**
 * Settles one loose row ("PLA, about this blue") on a particular spool,
 * keeping the row's tool and grams: the file still decides those. Goes
 * through `updateRequest`, so a quote that priced the loose wish is flagged
 * for quoting again like any other edit.
 */
export async function pinRequestFilament(
  db: Database,
  requestId: string,
  index: number,
  pick: FilamentPick,
): Promise<void> {
  if (pick.spoolId == null && pick.spoolmanSpoolId == null) {
    throw new RequestValidationError('Pick a spool to print it in.')
  }
  const rows = await readFilaments(db, requestId)
  const row = Number.isInteger(index) ? rows[index] : undefined
  if (!row) throw new RequestValidationError('That filament is no longer on the request.')
  rows[index] = {
    ...row,
    material: pick.material,
    colorName: pick.colorName,
    colorHex: pick.colorHex,
    spoolId: pick.spoolId ?? null,
    spoolmanSpoolId: pick.spoolmanSpoolId ?? null,
  }
  await updateRequest(db, requestId, { filaments: rows })
}

/**
 * A quote stands as given: changing what it was worked out from flags it for
 * quoting again rather than moving a price someone may already have agreed.
 */
const REQUOTE = sql`needs_requote = (price_status IN ('quoted', 'accepted'))`

function sameFilaments(a: RequestFilament[], b: RequestFilament[]): boolean {
  const key = (rows: RequestFilament[]) =>
    JSON.stringify(
      rows.map((row) => [
        row.tool,
        row.material,
        row.colorHex,
        row.colorName,
        row.spoolmanSpoolId,
        row.spoolId,
        row.grams,
      ]),
    )
  return key(a) === key(b)
}

/**
 * Moves a request through the queue.
 *
 * `closed_at` is derived here rather than asked for, so reopening something
 * marked done by mistake clears it again and a row cannot end up claiming to
 * be both open and closed.
 *
 * Marking a linked request printed also writes it to the print history. The
 * two would otherwise disagree: a model could have been printed on the
 * strength of a queue entry and still report "never printed", and that is not
 * cosmetic — the never-printed facet and the per-model success rate are both
 * built on print_runs. A request with no model linked logs nothing, because
 * print history is per-model and there is nothing to file it under.
 */
export async function setRequestStatus(
  db: Database,
  requestId: string,
  status: PrintRequestStatus,
  options: { userId?: string | null } = {},
): Promise<void> {
  const next = cleanStatus(status)
  const closed = CLOSED.includes(next)

  const rows = await db.execute<{
    status: PrintRequestStatus
    model_id: string | null
    model_file_id: string | null
    started_at: Date | null
    quantity: number
    requested_by: string | null
    notes: string | null
    print_run_id: string | null
  }>(sql`
    SELECT status, model_id, model_file_id, started_at,
           quantity, requested_by, notes, print_run_id
    FROM print_requests WHERE id = ${requestId} LIMIT 1`)

  const current = rows.rows[0]
  if (!current) throw new RequestValidationError('That request is no longer in the queue.')

  let printRunId = current.print_run_id

  if (next === 'done' && current.status !== 'done') {
    /*
     * Only when a model is linked, and only once — marking something printed
     * twice is a double click, not a second print.
     */
    if (current.model_id && !printRunId) {
      const filaments = await readFilaments(db, requestId)
      const first = filaments[0]
      const entry = {
        modelId: current.model_id,
        modelFileId: current.model_file_id,
        userId: options.userId ?? null,
        material: first?.material ?? null,
        colorHex: first?.colorHex ?? null,
        colorName: first?.colorName ?? null,
        status: 'success' as const,
        /*
         * Started when it went on the printer, if it went through "Start";
         * otherwise unknown. Guessing a start time would invent a duration,
         * and an invented duration pollutes the totals the print history
         * exists to report — including the estimates this queue suggests.
         */
        startedAt: current.started_at ? new Date(current.started_at) : null,
        finishedAt: new Date(),
        notes: historyNote(current.requested_by, current.quantity, current.notes),
      }
      const usage = queueUsage(filaments, current.quantity)
      printRunId = (await logPrintWithUsage(db, entry, usage)).id
    }
  } else if (current.status === 'done' && next !== 'done' && printRunId) {
    /*
     * Leaving `done` withdraws the entry this created — the history said the
     * print happened only because the request did, and that claim has been
     * taken back.
     *
     * Unless someone has since filled it in. A run carrying a rating, a
     * filament weight or a printer name has been adopted as a real record of a
     * real print, and deleting it would throw away work the queue never owned.
     */
    const usage = queueUsage(await readFilaments(db, requestId), current.quantity)
    if (await isUntouchedRun(db, printRunId, current.started_at, usage)) {
      await deletePrint(db, printRunId)
    }
    printRunId = null
  }

  await db.execute(sql`
    UPDATE print_requests
    SET status = ${next}::print_request_status,
        closed_at = ${closed ? sql`coalesce(closed_at, now())` : sql`NULL`},
        -- Stamped going onto the printer, kept through "printed" for the
        -- duration, and cleared by anything that takes it back off.
        started_at = ${
          next === 'printing'
            ? // Milliseconds, like the JS Date it becomes on the print run.
              sql`coalesce(started_at, date_trunc('milliseconds', now()))`
            : next === 'done'
              ? sql`started_at`
              : sql`NULL`
        },
        print_run_id = ${printRunId},
        -- Only a printer job still running keeps the request attached to it.
        printer_job_id = ${next === 'printing' ? sql`printer_job_id` : sql`NULL`},
        -- Reopening a finished request asks for the whole quantity again.
        prints_done = ${current.status === 'done' && !closed ? sql`0` : sql`prints_done`},
        -- A closed request leaves the manual order; reopened, it lines up anew.
        position = ${closed ? sql`NULL` : sql`position`},
        updated_at = now()
    WHERE id = ${requestId}`)
}

/**
 * The note on an auto-created history entry.
 *
 * Enough for the row to explain itself months later — a bare print against a
 * model, with no printer and no settings, is otherwise a mystery.
 */
function historyNote(
  requestedBy: string | null,
  quantity: number,
  notes: string | null,
): string | null {
  const provenance = [
    'Marked printed from the queue',
    requestedBy ? `requested by ${requestedBy}` : null,
    // One run, not one per copy: four clips on a plate is a single print.
    quantity > 1 ? `×${quantity}` : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return [provenance, notes].filter(Boolean).join('\n')
}

/**
 * What a finished request used from PrintBench's own spools: each filament
 * with a spool and grams, times the prints it stands for. Two tools on one
 * spool are one usage row.
 */
export function queueUsage(
  filaments: readonly RequestFilament[],
  prints: number,
): { spoolId: string; grams: number }[] {
  const bySpool = new Map<string, number>()
  for (const row of filaments) {
    if (!row.spoolId || row.grams == null || row.grams <= 0) continue
    bySpool.set(row.spoolId, (bySpool.get(row.spoolId) ?? 0) + row.grams * prints)
  }
  return [...bySpool].map(([spoolId, grams]) => ({
    spoolId,
    grams: Math.round(grams * 100) / 100,
  }))
}

/**
 * Logs with the spool usage, or without it when a spool cannot take it — an
 * archived spool, or one deleted since it was picked. The print happened
 * either way, and the history is worth more than the stock line.
 */
export async function logPrintWithUsage(
  db: Database,
  entry: Parameters<typeof logPrint>[1],
  usage: { spoolId: string; grams: number }[],
): Promise<{ id: string }> {
  if (usage.length === 0) return logPrint(db, entry)
  try {
    return await logPrint(db, { ...entry, filamentUsage: usage })
  } catch (error) {
    if (!(error instanceof FilamentValidationError)) throw error
    console.warn(`[queue] logged a print without its spool usage: ${error.message}`)
    return logPrint(db, entry)
  }
}

/**
 * True when a print run still looks exactly as the queue created it.
 *
 * Checks the fields only a person would fill in. Material and colour are
 * excluded deliberately: the queue sets those itself from the request, so
 * their presence says nothing about whether anyone has been here since.
 */
async function isUntouchedRun(
  db: Database,
  printRunId: string,
  requestStartedAt: Date | null,
  /** The spool usage the queue itself recorded; anything else is someone's edit. */
  queueWrote: { spoolId: string; grams: number }[] = [],
): Promise<boolean> {
  /*
   * A start time and duration the queue wrote itself — from the request's own
   * "Start" — are not someone's edits, so they do not count as touched.
   */
  const startedAt = requestStartedAt ? new Date(requestStartedAt) : null
  const rows = await db.execute<{ untouched: boolean }>(sql`
    SELECT (rating IS NULL
            AND printer_name IS NULL AND layer_height_mm IS NULL AND nozzle_mm IS NULL
            AND photo_key IS NULL AND status = 'success'
            AND (started_at IS NULL OR started_at = ${startedAt})
            AND (duration_min IS NULL OR (started_at IS NOT NULL AND finished_at IS NOT NULL
                 AND duration_min = greatest(0, round(extract(epoch FROM finished_at - started_at) / 60))))
            AND (filament_used_g IS NULL OR ${queueWrote.length > 0})
            ) AS untouched
    FROM print_runs WHERE id = ${printRunId} LIMIT 1`)

  // Already gone — deleted from the model page. Nothing to withdraw.
  if (rows.rows[0]?.untouched !== true) return false

  const usage = await db.execute<{ spool_id: string; grams: string }>(sql`
    SELECT spool_id, grams FROM print_filament_usage WHERE print_run_id = ${printRunId}`)
  const key = (rows: { spoolId: string; grams: number }[]) =>
    rows
      .map((row) => `${row.spoolId}:${row.grams.toFixed(2)}`)
      .sort()
      .join(',')
  return (
    key(usage.rows.map((row) => ({ spoolId: row.spool_id, grams: Number(row.grams) }))) ===
    key(queueWrote)
  )
}

/** Attaches the request to a model, or clears the link when modelId is null. */
export async function linkRequest(
  db: Database,
  requestId: string,
  modelId: string | null,
  modelFileId: string | null = null,
): Promise<void> {
  if (modelId && modelFileId && !(await fileBelongsToModel(db, modelId, modelFileId))) {
    throw new RequestValidationError('That file does not belong to that model.')
  }

  const before = (
    await db.execute<{ model_id: string | null; model_file_id: string | null }>(sql`
      SELECT model_id, model_file_id FROM print_requests WHERE id = ${requestId}`)
  ).rows[0]
  if (!before) throw new RequestValidationError('That request is no longer in the queue.')

  // Fills an empty estimate only; one that was typed in stays as it is. The
  // filaments are numbered and weighed by the file, so they follow it.
  const facts = await quietFacts(db, modelId, modelId ? modelFileId : null)
  const filaments = mergeFilaments(await readFilaments(db, requestId), facts.tools ?? [])
  const fileChanged =
    before.model_id !== modelId || before.model_file_id !== (modelId ? modelFileId : null)

  await db.transaction(async (tx) => {
    await tx.execute(sql`
      UPDATE print_requests
      SET model_id = ${modelId},
          -- Clearing the model clears the file with it, or the row keeps a file
          -- id that the check constraint would reject on the next write.
          model_file_id = ${modelId ? modelFileId : null},
          estimated_min = coalesce(estimated_min, ${facts.estimatedMin}::int),
          -- A plate number belongs to the file it was picked from.
          ${fileChanged ? sql`${REQUOTE}, plate = NULL,` : sql``}
          updated_at = now()
      WHERE id = ${requestId}`)
    await writeFilaments(tx, requestId, filaments)
  })
}

/**
 * Turns a request for a multi-plate project into one request per plate.
 *
 * Each plate is sliced and printed on its own, maybe on different printers on
 * different days, so each gets its own row to track: the request keeps the
 * first plate and copies take the rest, with the same requester, quantity,
 * filaments, priority and due date. Estimates are cleared, since one for the
 * whole project is wrong for every plate; slicing fills them per plate. Only
 * for a request still waiting, with nothing printed or invoiced yet.
 *
 * Returns the ids in plate order and the G-code keys of any slice the request
 * had, for the caller to delete once this has committed.
 */
export async function splitRequestByPlate(
  db: Database,
  requestId: string,
): Promise<{ ids: string[]; replacedKeys: string[] }> {
  const rows = await db.execute<{
    title: string
    status: PrintRequestStatus
    prints_done: number
    invoice_id: string | null
    plate: number | null
    plates: ProjectPlate[] | null
  }>(sql`
    SELECT r.title, r.status, r.prints_done, r.invoice_id, r.plate, mf.plates
    FROM print_requests r
    LEFT JOIN model_files mf ON mf.id = r.model_file_id
    WHERE r.id = ${requestId}`)
  const request = rows.rows[0]
  if (!request) throw new RequestValidationError('That request is no longer in the queue.')
  if (request.plate != null) throw new RequestValidationError('It is one plate already.')
  const plates = request.plates ?? []
  if (plates.length < 2) {
    throw new RequestValidationError('Its file is not a project with several plates.')
  }
  if (request.status !== 'requested' || request.prints_done > 0 || request.invoice_id) {
    throw new RequestValidationError('Only a request that has not been printed can be split.')
  }

  const [first, ...rest] = plates
  return db.transaction(async (tx) => {
    const replaced = await tx.execute<{ gcode_key: string | null }>(sql`
      DELETE FROM print_slices WHERE request_id = ${requestId} RETURNING gcode_key`)
    await tx.execute(sql`
      UPDATE print_requests
      SET title = ${plateTitle(request.title, first!)}, plate = ${first!.index},
          slice_id = NULL, estimated_min = NULL, ${REQUOTE}, updated_at = now()
      WHERE id = ${requestId}`)

    const ids = [requestId]
    for (const [offset, plate] of rest.entries()) {
      // Each plate keeps the request's place in the queue. Every ordering, the
      // planner's too, breaks ties on created_at, so the copies are stamped a
      // millisecond apart after the original to stay in plate order.
      const copied = await tx.execute<{ id: string }>(sql`
        INSERT INTO print_requests
          (title, notes, requested_by, requested_by_user_id, model_id, model_file_id, plate,
           quantity, priority, due_at, customer_id, pricing_tier, created_by, position,
           created_at)
        SELECT ${plateTitle(request.title, plate)}, notes, requested_by, requested_by_user_id,
               model_id, model_file_id, ${plate.index}, quantity, priority, due_at, customer_id,
               pricing_tier, created_by, position,
               created_at + make_interval(secs => ${(offset + 1) / 1000}::double precision)
        FROM print_requests WHERE id = ${requestId}
        RETURNING id`)
      const id = copied.rows[0]!.id
      await tx.execute(sql`
        INSERT INTO print_request_filaments
          (request_id, position, tool, material, color_hex, color_name, spoolman_spool_id,
           spool_id, grams)
        SELECT ${id}, position, tool, material, color_hex, color_name, spoolman_spool_id,
               spool_id, NULL
        FROM print_request_filaments WHERE request_id = ${requestId}`)
      ids.push(id)
    }
    // Grams were weighed for the whole project.
    await tx.execute(sql`
      UPDATE print_request_filaments SET grams = NULL WHERE request_id = ${requestId}`)

    return {
      ids,
      replacedKeys: replaced.rows.map((row) => row.gcode_key).filter((key): key is string => !!key),
    }
  })
}

/** "Detergent Dispenser · Lid", or "… · Plate 3" for a plate with no name. */
export function plateTitle(title: string, plate: ProjectPlate): string {
  const suffix = ` · ${plate.name || `Plate ${plate.index}`}`
  return title.slice(0, Math.max(1, MAX_TITLE - suffix.length)).trimEnd() + suffix
}

export async function deleteRequest(db: Database, requestId: string): Promise<void> {
  await db.execute(sql`DELETE FROM print_requests WHERE id = ${requestId}`)
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

type Row = {
  id: string
  title: string
  notes: string | null
  requested_by: string | null
  requested_by_user_id: string | null
  model_id: string | null
  model_public_id: string | null
  model_name: string | null
  model_missing: boolean | null
  thumb_file_id: string | null
  model_file_id: string | null
  filename: string | null
  file_extension: string | null
  file_printer_model: string | null
  plate: number | null
  file_plates: ProjectPlate[] | null
  slice_id: string | null
  slice_status: RequestSlice['status'] | null
  slice_host_id: string | null
  slice_host_name: string | null
  slice_error: string | null
  slice_estimated_min: number | null
  slice_filament_g: string | null
  slice_process: string | null
  slice_filament: string | null
  quantity: number
  priority: PrintRequestPriority
  status: PrintRequestStatus
  filaments: (Omit<RequestFilament, 'grams'> & { grams: number | string | null })[]
  estimated_min: number | null
  started_at: string | null
  prints_done: number
  live_printer: string | null
  live_progress: number | null
  live_remaining_sec: number | null
  live_age_sec: number | null
  live_paused: boolean | null
  position: number | null
  share_token: string | null
  pricing_tier: string | null
  customer_id: string | null
  customer_name: string | null
  price_status: PriceStatus
  quoted_price: string | null
  quoted_cost: string | null
  quote_breakdown: { label: string; amount: number }[] | null
  quoted_at: string | null
  quote_expires_at: string | null
  accepted_at: string | null
  declined_at: string | null
  price_manual: boolean
  needs_requote: boolean
  invoice_id: string | null
  invoice_number: number | null
  paid: string | number
  due_at: string | null
  closed_at: string | null
  print_run_id: string | null
  created_by: string | null
  created_by_name: string | null
  created_at: string
}

const SELECT_REQUEST = sql`
  SELECT r.id, r.title, r.notes, r.requested_by, r.requested_by_user_id,
         r.model_id, m.public_id AS model_public_id, m.name AS model_name,
         (m.missing_at IS NOT NULL) AS model_missing,
         (SELECT f.id FROM model_files f
           WHERE f.model_id = m.id AND f.thumb_state = 'ok' AND f.missing_at IS NULL
           ORDER BY (f.category = 'slicer'), f.size DESC LIMIT 1) AS thumb_file_id,
         r.model_file_id, mf.filename, lower(mf.extension) AS file_extension,
         mf.slicer_meta->>'printerModel' AS file_printer_model,
         r.plate, mf.plates AS file_plates,
         s.id AS slice_id, s.status AS slice_status, s.host_id AS slice_host_id,
         sh.name AS slice_host_name, s.error AS slice_error,
         s.estimated_min AS slice_estimated_min, s.filament_g AS slice_filament_g,
         s.process_profile AS slice_process, s.filament_profile AS slice_filament,
         r.quantity, r.priority, r.status,
         coalesce((
           SELECT json_agg(json_build_object(
                    'tool', f.tool, 'material', f.material, 'colorHex', f.color_hex,
                    'colorName', f.color_name, 'spoolmanSpoolId', f.spoolman_spool_id,
                    'spoolId', f.spool_id, 'grams', f.grams)
                  ORDER BY f.position, f.tool NULLS LAST)
           FROM print_request_filaments f WHERE f.request_id = r.id), '[]'::json) AS filaments,
         r.estimated_min, r.started_at, r.due_at, r.closed_at, r.print_run_id,
         r.pricing_tier, r.customer_id, c.name AS customer_name, r.price_status,
         r.quoted_price, r.quoted_cost, r.quote_breakdown, r.quoted_at, r.quote_expires_at,
         r.accepted_at, r.declined_at, r.price_manual, r.needs_requote, r.invoice_id,
         inv.number AS invoice_number,
         coalesce((SELECT sum(amount) FROM request_payments p WHERE p.request_id = r.id), 0) AS paid,
         r.prints_done, r.position, r.share_token, lh.name AS live_printer,
         CASE WHEN lh.fresh THEN (lh.status->>'progress')::float END AS live_progress,
         CASE WHEN lh.fresh THEN (lh.status->>'remainingSec')::float END AS live_remaining_sec,
         CASE WHEN lh.fresh THEN extract(epoch FROM now() - lh.status_at)::float END AS live_age_sec,
         (lh.status->>'state') = 'paused' AS live_paused,
         r.created_by, u.name AS created_by_name, r.created_at
  FROM print_requests r
  LEFT JOIN printer_jobs pj ON pj.id = r.printer_job_id AND pj.finished_at IS NULL
  LEFT JOIN LATERAL (
    SELECT h.name, h.status, h.status_at,
           (h.status_at > now() - ${LIVE_STATUS_MAX_AGE} AND (h.status->>'busy')::boolean) AS fresh
    FROM print_hosts h WHERE h.id = pj.host_id
  ) lh ON true
  LEFT JOIN models m ON m.id = r.model_id
  LEFT JOIN model_files mf ON mf.id = r.model_file_id
  -- Only while it is a slice of the file the request still points at.
  LEFT JOIN print_slices s ON s.id = r.slice_id AND s.model_file_id = r.model_file_id
  LEFT JOIN print_hosts sh ON sh.id = s.host_id
  LEFT JOIN customers c ON c.id = r.customer_id
  LEFT JOIN invoices inv ON inv.id = r.invoice_id
  LEFT JOIN "user" u ON u.id = r.created_by`

function toRequest(row: Row): PrintRequest {
  const filaments = row.filaments.map((filament) => ({
    ...filament,
    grams: filament.grams == null ? null : Number(filament.grams),
  }))
  const grams = totalGrams(filaments)
  const money = (value: string | null) => (value == null ? null : Number(value))
  const date = (value: string | null) => (value ? new Date(value) : null)
  return {
    id: row.id,
    title: row.title,
    notes: row.notes,
    requestedBy: row.requested_by,
    requestedByUserId: row.requested_by_user_id,
    modelId: row.model_id,
    modelPublicId: row.model_public_id,
    modelName: row.model_name,
    thumbFileId: row.thumb_file_id,
    modelFileId: row.model_file_id,
    filename: row.filename,
    fileExtension: row.file_extension,
    filePrinterModel: row.file_printer_model,
    plate: row.plate,
    filePlates: row.file_plates,
    slice:
      row.slice_id && row.slice_status && row.slice_host_id
        ? {
            id: row.slice_id,
            status: row.slice_status,
            hostId: row.slice_host_id,
            hostName: row.slice_host_name ?? '',
            error: row.slice_error,
            estimatedMin: row.slice_estimated_min,
            filamentG: row.slice_filament_g == null ? null : Number(row.slice_filament_g),
            processProfile: row.slice_process ?? '',
            filamentProfile: row.slice_filament ?? '',
          }
        : null,
    modelMissing: row.model_missing === true,
    quantity: row.quantity,
    priority: row.priority,
    status: row.status,
    filaments,
    estimatedMin: row.estimated_min,
    startedAt: row.started_at ? new Date(row.started_at) : null,
    filamentG: grams == null ? null : Math.ceil(grams),
    printsDone: row.prints_done,
    live: row.live_printer
      ? {
          printerName: row.live_printer,
          progress: row.live_progress,
          remainingMin: row.live_remaining_sec != null ? row.live_remaining_sec / 60 : null,
          ageSec: row.live_age_sec,
          paused: row.live_paused === true,
        }
      : null,
    position: row.position,
    shareToken: row.share_token,
    pricingTier: row.pricing_tier,
    customerId: row.customer_id,
    customerName: row.customer_name,
    priceStatus: row.price_status,
    quotedPrice: money(row.quoted_price),
    quotedCost: money(row.quoted_cost),
    quoteBreakdown: row.quote_breakdown,
    quotedAt: date(row.quoted_at),
    quoteExpiresAt: date(row.quote_expires_at),
    acceptedAt: date(row.accepted_at),
    declinedAt: date(row.declined_at),
    priceManual: row.price_manual,
    needsRequote: row.needs_requote,
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
    paid: Number(row.paid),
    dueAt: row.due_at ? new Date(row.due_at) : null,
    closedAt: row.closed_at ? new Date(row.closed_at) : null,
    printRunId: row.print_run_id,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: new Date(row.created_at),
  }
}

export async function getRequest(db: Database, requestId: string): Promise<PrintRequest | null> {
  const rows = await db.execute<Row>(sql`${SELECT_REQUEST} WHERE r.id = ${requestId} LIMIT 1`)
  return rows.rows[0] ? toRequest(rows.rows[0]) : null
}

export async function listRequests(
  db: Database,
  options: {
    /** Empty or absent means every status. */
    status?: PrintRequestStatus[]
    modelId?: string
    limit?: number
    offset?: number
    /**
     * A view order instead of the queue's own: for looking, never for
     * deciding what prints next. Absent or 'manual' keeps the queue order.
     */
    sort?: RequestSort
  } = {},
): Promise<PrintRequest[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200)

  const conditions = [
    /*
     * sql.param() rather than a bare array: Drizzle spreads a plain array into
     * separate placeholders, turning `= ANY($1)` into `= ANY($1,$2)`.
     */
    options.status?.length
      ? sql`r.status = ANY(${sql.param(options.status)}::print_request_status[])`
      : null,
    options.modelId ? sql`r.model_id = ${options.modelId}` : null,
  ].filter(Boolean) as ReturnType<typeof sql>[]

  const where = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``

  /*
   * Two orderings, because the two halves of the queue are read for different
   * reasons. An open list is a work queue — most urgent first, and among
   * equals whatever has been waiting longest. A closed list is a record, and a
   * record is read newest first.
   */
  const closedOnly =
    options.status != null &&
    options.status.length > 0 &&
    options.status.every((status) => CLOSED.includes(status))

  const order =
    options.sort && options.sort !== 'manual'
      ? sql`ORDER BY ${VIEW_ORDER[options.sort]}`
      : closedOnly
        ? sql`ORDER BY r.closed_at DESC NULLS LAST, r.created_at DESC`
        : sql`ORDER BY (r.status IN ('done', 'cancelled')) ASC, ${QUEUE_ORDER}`

  const rows = await db.execute<Row>(sql`
    ${SELECT_REQUEST}
    ${where}
    ${order}
    LIMIT ${limit} OFFSET ${Math.max(options.offset ?? 0, 0)}`)

  return rows.rows.map(toRequest)
}

/**
 * The order of the open queue. A place someone dragged a request to comes
 * first; everything never placed lines up after, most urgent first. The
 * printer tracker uses the same order to pick between requests for one file.
 */
export const QUEUE_ORDER = sql`r.position ASC NULLS LAST, r.priority DESC, r.due_at ASC NULLS LAST, r.created_at ASC`

/** Ways to look at the request list other than the queue's own order. */
export type RequestSort = 'manual' | 'urgency' | 'due' | 'oldest' | 'requester'

const VIEW_ORDER: Record<Exclude<RequestSort, 'manual'>, ReturnType<typeof sql>> = {
  urgency: sql`r.priority DESC, r.due_at ASC NULLS LAST, r.created_at ASC`,
  due: sql`r.due_at ASC NULLS LAST, r.priority DESC, r.created_at ASC`,
  oldest: sql`r.created_at ASC`,
  requester: sql`lower(r.requested_by) ASC NULLS LAST, r.created_at ASC`,
}

/**
 * Puts the open queue in the order given, as dragged. Only open requests take
 * a place; anything not in the list keeps its own, after these.
 */
export async function reorderRequests(db: Database, orderedIds: string[]): Promise<void> {
  if (orderedIds.length === 0) return
  if (orderedIds.length > 500)
    throw new RequestValidationError('That is too many to reorder at once.')
  await db.execute(sql`
    UPDATE print_requests r
    SET position = o.ordinality::int, updated_at = now()
    FROM unnest(${sql.param(orderedIds)}::uuid[]) WITH ORDINALITY AS o(id, ordinality)
    WHERE r.id = o.id AND r.status IN ('requested', 'printing')`)
  // Placed requests that were left out of the list go after the dragged ones.
  await db.execute(sql`
    UPDATE print_requests SET position = NULL, updated_at = now()
    WHERE position IS NOT NULL AND NOT (id = ANY(${sql.param(orderedIds)}::uuid[]))`)
}

/** Back to priority, due date and age. */
export async function clearQueueOrder(db: Database): Promise<void> {
  await db.execute(
    sql`UPDATE print_requests SET position = NULL, updated_at = now() WHERE position IS NOT NULL`,
  )
}

/*
 * Twelve characters from a lookalike-free alphabet: short enough to type off
 * a sticky note, and at ~68 bits still far beyond guessing. The page behind it
 * shows one request's progress and nothing else.
 */
const shareToken = customAlphabet('23456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ', 12)

/** The request's status link token, made on first use and stable after. */
export async function requestShareToken(db: Database, requestId: string): Promise<string> {
  const rows = await db.execute<{ share_token: string }>(sql`
    UPDATE print_requests SET share_token = coalesce(share_token, ${shareToken()})
    WHERE id = ${requestId} RETURNING share_token`)
  const token = rows.rows[0]?.share_token
  if (!token) throw new RequestValidationError('That request is no longer in the queue.')
  return token
}

export interface RequestProgress {
  request: PrintRequest
  /** Open requests before it in the queue; null once it is not waiting. */
  ahead: number | null
  /**
   * Minutes until it is likely done, printing back to back: what is ahead of
   * it plus its own prints. Null when something on the way has no estimate.
   */
  readyInMin: number | null
}

/** What a requester's status link shows. */
export async function requestProgressByToken(
  db: Database,
  token: string,
): Promise<RequestProgress | null> {
  if (!/^[0-9A-Za-z]{8,32}$/.test(token)) return null
  const rows = await db.execute<Row>(sql`${SELECT_REQUEST} WHERE r.share_token = ${token} LIMIT 1`)
  if (!rows.rows[0]) return null
  const request = toRequest(rows.rows[0])
  if (request.status === 'done' || request.status === 'cancelled') {
    return { request, ahead: null, readyInMin: null }
  }

  const open = await listRequests(db, { status: ['requested', 'printing'], limit: 200 })
  // The printer works through what is on it first, then the queue in order.
  const ordered = [
    ...open.filter((other) => other.status === 'printing'),
    ...open.filter((other) => other.status === 'requested'),
  ]
  const index = ordered.findIndex((other) => other.id === request.id)
  const upTo = index >= 0 ? ordered.slice(0, index + 1) : [request]
  let readyInMin: number | null = 0
  for (const other of upTo) {
    const minutes = minutesLeft(other)
    readyInMin = minutes == null || readyInMin == null ? null : readyInMin + minutes
  }
  return {
    request,
    ahead: request.status === 'requested' ? upTo.length - 1 : null,
    readyInMin: readyInMin == null ? null : Math.round(readyInMin),
  }
}

/**
 * The preview-store key of a thumbnail the status page may show: one of the
 * requested model's files, reached through the request's own share token.
 * Anything else, including a file of some other model, is null.
 */
export async function requestThumbKeyByToken(
  db: Database,
  token: string,
  fileId: string,
): Promise<string | null> {
  if (!/^[0-9A-Za-z]{8,32}$/.test(token) || !/^[0-9a-f-]{36}$/i.test(fileId)) return null
  const rows = await db.execute<{ thumb_key: string }>(sql`
    SELECT f.thumb_key
    FROM print_requests r
    JOIN model_files f ON f.model_id = r.model_id
    WHERE r.share_token = ${token} AND f.id = ${fileId}
      AND f.thumb_state = 'ok' AND f.thumb_key IS NOT NULL AND f.missing_at IS NULL
    LIMIT 1`)
  return rows.rows[0]?.thumb_key ?? null
}

/** Printing time a request still needs, as the queue header counts it. */
function minutesLeft(request: PrintRequest): number | null {
  const left = Math.max(1, request.quantity - request.printsDone)
  if (request.live?.remainingMin != null) {
    if (left === 1) return request.live.remainingMin
    return request.estimatedMin == null
      ? null
      : request.live.remainingMin + request.estimatedMin * (left - 1)
  }
  if (request.estimatedMin == null) return null
  if (request.status === 'printing' && request.startedAt) {
    const elapsed = (Date.now() - request.startedAt.getTime()) / 60_000
    return Math.max(0, request.estimatedMin * left - elapsed)
  }
  return request.estimatedMin * left
}

/** Open requests against one model, for the "someone is waiting for this" note. */
export async function openRequestsForModel(db: Database, modelId: string): Promise<PrintRequest[]> {
  return listRequests(db, { modelId, status: ['requested', 'printing'], limit: 20 })
}

export async function queueStats(db: Database): Promise<QueueStats> {
  const result = await db.execute<{
    waiting: number
    printing: number
    done: number
    cancelled: number
    overdue: number
    remaining_min: number
    unestimated: number
  }>(sql`
    SELECT count(*) FILTER (WHERE status = 'requested')::int AS waiting,
           count(*) FILTER (WHERE status = 'printing')::int  AS printing,
           count(*) FILTER (WHERE status = 'done')::int      AS done,
           count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
           count(*) FILTER (
             WHERE status IN ('requested', 'printing') AND due_at IS NOT NULL AND due_at < now()
           )::int AS overdue,
           coalesce(sum(
             CASE
               WHEN status = 'requested' THEN estimated_min * left_to_print
               -- On a watched printer: what it says is left of this print,
               -- then the estimate for each one after it.
               WHEN status = 'printing' AND live_min IS NOT NULL
                 THEN live_min + coalesce(estimated_min, 0) * greatest(0, left_to_print - 1)
               -- Never negative: a print running long has not given time back.
               WHEN status = 'printing' THEN greatest(0, estimated_min * left_to_print
                 - extract(epoch FROM now() - coalesce(started_at, now())) / 60)
             END
           ), 0)::int AS remaining_min,
           count(*) FILTER (
             WHERE status IN ('requested', 'printing') AND estimated_min IS NULL
               AND NOT (live_min IS NOT NULL AND left_to_print <= 1)
           )::int AS unestimated
    FROM (
      SELECT r.status, r.due_at, r.estimated_min, r.started_at,
             greatest(1, r.quantity - r.prints_done) AS left_to_print,
             (SELECT (h.status->>'remainingSec')::float / 60
              FROM printer_jobs pj JOIN print_hosts h ON h.id = pj.host_id
              WHERE pj.id = r.printer_job_id AND pj.finished_at IS NULL
                AND h.status_at > now() - ${LIVE_STATUS_MAX_AGE}
                AND (h.status->>'busy')::boolean) AS live_min
      FROM print_requests r
    ) print_requests`)

  const row = result.rows[0]
  return {
    waiting: row?.waiting ?? 0,
    printing: row?.printing ?? 0,
    done: row?.done ?? 0,
    cancelled: row?.cancelled ?? 0,
    overdue: row?.overdue ?? 0,
    remainingMin: row?.remaining_min ?? 0,
    unestimated: row?.unestimated ?? 0,
  }
}

/** Names already used, so the "requested by" field can suggest rather than ask. */
export async function requesterSuggestions(db: Database): Promise<string[]> {
  const rows = await db.execute<{ value: string }>(sql`
    SELECT requested_by AS value FROM print_requests WHERE requested_by IS NOT NULL
    GROUP BY requested_by ORDER BY count(*) DESC, requested_by ASC LIMIT 30`)
  return rows.rows.map((row) => row.value)
}
