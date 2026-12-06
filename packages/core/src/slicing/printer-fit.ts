/**
 * Which printers a queued file may go to.
 *
 * G-code is not portable. It carries one machine's start code, bed size,
 * nozzle and limits, and on another machine it ranges from a failed print to a
 * nozzle driven into the bed. So the queue is printer-aware:
 *
 *   a slice PrintBench made     only the printer it was sliced for
 *   G-code from the library     printers of the model it names, or of no
 *                               stated model; never a different model
 *   a mesh or project (3MF)     sliced first, for any printer that has slicing
 *                               set up; never sent as it is, because no
 *                               printer we talk to prints a 3MF
 *
 * "Model" is the slicer's `printer_model`, which Orca, Bambu Studio, Anycubic
 * Slicer Next and PrusaSlicer all write into the G-code. A printer or file that
 * does not say refuses nothing: unknown is not a mismatch.
 */

import type { HostSlicing } from '@pb/db'
import { canSendToPrinter } from '../services/print-hosts'

/** Files the slicer is given to turn into G-code. */
export const SLICEABLE_EXTENSIONS: readonly string[] = ['3mf', 'stl', 'obj']

export function canSlice(extension: string | null | undefined): boolean {
  return SLICEABLE_EXTENSIONS.includes((extension ?? '').toLowerCase().replace(/^\./, ''))
}

export interface FitHost {
  id: string
  name: string
  printerModel: string | null
  slicing: HostSlicing | null
}

export interface FitFile {
  extension: string | null
  /** From the G-code's own config, when the file is G-code that says. */
  printerModel: string | null
  /** Plain G-code a printer runs as it is. */
  sendable: boolean
  /**
   * A project of several plates not yet split into a request per plate: it is
   * sliced a plate at a time, so it is split first.
   */
  needsSplit?: boolean
}

export interface FitSlice {
  hostId: string
  status: 'queued' | 'slicing' | 'done' | 'failed'
}

export interface PrinterFit {
  /** Printers the file (or its finished slice) can be sent to as it is. */
  send: string[]
  /** Printers it can be sliced for, here and now. */
  slice: string[]
  /** Printers left out, and why, for saying so instead of hiding them. */
  refused: { hostId: string; reason: string }[]
  /** Slicing waits on splitting the request into one per plate. */
  needsSplit: boolean
}

export const NO_SLICING =
  'It has to be sliced first, and this printer has no slicing set up (Admin → Printers).'

/** "Anycubic  Kobra X" and "anycubic kobra x" are one model. */
export function sameModel(a: string | null, b: string | null): boolean | null {
  if (!a?.trim() || !b?.trim()) return null
  const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ')
  return norm(a) === norm(b)
}

export function printerFit(
  file: FitFile | null,
  slice: FitSlice | null,
  hosts: readonly FitHost[],
): PrinterFit {
  const fit: PrinterFit = { send: [], slice: [], refused: [], needsSplit: false }
  if (!file) return fit
  fit.needsSplit = !!file.needsSplit && canSlice(file.extension)
  const sliceable = canSlice(file.extension) && !fit.needsSplit

  for (const host of hosts) {
    if (sliceable && host.slicing) fit.slice.push(host.id)

    if (slice && slice.status !== 'failed') {
      // Sliced already: that slice goes to its own printer and nowhere else.
      if (host.id === slice.hostId) {
        if (slice.status === 'done') fit.send.push(host.id)
      } else {
        fit.refused.push({ hostId: host.id, reason: 'Sliced for another printer.' })
      }
      continue
    }

    if (canSlice(file.extension)) {
      // Sliced for it instead, or, without slicing set up, not printable there.
      if (!host.slicing) fit.refused.push({ hostId: host.id, reason: NO_SLICING })
      continue
    }
    if (!file.sendable) continue
    if (sameModel(file.printerModel, host.printerModel) === false) {
      fit.refused.push({
        hostId: host.id,
        reason: `Sliced for ${file.printerModel}, not ${host.printerModel}.`,
      })
      continue
    }
    fit.send.push(host.id)
  }
  return fit
}

/** The same rule for a queue request, as request-service reads one. */
export function requestPrinterFit(
  request: {
    modelFileId: string | null
    fileExtension: string | null
    filePrinterModel: string | null
    slice: FitSlice | null
    plate?: number | null
    filePlates?: readonly unknown[] | null
  },
  hosts: readonly FitHost[],
): PrinterFit {
  if (!request.modelFileId || !request.fileExtension) {
    return { send: [], slice: [], refused: [], needsSplit: false }
  }
  return printerFit(
    {
      extension: request.fileExtension,
      printerModel: request.filePrinterModel,
      sendable: canSendToPrinter(request.fileExtension),
      needsSplit: request.plate == null && (request.filePlates?.length ?? 0) > 1,
    },
    request.slice,
    hosts,
  )
}
