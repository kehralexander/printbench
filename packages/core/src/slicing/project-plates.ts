import { strFromU8, unzipSync } from 'fflate'
import type { ProjectPlate } from '@pb/db'

/**
 * The plates of a slicer project.
 *
 * OrcaSlicer, Bambu Studio and Anycubic Slicer Next save a 3MF with several
 * build plates, and their CLI slices one plate at a time (`--slice N`). The
 * plates are listed in `Metadata/model_settings.config`:
 *
 *   <plate>
 *     <metadata key="plater_id" value="2"/>
 *     <metadata key="plater_name" value="Lid"/>
 *     <model_instance><metadata key="object_id" value="10"/>…</model_instance>
 *   </plate>
 *
 * and the objects they hold under `<object id="10"><metadata key="name" …/>`.
 * The file is written by the slicer, never by hand, so a pattern read is
 * enough and keeps an XML parser out of core.
 */

/** Bump when the reader learns more, so every 3MF is read again. */
export const PLATES_VERSION = 1

/** Not a plate count anyone prints by hand; also bounds a hostile file. */
const MAX_PLATES = 100
const MAX_OBJECTS_NAMED = 8

export function readProjectPlates(data: Uint8Array): ProjectPlate[] {
  let settings: Uint8Array | undefined
  try {
    settings = unzipSync(data, {
      filter: (file) => file.name === 'Metadata/model_settings.config',
    })['Metadata/model_settings.config']
  } catch {
    return []
  }
  if (!settings) return []
  return parsePlates(strFromU8(settings))
}

export function parsePlates(xml: string): ProjectPlate[] {
  const objectNames = new Map<string, string>()
  for (const match of xml.matchAll(/<object\s+id="([^"]+)"\s*>([\s\S]*?)<\/object>/g)) {
    const name = metadata(match[2]!, 'name')
    if (name) objectNames.set(match[1]!, name)
  }

  const plates: ProjectPlate[] = []
  for (const match of xml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
    const body = match[1]!
    const index = Number(metadata(body, 'plater_id'))
    if (!Number.isInteger(index) || index < 1) continue
    const ids = [...body.matchAll(/<model_instance>([\s\S]*?)<\/model_instance>/g)]
      .map((instance) => metadata(instance[1]!, 'object_id'))
      .filter((id): id is string => !!id)
    // An empty plate is one the slicer refuses: "nothing to be sliced".
    if (ids.length === 0) continue
    const objects = [...new Set(ids.map((id) => objectNames.get(id)).filter((n) => !!n))]
      .map((name) => name!.replace(/\.(stl|obj|3mf|step|stp)$/i, ''))
      .slice(0, MAX_OBJECTS_NAMED)
    plates.push({ index, name: metadata(body, 'plater_name') || null, objects })
    if (plates.length >= MAX_PLATES) break
  }
  return plates.sort((a, b) => a.index - b.index)
}

function metadata(xml: string, key: string): string | null {
  const match = new RegExp(`<metadata\\s+key="${key}"\\s+value="([^"]*)"`).exec(xml)
  return match ? unescape(match[1]!).trim() : null
}

function unescape(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** "Plate 2: Lid", or "Plate 2 (Base, Cup)" when the designer did not name it. */
export function plateLabel(plate: ProjectPlate): string {
  if (plate.name) return `Plate ${plate.index}: ${plate.name}`
  const objects = plate.objects.slice(0, 3).join(', ')
  return objects ? `Plate ${plate.index} (${objects})` : `Plate ${plate.index}`
}

/** A file splits into one request per plate when it has more than one. */
export function isMultiPlate(plates: readonly ProjectPlate[] | null | undefined): boolean {
  return (plates?.length ?? 0) > 1
}
