// @contract core/slicing
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fitsMachine, ProfileError, ProfileLibrary } from './profiles'

// The shape of Orca-family profiles: a common base per vendor, and the
// instantiable profiles a user picks building on it.
const profiles = [
  {
    vendor: 'Anycubic',
    data: { type: 'process', name: 'fdm_process_common', layer_height: '0.2', wall_loops: '2' },
  },
  {
    vendor: 'Other',
    data: { type: 'process', name: 'fdm_process_common', layer_height: '0.3', wall_loops: '9' },
  },
  {
    vendor: 'Anycubic',
    data: {
      type: 'process',
      name: '0.20mm Standard @Anycubic KobraX',
      inherits: 'fdm_process_common',
      instantiation: 'true',
      wall_loops: '3',
      compatible_printers: ['Anycubic Kobra X 0.4 nozzle'],
    },
  },
  {
    vendor: 'Anycubic',
    data: {
      type: 'machine',
      name: 'Anycubic Kobra X 0.4 nozzle',
      instantiation: 'true',
      printer_model: 'Anycubic Kobra X',
      nozzle_diameter: ['0.4'],
      default_print_profile: '0.20mm Standard @Anycubic KobraX',
      default_filament_profile: ['Anycubic PLA @Anycubic KobraX'],
    },
  },
  {
    vendor: 'Anycubic',
    data: {
      type: 'filament',
      name: 'Broken',
      inherits: 'missing parent',
      instantiation: 'true',
    },
  },
]

describe('slicer profiles', () => {
  const library = ProfileLibrary.from(profiles)

  it('folds the parent into a profile, from its own vendor, child values winning', () => {
    const flat = library.resolve('process', '0.20mm Standard @Anycubic KobraX')
    expect(flat).toMatchObject({ layer_height: '0.2', wall_loops: '3' })
    expect(flat).not.toHaveProperty('inherits')
  })

  it('refuses a profile it does not have, or one whose parent is missing', () => {
    expect(() => library.resolve('machine', 'Kobra 9')).toThrow(ProfileError)
    expect(() => library.resolve('filament', 'Broken')).toThrow(/missing parent/)
  })

  it('refuses an inheritance loop instead of recursing forever', () => {
    const looped = ProfileLibrary.from([
      { vendor: 'A', data: { type: 'process', name: 'a', inherits: 'b' } },
      { vendor: 'A', data: { type: 'process', name: 'b', inherits: 'a' } },
    ])
    expect(() => looped.resolve('process', 'a')).toThrow(/inherits from itself/)
  })

  it('offers only the profiles a user could pick, and leaves out broken ones', () => {
    const catalog = library.catalog(new Date('2026-12-06T00:00:00Z'))
    expect(catalog.machines).toEqual([
      {
        name: 'Anycubic Kobra X 0.4 nozzle',
        vendor: 'Anycubic',
        printerModel: 'Anycubic Kobra X',
        nozzleMm: 0.4,
        defaultProcess: '0.20mm Standard @Anycubic KobraX',
        defaultFilament: 'Anycubic PLA @Anycubic KobraX',
      },
    ])
    expect(catalog.processes.map((p) => [p.name, p.layerHeightMm])).toEqual([
      ['0.20mm Standard @Anycubic KobraX', 0.2],
    ])
    expect(catalog.filaments).toEqual([])
  })

  it('matches a profile to the machines it names, or to any when it names none', () => {
    expect(fitsMachine({ compatible: ['Anycubic Kobra X 0.4 nozzle'] }, 'Anycubic Kobra 4')).toBe(
      false,
    )
    expect(fitsMachine({ compatible: [] }, 'Anycubic Kobra 4')).toBe(true)
  })

  describe('from a folder', () => {
    let dir: string
    beforeAll(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'pb-profiles-'))
      await mkdir(path.join(dir, 'Anycubic', 'process'), { recursive: true })
      for (const [i, profile] of profiles.slice(0, 4).entries()) {
        const folder = path.join(dir, profile.vendor, profile.data.type)
        await mkdir(folder, { recursive: true })
        await writeFile(path.join(folder, `${i}.json`), JSON.stringify(profile.data))
      }
      await writeFile(path.join(dir, 'Anycubic', 'process', 'notes.json'), '{ not json')
    })
    afterAll(() => rm(dir, { recursive: true, force: true }))

    it('reads the vendor from the folder, as the slicer lays it out', async () => {
      const loaded = await ProfileLibrary.load(dir)
      expect(loaded.resolve('process', '0.20mm Standard @Anycubic KobraX')).toMatchObject({
        layer_height: '0.2',
        wall_loops: '3',
      })
    })

    it('says so when the folder is not there', async () => {
      await expect(ProfileLibrary.load(path.join(dir, 'nope'))).rejects.toThrow(ProfileError)
    })
  })
})
