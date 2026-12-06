import { spawn } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { constants } from 'node:os'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { parseGcodeDetails } from '../slicer/gcode-details'
import { parseGcodeMetadata } from '../slicer/gcode-metadata'
import { sameModel } from './printer-fit'

/**
 * Running an OrcaSlicer-family CLI (OrcaSlicer, Anycubic Slicer Next, Bambu
 * Studio) as a separate program.
 *
 * The slicer is AGPL and is never imported, linked or shipped: it is whatever
 * the admin installed and named in SLICER_COMMAND. All PrintBench does is
 * write profile files, run the command, and read what it leaves behind.
 *
 *   <command> --load-settings "machine.json;process.json"
 *             --load-filaments "t0.json;t1.json;…"   one per filament in the project
 *             --slice 1 --outputdir out  model.3mf
 *
 * The CLI writes `out/plate_1.gcode` and `out/result.json`. It also writes a
 * result.json into its working directory whatever --outputdir says, so it is
 * always started inside the job's own directory.
 */

export interface SlicerConfig {
  /** The program and any fixed arguments, split on whitespace. */
  command: string[]
  profilesDir: string
  workDir: string
  timeoutMs: number
}

/** Read from the worker's environment; null when slicing is not set up. */
export function slicerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  tmp = '/tmp',
): SlicerConfig | null {
  const command = (env.SLICER_COMMAND ?? '').trim().split(/\s+/).filter(Boolean)
  const profilesDir = env.SLICER_PROFILES_DIR?.trim()
  if (command.length === 0 || !profilesDir) return null
  const timeoutSec = Number(env.SLICER_TIMEOUT_SEC)
  return {
    command,
    profilesDir,
    workDir: env.SLICER_WORK_DIR?.trim() || path.join(tmp, 'printbench-slicing'),
    timeoutMs: (Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec : 600) * 1000,
  }
}

export interface SliceInvocation {
  machineFile: string
  processFile: string
  /** One per filament the project uses, in tool order. */
  filamentFiles: string[]
  input: string
  outputDir: string
  /** Lay loose meshes out on the bed; a project's own plate is left as designed. */
  arrange: boolean
  /** The project plate to slice, from 1; plate 1 when not given. */
  plate?: number | null
}

export function sliceArguments(invocation: SliceInvocation): string[] {
  return [
    '--load-settings',
    `${invocation.machineFile};${invocation.processFile}`,
    '--load-filaments',
    invocation.filamentFiles.join(';'),
    ...(invocation.arrange ? ['--arrange', '1'] : []),
    '--slice',
    String(invocation.plate ?? 1),
    '--outputdir',
    invocation.outputDir,
    invocation.input,
  ]
}

export interface ProjectFilaments {
  /** #RRGGBB per tool, as the project was designed; null where it does not say. */
  colours: (string | null)[]
  /** How many filaments the project uses; at least one. */
  count: number
  /** Whether the file is a slicer project with plates of its own. */
  isProject: boolean
}

/**
 * The filaments a 3MF project was set up with.
 *
 * The CLI keeps a project's own filament profile for every tool beyond those
 * it is given, so a two-colour project sliced with one filament comes out half
 * for the printer it was designed on. Each tool therefore gets a filament file,
 * and each carries that tool's colour: loading a profile otherwise replaces
 * the designer's colours with the profile's default, and KX-Bridge matches
 * tools to slots by colour.
 */
export function readProjectFilaments(data: Uint8Array): ProjectFilaments {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(data, {
      filter: (file) =>
        file.name === 'Metadata/project_settings.config' ||
        file.name === 'Metadata/model_settings.config',
    })
  } catch {
    return { colours: [null], count: 1, isProject: false }
  }
  const isProject = 'Metadata/model_settings.config' in entries
  const settings = entries['Metadata/project_settings.config']
  if (!settings) return { colours: [null], count: 1, isProject }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(strFromU8(settings)) as Record<string, unknown>
  } catch {
    return { colours: [null], count: 1, isProject }
  }
  const colours = Array.isArray(parsed.filament_colour) ? parsed.filament_colour : []
  const ids = Array.isArray(parsed.filament_settings_id) ? parsed.filament_settings_id : []
  const count = Math.min(Math.max(colours.length, ids.length, 1), 32)
  return {
    colours: Array.from({ length: count }, (_, tool) => hex(colours[tool])),
    count,
    isProject,
  }
}

function hex(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim())
    ? value.trim().toUpperCase()
    : null
}

export type SlicerRun = { ok: true; gcodePath: string } | { ok: false; error: string }

/** How much of the slicer's chatter is kept for an error message. */
const OUTPUT_TAIL = 4000

export async function runSlicer(
  config: SlicerConfig,
  invocation: SliceInvocation,
  cwd: string,
): Promise<SlicerRun> {
  const [program, ...fixed] = config.command
  if (!program) return { ok: false, error: 'SLICER_COMMAND is empty.' }
  const args = [...fixed, ...sliceArguments(invocation)]

  const outcome = await new Promise<{ code: number | null; output: string; error?: Error }>(
    (resolve) => {
      let output = ''
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL)
      }
      const child = spawn(program, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout.on('data', keep)
      child.stderr.on('data', keep)
      const timer = setTimeout(() => child.kill('SIGKILL'), config.timeoutMs)
      child.on('error', (error) => {
        clearTimeout(timer)
        resolve({ code: null, output, error })
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        resolve({
          // Killed by a signal of its own (a crash): reported the way a shell would.
          code:
            signal === 'SIGKILL' ? null : signal ? 128 + (constants.signals[signal] ?? 0) : code,
          output,
          error: signal === 'SIGKILL' ? new Error('timed out') : undefined,
        })
      })
    },
  )

  if (outcome.error) {
    const code = (outcome.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { ok: false, error: `The slicer is not installed at ${program}.` }
    if (outcome.error.message === 'timed out') {
      return {
        ok: false,
        error: `The slicer took longer than ${Math.round(config.timeoutMs / 1000)} s.`,
      }
    }
    return { ok: false, error: `The slicer could not be started: ${outcome.error.message}` }
  }

  const result = await readResult(invocation.outputDir)
  const gcode = await findPlateGcode(invocation.outputDir)
  if (outcome.code !== 0 || (result && result.code !== 0) || !gcode) {
    const said = result?.message && result.message !== 'Success.' ? result.message : null
    return {
      ok: false,
      error:
        said ??
        lastErrorLine(outcome.output) ??
        crashed(outcome.code) ??
        (gcode ? `The slicer stopped with code ${outcome.code}.` : 'The slicer wrote no G-code.'),
    }
  }
  return { ok: true, gcodePath: gcode }
}

/**
 * A slicer killed by a signal: through a wrapper such as flatpak that is an
 * exit code of 128 + the signal. Some projects crash it outright (seen with
 * variable layer heights), which is the file's problem, not a setting's.
 */
function crashed(code: number | null): string | null {
  if (code == null || code <= 128 || code > 160) return null
  return `The slicer crashed on this file (signal ${code - 128}). Slice it in the desktop slicer instead.`
}

async function readResult(dir: string): Promise<{ code: number; message: string } | null> {
  try {
    const data = JSON.parse(await readFile(path.join(dir, 'result.json'), 'utf8')) as {
      return_code?: number
      error_string?: string
    }
    return { code: Number(data.return_code ?? 0), message: String(data.error_string ?? '') }
  } catch {
    return null
  }
}

async function findPlateGcode(dir: string): Promise<string | null> {
  const names = await readdir(dir).catch(() => [] as string[])
  const plate = names.filter((name) => /^plate_\d+\.gcode$/.test(name)).sort()[0]
  return plate ? path.join(dir, plate) : null
}

/** The slicer logs as `[time] [thread] [error] message`; the last error says most. */
export function lastErrorLine(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .filter((line) => /\[(error|fatal)\]/i.test(line))
    // This one is printed on every successful slice and means nothing.
    .filter((line) => !/calc_exclude_triangles/.test(line))
  const last = lines.pop()
  return last ? last.replace(/^.*\[(error|fatal)\]\s*/i, '').trim() || null : null
}

export interface SlicedGcodeFacts {
  printerModel: string | null
  estimatedMin: number | null
  filamentG: number | null
  slicerVersion: string | null
}

/** What the sliced file says about itself, from its two ends. */
export function readSlicedGcode(head: string, tail: string): SlicedGcodeFacts {
  const meta = parseGcodeMetadata(head, tail)
  const details = parseGcodeDetails(head, tail)
  return {
    printerModel: details.printerModel ?? null,
    estimatedMin: meta.durationMin != null ? Math.round(meta.durationMin) : null,
    filamentG: meta.filamentUsedG ?? null,
    slicerVersion: [meta.slicerName, meta.slicerVersion].filter(Boolean).join(' ') || null,
  }
}

/**
 * The check that a slice is for the machine it was meant for.
 *
 * Mostly against the slicer quietly ignoring a profile it could not load and
 * slicing with its built-in defaults, which still produces G-code.
 */
export function checkSlicedFor(
  facts: SlicedGcodeFacts,
  expectedModel: string | null,
): string | null {
  if (sameModel(facts.printerModel, expectedModel) === false) {
    return `The slicer produced G-code for ${facts.printerModel}, not ${expectedModel}.`
  }
  return null
}
