// @covers PRINTER-003
// @contract core/slicing
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { isMultiPlate, parsePlates, plateLabel, readProjectPlates } from './project-plates'

/** As Anycubic Slicer Next and OrcaSlicer write it, trimmed to what is read. */
const settings = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="2">
    <metadata key="name" value="Base.stl"/>
    <part id="1" subtype="normal_part"><metadata key="name" value="Base.stl"/></part>
  </object>
  <object id="5">
    <metadata key="name" value="Drawer &amp; handle"/>
  </object>
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="plater_name" value=""/>
    <model_instance><metadata key="object_id" value="5"/></model_instance>
    <model_instance><metadata key="object_id" value="5"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Base"/>
    <model_instance><metadata key="object_id" value="2"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="3"/>
    <metadata key="plater_name" value="Spare"/>
  </plate>
</config>`

describe('project plates', () => {
  it('lists the plates in order, with the objects on each', () => {
    expect(parsePlates(settings)).toEqual([
      { index: 1, name: 'Base', objects: ['Base'] },
      { index: 2, name: null, objects: ['Drawer & handle'] },
    ])
  })

  it('leaves out an empty plate, which the slicer refuses', () => {
    expect(parsePlates(settings).map((plate) => plate.index)).not.toContain(3)
  })

  it('reads the plates out of the 3MF', () => {
    const file = zipSync({
      '3D/3dmodel.model': strToU8('<model/>'),
      'Metadata/model_settings.config': strToU8(settings),
    })
    expect(readProjectPlates(file)).toHaveLength(2)
  })

  it.each([
    { case: 'a bare 3MF', file: zipSync({ '3D/3dmodel.model': strToU8('<model/>') }) },
    { case: 'a file that is not a zip', file: strToU8('solid cube') },
  ])('finds no plates in $case', ({ file }) => {
    expect(readProjectPlates(file)).toEqual([])
  })

  it('names a plate by its name, or else by what is on it', () => {
    const [base, drawer] = parsePlates(settings)
    expect(plateLabel(base!)).toBe('Plate 1: Base')
    expect(plateLabel(drawer!)).toBe('Plate 2 (Drawer & handle)')
    expect(plateLabel({ index: 7, name: null, objects: [] })).toBe('Plate 7')
  })

  it('splits only a project with more than one plate', () => {
    expect(isMultiPlate(parsePlates(settings))).toBe(true)
    expect(isMultiPlate(parsePlates(settings).slice(0, 1))).toBe(false)
    expect(isMultiPlate(null)).toBe(false)
  })
})
