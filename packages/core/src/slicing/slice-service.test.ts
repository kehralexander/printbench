// @covers PRINTER-002 PRINTER-003
// @contract core/slicing
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createDb, type HostSlicing } from '@pb/db'
import { trackPrinter } from '../services/printer-tracking'
import {
  createRequest,
  getRequest,
  QUEUE_ORDER,
  splitRequestByPlate,
} from '../services/request-service'
import type { SlicerCatalog } from './profiles'
import {
  claimSlice,
  completeSlice,
  createSlice,
  failSlice,
  getSlicerCatalog,
  publishSlicerCatalog,
  SliceValidationError,
} from './slice-service'

/**
 * Slices in the database: what binds a request to one printer, and how a
 * printer printing a slice is traced back to the 3MF it was made from.
 */

const LIB = '5c1ce000-0000-4000-8000-000000000001'
const MODEL = '5c1ce000-0000-4000-8000-000000000002'
const KOBRA_X = '5c1ce000-0000-4000-8000-000000000003'
const PLAIN = '5c1ce000-0000-4000-8000-000000000004'

const machine = 'Anycubic Kobra X 0.4 nozzle'
const slicing: HostSlicing = {
  machine,
  process: '0.20mm Standard @Anycubic KobraX',
  filament: 'Anycubic PLA @Anycubic KobraX',
}
const catalog: SlicerCatalog = {
  machines: [
    {
      name: machine,
      vendor: 'Anycubic',
      printerModel: 'Anycubic Kobra X',
      nozzleMm: 0.4,
      defaultProcess: slicing.process,
      defaultFilament: slicing.filament,
    },
  ],
  processes: [
    { name: slicing.process, vendor: 'Anycubic', compatible: [machine], layerHeightMm: 0.2 },
    {
      name: '0.20mm Standard @Anycubic Kobra4',
      vendor: 'Anycubic',
      compatible: ['Anycubic Kobra 4 0.4 nozzle'],
      layerHeightMm: 0.2,
    },
  ],
  filaments: [{ name: slicing.filament, vendor: 'Anycubic', compatible: [], type: 'PLA' }],
  scannedAt: '2026-12-06T00:00:00.000Z',
}
const facts = {
  printerModel: 'Anycubic Kobra X',
  estimatedMin: 42,
  filamentG: 3.5,
  slicerVersion: 'AnycubicSlicerNext 2.0.0.5',
}

const plates = [
  { index: 1, name: 'Base', objects: ['base'] },
  { index: 2, name: null, objects: ['drawer', 'handle'] },
  { index: 4, name: 'Lid', objects: ['lid'] },
]

describe('print-time slices', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']
  let projectId = ''
  let meshId = ''
  let organiserId = ''
  let previous: SlicerCatalog | null = null

  beforeAll(async () => {
    ;({ pool, db } = createDb())
    previous = await getSlicerCatalog(db)
    await cleanup()
    await db.execute(sql`
      INSERT INTO libraries (id, name, kind, backend, path)
      VALUES (${LIB}, 'Slicing', 'managed', 'local', '/nonexistent/slicing')`)
    await db.execute(sql`
      INSERT INTO models (id, library_id, path, name, slug, public_id)
      VALUES (${MODEL}, ${LIB}, 'Cube', 'Cube', 'cube', 'slc-cube')`)
    const file = async (filename: string, extension: string) =>
      (
        await db.execute<{ id: string }>(sql`
          INSERT INTO model_files (model_id, filename, extension, category, size)
          VALUES (${MODEL}, ${filename}, ${extension}, 'model', 100)
          RETURNING id`)
      ).rows[0]!.id
    projectId = await file('Cube (two colour).3mf', '3mf')
    meshId = await file('cube.ply', 'ply')
    organiserId = await file('Organiser.3mf', '3mf')
    await db.execute(sql`
      UPDATE model_files SET plates = ${JSON.stringify(plates)}::jsonb, plates_version = 1
      WHERE id = ${organiserId}`)
  })

  beforeEach(async () => {
    await db.execute(sql`DELETE FROM print_requests`)
    await db.execute(sql`DELETE FROM print_hosts WHERE id IN (${KOBRA_X}, ${PLAIN})`)
    await db.execute(sql`
      INSERT INTO print_hosts (id, name, protocol, endpoint, printer_model, slicing)
      VALUES (${KOBRA_X}, 'Kobra X', 'moonraker', 'http://kx:7125', 'Anycubic Kobra X',
              ${JSON.stringify(slicing)}::jsonb),
             (${PLAIN}, 'Plain', 'moonraker', 'http://plain:7125', NULL, NULL)`)
    await publishSlicerCatalog(db, catalog)
  })

  afterAll(async () => {
    await cleanup()
    await publishSlicerCatalog(db, previous)
    await pool.end()
  })

  async function cleanup() {
    await db.execute(sql`DELETE FROM print_requests`)
    await db.execute(sql`DELETE FROM print_hosts WHERE id IN (${KOBRA_X}, ${PLAIN})`)
    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIB}`)
  }

  const request = (estimatedMin: number | null = null) =>
    createRequest(
      db,
      {
        title: 'Cube for Sam',
        requestedBy: 'Sam',
        modelId: MODEL,
        modelFileId: projectId,
        quantity: 1,
        estimatedMin,
        filaments: [{ material: 'PLA' }],
      },
      null,
    )

  const slice = (requestId: string | null) =>
    createSlice(db, {
      modelFileId: projectId,
      requestId,
      hostId: KOBRA_X,
      userId: null,
    })

  it('binds a request to the printer it is sliced for, and fills its time when done', async () => {
    const { id: requestId } = await request()
    const { id } = await slice(requestId)
    expect((await getRequest(db, requestId))?.slice).toMatchObject({
      id,
      status: 'queued',
      hostId: KOBRA_X,
      hostName: 'Kobra X',
      processProfile: slicing.process,
    })

    expect(await claimSlice(db, id)).toMatchObject({ status: 'slicing' })
    await completeSlice(db, id, { sizeBytes: 1234, facts })
    const after = await getRequest(db, requestId)
    expect(after?.slice).toMatchObject({ status: 'done', estimatedMin: 42, filamentG: 3.5 })
    expect(after?.estimatedMin).toBe(42)
  })

  it('keeps an estimate somebody gave over the slicer’s', async () => {
    const { id: requestId } = await request(90)
    const { id } = await slice(requestId)
    await completeSlice(db, id, { sizeBytes: 1, facts })
    expect((await getRequest(db, requestId))?.estimatedMin).toBe(90)
  })

  it('slices a job once, however often it is delivered', async () => {
    const { id } = await slice(null)
    expect(await claimSlice(db, id)).not.toBeNull()
    expect(await claimSlice(db, id)).toBeNull()
    // A worker that died mid-slice leaves it taken; it is taken again once stale.
    expect(await claimSlice(db, id, 0)).not.toBeNull()
  })

  it('replaces a request’s slice when it is sliced again, handing back the old G-code', async () => {
    const { id: requestId } = await request()
    const first = await slice(requestId)
    await completeSlice(db, first.id, { sizeBytes: 1, facts })
    const second = await slice(requestId)
    expect(second.replacedKeys).toEqual([`${first.id}.gcode`])
    expect((await getRequest(db, requestId))?.slice?.id).toBe(second.id)
  })

  it('keeps the slicer’s reason when a slice fails', async () => {
    const { id: requestId } = await request()
    const { id } = await slice(requestId)
    await failSlice(db, id, 'The model is outside the plate.')
    expect((await getRequest(db, requestId))?.slice).toMatchObject({
      status: 'failed',
      error: 'The model is outside the plate.',
    })
  })

  it.each([
    {
      case: 'a printer without slicing set up',
      input: { hostId: PLAIN },
      error: /Plain has no slicing set up/,
    },
    {
      case: 'a profile made for another machine',
      input: { process: '0.20mm Standard @Anycubic Kobra4' },
      error: /is not made for Anycubic Kobra X/,
    },
    {
      case: 'a file the slicer cannot read',
      input: { modelFileId: 'mesh' },
      error: /Only a 3MF, STL or OBJ/,
    },
  ])('refuses to slice for $case', async ({ input, error }) => {
    const { modelFileId, ...rest } = input as { modelFileId?: string }
    await expect(
      createSlice(db, {
        modelFileId: modelFileId ? meshId : projectId,
        requestId: null,
        hostId: KOBRA_X,
        userId: null,
        ...rest,
      }),
    ).rejects.toThrow(error)
  })

  it('refuses to slice when the worker has no slicer', async () => {
    await publishSlicerCatalog(db, null)
    await expect(slice(null)).rejects.toThrow(SliceValidationError)
    await expect(slice(null)).rejects.toThrow(/No slicer is set up/)
  })

  it('puts the request on the printer when the printer starts its slice', async () => {
    const { id: requestId } = await request()
    const { id } = await slice(requestId)
    await completeSlice(db, id, { sizeBytes: 1, facts })
    const [{ remote_name }] = (
      await db.execute<{ remote_name: string }>(
        sql`SELECT remote_name FROM print_slices WHERE id = ${id}`,
      )
    ).rows as [{ remote_name: string }]
    expect(remote_name).toMatch(/^Cube_two_colour_[0-9a-f]{8}\.gcode$/)

    await trackPrinter(
      db,
      { id: KOBRA_X, name: 'Kobra X' },
      {
        state: 'printing',
        busy: true,
        filename: `/data/gcodes/${remote_name}`,
        progress: 0.1,
        elapsedSec: 60,
      },
      new Date(),
    )
    expect(await getRequest(db, requestId)).toMatchObject({ status: 'printing' })
  })

  describe('a project with several plates', () => {
    const organiser = () =>
      createRequest(
        db,
        {
          title: 'Organiser',
          requestedBy: 'Sam',
          notes: 'Matte black please',
          modelId: MODEL,
          modelFileId: organiserId,
          quantity: 2,
          estimatedMin: 300,
          filaments: [{ material: 'PETG', grams: 120 }],
        },
        null,
      )

    it('is sliced only once it is split, one request per plate', async () => {
      const { id } = await organiser()
      await expect(
        createSlice(db, { modelFileId: organiserId, requestId: id, hostId: KOBRA_X, userId: null }),
      ).rejects.toThrow(/has 3 plates. Split the request/)

      const { ids } = await splitRequestByPlate(db, id)
      expect(ids[0]).toBe(id)
      const split = await Promise.all(ids.map((requestId) => getRequest(db, requestId)))
      expect(split.map((r) => [r?.title, r?.plate])).toEqual([
        ['Organiser · Base', 1],
        ['Organiser · Plate 2', 2],
        ['Organiser · Lid', 4],
      ])
      // The plates queue in order, where the request was.
      const queued = await db.execute<{ id: string }>(
        sql`SELECT r.id FROM print_requests r ORDER BY ${QUEUE_ORDER}`,
      )
      expect(queued.rows.map((row) => row.id)).toEqual(ids)
      for (const r of split) {
        expect(r).toMatchObject({ notes: 'Matte black please', quantity: 2, estimatedMin: null })
        // Weighed for the whole project, so wrong for any one plate.
        expect(r?.filaments).toMatchObject([{ material: 'PETG', grams: null }])
      }

      const { id: sliceId } = await createSlice(db, {
        modelFileId: organiserId,
        requestId: ids[2]!,
        hostId: KOBRA_X,
        userId: null,
      })
      const [row] = (
        await db.execute<{ plate: number; remote_name: string }>(
          sql`SELECT plate, remote_name FROM print_slices WHERE id = ${sliceId}`,
        )
      ).rows
      expect(row?.plate).toBe(4)
      expect(row?.remote_name).toMatch(/^Organiser_p4_[0-9a-f]{8}\.gcode$/)
    })

    it('splits a request once, and only before it is printed', async () => {
      const { id } = await organiser()
      await splitRequestByPlate(db, id)
      await expect(splitRequestByPlate(db, id)).rejects.toThrow(/one plate already/)

      const { id: started } = await organiser()
      await db.execute(sql`UPDATE print_requests SET prints_done = 1 WHERE id = ${started}`)
      await expect(splitRequestByPlate(db, started)).rejects.toThrow(/not been printed/)

      const { id: single } = await request()
      await expect(splitRequestByPlate(db, single)).rejects.toThrow(/not a project with several/)
    })
  })
})
