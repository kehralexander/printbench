import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Where print-time slices are kept: DATA_DIR/sliced/<slice id>.gcode.
 *
 * Not the library. A library may be mounted read-only, is the user's own
 * folder, and a slice for one printer is not something to file next to the
 * model. Not the preview store either: a slice is input to a printer, not a
 * picture, and clearing previews must never take a queued print with it.
 *
 * Web and worker share DATA_DIR, as they do for previews and photos: the
 * worker writes, the web reads one back to upload it.
 */

const SLICE_KEY = /^[0-9a-f-]{36}\.gcode$/

export function sliceKey(sliceId: string): string {
  return `${sliceId}.gcode`
}

export class SliceStore {
  readonly root: string

  constructor(dataDir = process.env.DATA_DIR) {
    this.root = path.join(resolveDataDir(dataDir), 'sliced')
  }

  absolutePath(key: string): string {
    if (!SLICE_KEY.test(key)) throw new Error(`Refusing to use a malformed slice key: ${key}`)
    return path.join(this.root, key)
  }

  /** Moves a finished file in, by copy and rename so a reader never sees half of it. */
  async put(key: string, fromPath: string): Promise<number> {
    const target = this.absolutePath(key)
    await mkdir(this.root, { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    await copyFile(fromPath, temporary)
    try {
      await rename(temporary, target)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
    return (await stat(target)).size
  }

  async read(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.absolutePath(key))
    } catch {
      return null
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.absolutePath(key), { force: true })
  }
}

let shared: SliceStore | undefined

export function getSliceStore(): SliceStore {
  shared ??= new SliceStore()
  return shared
}

/** The preview store's rule: a relative DATA_DIR is relative to the repository root. */
function resolveDataDir(configured: string | undefined): string {
  const value = configured ?? './data'
  if (path.isAbsolute(value)) return value
  // packages/core/src/slicing -> repository root
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(path.resolve(here, '../../../..'), value)
}
