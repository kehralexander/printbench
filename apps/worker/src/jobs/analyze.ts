import { createHash } from 'node:crypto'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { getDb, schema, type ProjectPlate } from '@pb/db'
import {
  createStorageAdapter,
  getPreviewStore,
  resolveLibraryLocation,
  previewKey,
  applyEmbeddedModelMetadata,
  isEmbeddedMetadataSource,
  fetchMakerWorldProjectMetadata,
  hasSlicerThumbnail,
  isParsableSlicerFile,
  readSlicerFileMeta,
  readSlicerThumbnails,
  SLICER_META_VERSION,
  PLATES_VERSION,
  readProjectPlates,
  type StorageAdapter,
  type EmbeddedModelMetadata,
} from '@pb/core'
import {
  MeshParseError,
  RENDERER_VERSION,
  analyzeMesh,
  boxSize,
  renderThumbnail,
  supportedFormat,
  THREEMF_METADATA_VERSION,
  readThreeMfMetadataFromSource,
  renderEmbeddedThumbnail,
} from '@pb/mesh'
import type { JobPayload } from '@pb/jobs'
import { JOB, getQueue } from '@pb/jobs'

const THUMBNAIL_SIZE = 512
const EMBEDDED_ARTWORK_SIZE = 2048
/** Bump to re-extract every slicer preview; kept apart from the mesh renderer's version. */
const SLICER_THUMBNAIL_VERSION = 1

/**
 * Per-file jobs: geometry analysis, thumbnail rendering, and content hashing.
 *
 * All three take only a file id and re-read current state, so a duplicated or
 * replayed delivery is harmless. Each records its outcome on the row — including
 * failures, which are stored rather than retried forever: a mesh that cannot be
 * parsed will not become parseable on the fourth attempt, and a queue that keeps
 * retrying it starves everything else.
 */

interface FileContext {
  file: typeof schema.modelFiles.$inferSelect
  model: typeof schema.models.$inferSelect
  storage: StorageAdapter
  relativePath: string
}

export async function loadFile(fileId: string): Promise<FileContext | null> {
  const db = getDb()

  const rows = await db
    .select({
      file: schema.modelFiles,
      model: schema.models,
      library: schema.libraries,
    })
    .from(schema.modelFiles)
    .innerJoin(schema.models, eq(schema.models.id, schema.modelFiles.modelId))
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(eq(schema.modelFiles.id, fileId))
    .limit(1)

  const row = rows[0]
  if (!row) return null
  // Deleted from disk since the job was queued; nothing to do.
  if (row.file.missingAt) return null

  // A model that is a single loose file has no folder of its own.
  const relativePath = row.model.isFileModel
    ? row.model.path
    : `${row.model.path}/${row.file.filename}`

  return {
    file: row.file,
    model: row.model,
    storage: createStorageAdapter(await resolveLibraryLocation(getDb(), row.library)),
    relativePath,
  }
}

/** Geometry: bounding box, triangle count, units. Cheap, and drives UI badges. */
export async function handleFileAnalyze(
  payload: JobPayload<typeof JOB.fileAnalyze>,
): Promise<void> {
  const context = await loadFile(payload.fileId)
  if (!context) return

  const db = getDb()
  const { file, storage, relativePath } = context
  const format = supportedFormat(file.extension)

  if (
    format === '3mf' &&
    context.model.embeddedMetadataState === 'pending' &&
    (await isEmbeddedMetadataSource(db, file.modelId, file.id))
  ) {
    // Descriptive metadata does not depend on geometry succeeding. A designer's
    // title and cover remain useful even when this parser cannot read the mesh.
    try {
      let metadata: EmbeddedModelMetadata = {}
      try {
        metadata = await readThreeMfMetadataFromSource(
          () => storage.createReadStream(relativePath),
          {
            byteLength: file.size ?? undefined,
          },
        )
      } catch (error) {
        console.warn(`[metadata] ${file.filename}: ${message(error)}`)
      }
      const internalId = metadata.sourceIdentifiers?.['MakerWorld internal design ID']
      let source: Awaited<ReturnType<typeof fetchMakerWorldProjectMetadata>> | undefined
      if (internalId) {
        try {
          source = await fetchMakerWorldProjectMetadata(internalId)
          metadata = {
            ...metadata,
            title: source.title,
            designer: source.creator?.name ?? metadata.designer,
            description: source.description ?? metadata.description,
            license: source.license ?? metadata.license,
          }
        } catch {
          // Public source enrichment is optional. No credentials, remote files,
          // arbitrary embedded URLs or repeated retries are involved, and an
          // offline library keeps the descriptive fields from its own package.
          console.warn(`[metadata] MakerWorld details unavailable for ${file.filename}`)
        }
      }
      if (source) await applyEmbeddedModelMetadata(db, file.modelId, file.id, metadata, source)
      else await applyEmbeddedModelMetadata(db, file.modelId, file.id, metadata)
    } catch (error) {
      // Metadata failures never block or repeatedly retry geometry analysis.
      console.warn(`[metadata] could not save for ${file.filename}: ${message(error)}`)
    }
  }

  if (!format) {
    /*
     * A sliced file has no mesh, but its own read is due: analysis runs for
     * every new and changed file, which makes this the one place that sees
     * them all.
     */
    if (isParsableSlicerFile(file.extension)) {
      await getQueue().send(JOB.fileSlicerMeta, { fileId: file.id }, { singletonKey: file.id })
    }
    await db
      .update(schema.modelFiles)
      .set({ analysisState: 'skipped' })
      .where(eq(schema.modelFiles.id, file.id))
    return
  }

  // A project's plates, so the queue can split it. Read here rather than queued,
  // one read after the other, so the two never hold the file in memory at once.
  if (format === '3mf') await readPlates(context)

  try {
    const stats = await analyzeMesh(format, () => storage.createReadStream(relativePath), {
      byteLength: file.size ?? undefined,
    })

    const size = stats.bbox ? boxSize(stats.bbox) : { x: 0, y: 0, z: 0 }

    await db
      .update(schema.modelFiles)
      .set({
        triangleCount: stats.triangleCount,
        bboxX: size.x.toFixed(4),
        bboxY: size.y.toFixed(4),
        bboxZ: size.z.toFixed(4),
        // Only 3MF declares units. STL, OBJ and PLY are unitless by
        // specification, so millimetres is an assumption, not a fact.
        bboxUnit: stats.unit ?? 'mm',
        analysisState: 'ok',
        analysisError: null,
      })
      .where(eq(schema.modelFiles.id, file.id))
  } catch (error) {
    await recordFailure(file.id, 'analysisState', 'analysisError', error)
  }
}

/** Thumbnail: the expensive one, and the reason the grid stops looking empty. */
export async function handleFileThumbnail(
  payload: JobPayload<typeof JOB.fileThumbnail>,
): Promise<void> {
  const context = await loadFile(payload.fileId)
  if (!context) return

  const db = getDb()
  const { file, storage, relativePath } = context
  const format = supportedFormat(file.extension)

  if (!format && hasSlicerThumbnail(file.extension)) {
    await slicerThumbnail(context)
    return
  }

  if (!format) {
    await db
      .update(schema.modelFiles)
      .set({ thumbState: 'skipped' })
      .where(eq(schema.modelFiles.id, file.id))
    return
  }

  const key = previewKey({
    fileId: file.id,
    digest: file.digest,
    size: file.size,
    mtimeMs: file.mtimeMs,
    size_px: format === '3mf' ? EMBEDDED_ARTWORK_SIZE : THUMBNAIL_SIZE,
    rendererVersion:
      format === '3mf' ? RENDERER_VERSION * 1000 + THREEMF_METADATA_VERSION : RENDERER_VERSION,
    format: 'webp',
  })

  const store = getPreviewStore()

  // Content-addressed, so an identical file already rendered elsewhere in the
  // library costs nothing to "render" again.
  if (await store.has(key)) {
    await db
      .update(schema.modelFiles)
      .set({ thumbKey: key, thumbState: 'ok', thumbError: null })
      .where(eq(schema.modelFiles.id, file.id))
    return
  }

  try {
    let embedded = null
    if (format === '3mf') {
      try {
        const metadata = await readThreeMfMetadataFromSource(
          () => storage.createReadStream(relativePath),
          {
            byteLength: file.size ?? undefined,
          },
        )
        embedded = await renderEmbeddedThumbnail(metadata.thumbnails, {
          size: EMBEDDED_ARTWORK_SIZE,
          quality: 90,
        })
      } catch {
        // A malformed/oversized metadata part still gets a geometry preview.
      }
    }
    const result =
      embedded ??
      (await renderThumbnail(format, () => storage.createReadStream(relativePath), {
        size: THUMBNAIL_SIZE,
        format: 'webp',
        byteLength: file.size ?? undefined,
        preferEmbedded: format !== '3mf',
      }))

    await store.write(key, result.data)

    await db
      .update(schema.modelFiles)
      .set({ thumbKey: key, thumbState: 'ok', thumbError: null })
      .where(eq(schema.modelFiles.id, file.id))
  } catch (error) {
    await recordFailure(file.id, 'thumbState', 'thumbError', error)
  }
}

/**
 * A sliced file's own preview: the image the slicer embedded at its head.
 *
 * Nothing is rendered from the toolpaths. A file without an embedded image is
 * `skipped`, not `failed` — most slicers only write one when the printer
 * profile asks for it, so its absence is normal rather than an error.
 */
async function slicerThumbnail(context: FileContext): Promise<void> {
  const db = getDb()
  const { file, storage, relativePath } = context

  const key = previewKey({
    fileId: file.id,
    digest: file.digest,
    size: file.size,
    mtimeMs: file.mtimeMs,
    size_px: THUMBNAIL_SIZE,
    // Offset well clear of the mesh renderer's versions so the keys never meet.
    rendererVersion: 900_000 + SLICER_THUMBNAIL_VERSION,
    format: 'webp',
  })

  const store = getPreviewStore()
  if (await store.has(key)) {
    await db
      .update(schema.modelFiles)
      .set({ thumbKey: key, thumbState: 'ok', thumbError: null })
      .where(eq(schema.modelFiles.id, file.id))
    return
  }

  try {
    const embedded = await readSlicerThumbnails(storage, relativePath, file.size ?? null)
    const result = await renderEmbeddedThumbnail(
      embedded.map((image, index) => ({
        data: image.data,
        contentType: image.contentType,
        path: `${file.filename}#thumbnail-${index}`,
      })),
      { size: THUMBNAIL_SIZE },
    )

    if (!result) {
      await db
        .update(schema.modelFiles)
        .set({ thumbState: 'skipped', thumbError: null })
        .where(eq(schema.modelFiles.id, file.id))
      return
    }

    await store.write(key, result.data)
    await db
      .update(schema.modelFiles)
      .set({ thumbKey: key, thumbState: 'ok', thumbError: null })
      .where(eq(schema.modelFiles.id, file.id))
  } catch (error) {
    await recordFailure(file.id, 'thumbState', 'thumbError', error)
  }
}

/**
 * What a sliced file says about itself, and what reading its body finds.
 *
 * The whole file is streamed once, so this has its own low-priority queue.
 * A file nothing can be read from is recorded with that error rather than
 * retried: like an unparseable mesh, it will not read on the fourth attempt.
 */
export async function handleFileSlicerMeta(
  payload: JobPayload<typeof JOB.fileSlicerMeta>,
): Promise<void> {
  const context = await loadFile(payload.fileId)
  if (!context) return

  const { file, storage, relativePath } = context
  if (file.extension.toLowerCase() === '3mf') {
    await readPlates(context)
    return
  }
  if (!isParsableSlicerFile(file.extension)) return

  /*
   * Only for the version of the file that was read. A rescan that saw it
   * change while this ran has reset the version, and the read it queued
   * will fill the row instead.
   */
  const unchanged = and(
    eq(schema.modelFiles.id, file.id),
    eq(schema.modelFiles.size, file.size),
    sql`${schema.modelFiles.mtimeMs} IS NOT DISTINCT FROM ${file.mtimeMs}`,
  )

  try {
    const meta = await readSlicerFileMeta(storage, relativePath, file.size ?? null)
    await getDb()
      .update(schema.modelFiles)
      .set({
        slicerMeta: meta as Record<string, unknown>,
        slicerMetaVersion: SLICER_META_VERSION,
        slicerMetaError: null,
      })
      .where(unchanged)
  } catch (error) {
    const text = message(error)
    await getDb()
      .update(schema.modelFiles)
      .set({
        slicerMeta: null,
        slicerMetaVersion: SLICER_META_VERSION,
        slicerMetaError: text.slice(0, 500),
      })
      .where(unchanged)
    console.warn(`[slicer-meta] could not read ${file.filename}: ${text}`)
  }
}

/** A project larger than this is read as having no plates rather than held in memory. */
const MAX_PLATES_SOURCE_BYTES = 256 * 1024 * 1024

/**
 * The plates of a 3MF project, so the queue can offer a request per plate.
 * A file that cannot be read, or is too large to, is recorded as having
 * none: the slice job reads the plates again from its own copy anyway.
 */
async function readPlates(context: FileContext): Promise<void> {
  const { file, storage, relativePath } = context
  let plates: ProjectPlate[] = []
  try {
    if ((file.size ?? 0) <= MAX_PLATES_SOURCE_BYTES) {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of await storage.createReadStream(relativePath)) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        total += bytes.byteLength
        if (total > MAX_PLATES_SOURCE_BYTES) throw new Error('too large to read for plates')
        chunks.push(bytes)
      }
      plates = readProjectPlates(new Uint8Array(Buffer.concat(chunks, total)))
    }
  } catch (error) {
    console.warn(`[plates] could not read ${file.filename}: ${message(error)}`)
  }
  await getDb()
    .update(schema.modelFiles)
    .set({ plates, platesVersion: PLATES_VERSION })
    .where(
      and(
        eq(schema.modelFiles.id, file.id),
        eq(schema.modelFiles.size, file.size),
        sql`${schema.modelFiles.mtimeMs} IS NOT DISTINCT FROM ${file.mtimeMs}`,
      ),
    )
}

/**
 * sha256 of the file contents.
 *
 * Streamed, so a 6 GB STL hashes in constant memory. Lowest priority of the
 * three jobs: nothing user-facing depends on it. It exists to power duplicate
 * detection and rename detection — which is what lets someone reorganise
 * their library without losing tags and thumbnails.
 */
export async function handleFileDigest(payload: JobPayload<typeof JOB.fileDigest>): Promise<void> {
  const context = await loadFile(payload.fileId)
  if (!context) return

  const { file, storage, relativePath } = context

  try {
    const stream = await storage.createReadStream(relativePath)
    const hash = createHash('sha256')
    for await (const chunk of stream) hash.update(chunk as Buffer)
    const digest = hash.digest('hex')

    await getDb().update(schema.modelFiles).set({ digest }).where(eq(schema.modelFiles.id, file.id))

    // Only a file that had no digest before is a candidate: one whose content
    // changed already had a digest, and re-matching it against something
    // "missing" would misfile an edit as a rename.
    if (file.digest === null) {
      await resolveRename(file, digest)
    }
  } catch (error) {
    console.warn(`[digest] ${file.filename}: ${message(error)}`)
  }
}

/**
 * Matches a brand-new file row against a missing one in the same model with
 * identical (size, digest), and folds them into a single row.
 *
 * The scan can't do this itself: at scan time the new file has no digest yet
 * — only mtime and size, which are exactly the values that collide across the
 * many identically-sized parts a print library contains (a plate of the same
 * screw, presupported and unsupported variants of the same body). Content
 * hashing is the only signal precise enough to trust, and it only exists once
 * this job has run.
 *
 * The MISSING row survives — it already carries a real thumbnail, analysis
 * and digest — and adopts the new row's current name and path-derived fields.
 * The just-inserted row is discarded once its identity has been folded in.
 * Two matches means an ambiguous rename (say, two identical spare parts
 * renamed at once) and is left alone rather than guessed at.
 */
async function resolveRename(
  fresh: typeof schema.modelFiles.$inferSelect,
  digest: string,
): Promise<void> {
  const db = getDb()

  const candidates = await db
    .select()
    .from(schema.modelFiles)
    .where(
      and(
        eq(schema.modelFiles.modelId, fresh.modelId),
        isNotNull(schema.modelFiles.missingAt),
        eq(schema.modelFiles.digest, digest),
        eq(schema.modelFiles.size, fresh.size),
      ),
    )
    .limit(2)

  if (candidates.length !== 1) return
  const previous = candidates[0]!

  await db.transaction(async (tx) => {
    /*
     * Deleted first, not second: (model_id, filename) is unique, and until
     * this row is gone the update below — giving `previous` that same
     * filename — would collide with the row it is about to replace.
     */
    await tx.delete(schema.modelFiles).where(eq(schema.modelFiles.id, fresh.id))

    await tx
      .update(schema.modelFiles)
      .set({
        filename: fresh.filename,
        extension: fresh.extension,
        mediaType: fresh.mediaType,
        category: fresh.category,
        previewable: fresh.previewable,
        presupported: fresh.presupported,
        size: fresh.size,
        mtimeMs: fresh.mtimeMs,
        etag: fresh.etag,
        lastSeenAt: fresh.lastSeenAt,
        missingAt: null,
      })
      .where(eq(schema.modelFiles.id, previous.id))
  })

  console.log(`[digest] treated "${fresh.filename}" as a rename of a missing file, id kept`)
}

async function recordFailure(
  fileId: string,
  stateColumn: 'analysisState' | 'thumbState',
  errorColumn: 'analysisError' | 'thumbError',
  error: unknown,
): Promise<void> {
  const text = message(error)
  /*
   * Recorded as failed rather than rethrown. A malformed mesh will not parse
   * on the fourth attempt, and letting the queue retry it forever starves
   * every other file behind it. The reason is stored so the health dashboard
   * can show what went wrong.
   */
  await getDb()
    .update(schema.modelFiles)
    .set({ [stateColumn]: 'failed', [errorColumn]: text.slice(0, 500) })
    .where(eq(schema.modelFiles.id, fileId))

  if (!(error instanceof MeshParseError)) {
    console.warn(`[${stateColumn}] unexpected failure on ${fileId}: ${text}`)
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
