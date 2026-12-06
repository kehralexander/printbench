// @covers PRINTER-002
// @contract core/slicing
// @bug 78ec6ea
import { describe, expect, it } from 'vitest'
import { NO_SLICING, printerFit, requestPrinterFit, type FitHost } from './printer-fit'

const slicing = { machine: 'Anycubic Kobra X 0.4 nozzle', process: 'p', filament: 'f' }
const kobraX: FitHost = { id: 'x', name: 'Kobra X', printerModel: 'Anycubic Kobra X', slicing }
const kobra4: FitHost = {
  id: '4',
  name: 'Kobra 4',
  printerModel: 'Anycubic Kobra 4',
  slicing: { ...slicing, machine: 'Anycubic Kobra 4 0.4 nozzle' },
}
const plain: FitHost = { id: 'p', name: 'Plain', printerModel: null, slicing: null }
const hosts = [kobraX, kobra4, plain]

describe('printer fit', () => {
  it.each([
    {
      case: 'a 3MF is sliced for printers set up for it, and never sent as it is',
      file: { extension: '3mf', printerModel: null, sendable: false },
      slice: null,
      send: [],
      sliceFor: ['x', '4'],
    },
    {
      case: 'G-code from the library skips a printer of another model',
      file: { extension: 'gcode', printerModel: 'Anycubic Kobra X', sendable: true },
      slice: null,
      send: ['x', 'p'],
      sliceFor: [],
    },
    {
      case: 'G-code that names no model goes anywhere',
      file: { extension: 'gcode', printerModel: null, sendable: true },
      slice: null,
      send: ['x', '4', 'p'],
      sliceFor: [],
    },
    {
      case: 'a finished slice goes only to its printer',
      file: { extension: '3mf', printerModel: null, sendable: false },
      slice: { hostId: '4', status: 'done' as const },
      send: ['4'],
      sliceFor: ['x', '4'],
    },
    {
      case: 'a slice still running goes nowhere yet',
      file: { extension: '3mf', printerModel: null, sendable: false },
      slice: { hostId: '4', status: 'slicing' as const },
      send: [],
      sliceFor: ['x', '4'],
    },
    {
      case: 'a failed slice ties the file to nothing',
      file: { extension: '3mf', printerModel: null, sendable: false },
      slice: { hostId: '4', status: 'failed' as const },
      send: [],
      sliceFor: ['x', '4'],
    },
    {
      case: 'a PLY is neither sliced nor sent',
      file: { extension: 'ply', printerModel: null, sendable: false },
      slice: null,
      send: [],
      sliceFor: [],
    },
  ])('$case', ({ file, slice, send, sliceFor }) => {
    const fit = printerFit(file, slice, hosts)
    expect(fit.send).toEqual(send)
    expect(fit.slice).toEqual(sliceFor)
  })

  it('says why a printer was left out', () => {
    const fit = printerFit(
      { extension: 'gcode', printerModel: 'Anycubic Kobra X', sendable: true },
      null,
      hosts,
    )
    expect(fit.refused).toEqual([
      { hostId: '4', reason: 'Sliced for Anycubic Kobra X, not Anycubic Kobra 4.' },
    ])
  })

  it('says a 3MF needs slicing set up, rather than send it to a printer without', () => {
    const fit = requestPrinterFit(
      { modelFileId: 'f', fileExtension: '3mf', filePrinterModel: null, slice: null, plate: 1 },
      [plain],
    )
    expect(fit.send).toEqual([])
    expect(fit.slice).toEqual([])
    expect(fit.refused).toEqual([{ hostId: 'p', reason: NO_SLICING }])
  })

  it('treats a model written differently as the same model', () => {
    const fit = printerFit(
      { extension: 'gcode', printerModel: 'anycubic  kobra x', sendable: true },
      null,
      [kobraX],
    )
    expect(fit.send).toEqual(['x'])
  })

  it('offers nothing for a request without a file', () => {
    const fit = requestPrinterFit(
      { modelFileId: null, fileExtension: null, filePrinterModel: null, slice: null },
      hosts,
    )
    expect(fit).toEqual({ send: [], slice: [], refused: [], needsSplit: false })
  })

  it('asks for a split before slicing a project with several plates', () => {
    const plates = [1, 2].map((index) => ({ index, name: null, objects: [] }))
    const request = {
      modelFileId: 'f',
      fileExtension: '3mf',
      filePrinterModel: null,
      slice: null,
      filePlates: plates,
    }
    const whole = requestPrinterFit({ ...request, plate: null }, hosts)
    expect(whole.needsSplit).toBe(true)
    expect(whole.slice).toEqual([])
    const one = requestPrinterFit({ ...request, plate: 2 }, hosts)
    expect(one.needsSplit).toBe(false)
    expect(one.slice).toEqual(['x', '4'])
  })
})
