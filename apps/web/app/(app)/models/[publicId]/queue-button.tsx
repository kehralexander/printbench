'use client'

import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Check, ClipboardList, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Field } from '@/components/ui/field'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { FilamentOption } from '@/lib/filament-options'
import { addModelToQueue, estimateFor, filamentsForFile } from '../../queue/actions'
import {
  EstimateInput,
  FilamentRows,
  estimateText,
  estimateValue,
  filamentValue,
  filamentsInput,
  suggestionHint,
  withFileTools,
} from '../../queue/request-fields'

/**
 * Queues this model from its own page.
 *
 * The reverse of the queue's link picker, and the direction people actually
 * travel most: you are already looking at the thing when you decide it needs
 * printing, and going to another page to retype its name is how a queue stops
 * being used.
 *
 * Being on the model page is also when the details are at hand: which plate,
 * in what, and — from the plate's G-code or earlier prints — roughly how long.
 */
export function QueueButton({
  modelId,
  modelPublicId,
  modelName,
  openCount,
  files,
  filaments,
  fileId: presetFileId,
  label,
}: {
  modelId: string
  modelPublicId: string
  modelName: string
  /** Requests already open against this model. */
  openCount: number
  /** Printable files: sliced plates and meshes. */
  files: {
    id: string
    filename: string
    category: 'model' | 'slicer'
    /** The plates of a multi-plate project, labelled; null otherwise. */
    plates: string[] | null
  }[]
  filaments: FilamentOption[]
  /** The file to queue, when the button belongs to one plate. */
  fileId?: string
  /** Replaces the default label; for a button that belongs to one plate. */
  label?: string
}) {
  const router = useRouter()
  const sliced = files.filter((file) => file.category === 'slicer')
  const meshes = files.filter((file) => file.category === 'model')
  // The only sliced plate is almost certainly the one to print, and the only
  // file certainly is: without it a project could be neither split nor sliced.
  const defaultFile =
    presetFileId ?? (sliced.length === 1 ? sliced[0]!.id : files.length === 1 ? files[0]!.id : '')

  const [open, setOpen] = useState(false)
  const [requestedBy, setRequestedBy] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [fileId, setFileId] = useState(defaultFile)
  const [filamentRows, setFilamentRows] = useState(() => [filamentValue()])
  const [pickerKey, setPickerKey] = useState(0)
  /** Which file's tools the rows show, so a slow answer for an earlier choice is dropped. */
  const toolsFor = useRef<string | null>(null)
  const [notes, setNotes] = useState('')
  const [perPlate, setPerPlate] = useState(true)
  const plates = files.find((file) => file.id === fileId)?.plates ?? null
  const [estimate, setEstimate] = useState('')
  const [hint, setHint] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  /** The last suggestion put in the field, so a later one may replace it. */
  const suggested = useRef<string | null>(null)

  async function suggest(nextFileId: string, current: string) {
    const suggestion = await estimateFor(modelId, nextFileId || null)
    // Never over something typed in; only over blank or an earlier suggestion.
    if (current.trim() !== '' && current !== suggested.current) return
    const text = suggestion ? estimateText(suggestion.minutes) : ''
    suggested.current = text
    setEstimate(text)
    setHint(suggestion ? suggestionHint(suggestion.source) : null)
  }

  /** A multi-colour plate gets a row per colour, filled in from the file. */
  async function loadTools(nextFileId: string) {
    toolsFor.current = nextFileId
    const { tools } = nextFileId ? await filamentsForFile(modelId, nextFileId) : { tools: null }
    if (toolsFor.current !== nextFileId) return
    setFilamentRows((rows) => withFileTools(rows, tools))
    setPickerKey((key) => key + 1)
  }

  function reset() {
    setRequestedBy('')
    setQuantity('1')
    setFileId(defaultFile)
    setFilamentRows([filamentValue()])
    setPickerKey((key) => key + 1)
    setNotes('')
    setPerPlate(true)
    setEstimate('')
    setHint(null)
    setError(null)
    suggested.current = null
  }

  function submit() {
    setError(null)
    const minutes = estimateValue(estimate)
    if (minutes === undefined) {
      setError('That print time is not one this understands.')
      return
    }

    startTransition(async () => {
      const result = await addModelToQueue({
        modelId,
        modelPublicId,
        title: modelName,
        quantity: Number(quantity) || 1,
        requestedBy,
        notes: notes.trim() || null,
        modelFileId: fileId || null,
        filaments: filamentsInput(filamentRows),
        // One plate's time is not the project's: each plate gets its own once sliced.
        estimatedMin: plates && perPlate ? null : minutes,
        perPlate: !!plates && perPlate,
      })

      if (!result.ok) {
        setError(result.error)
        return
      }

      setOpen(false)
      router.refresh()
    })
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          reset()
          void suggest(defaultFile, '')
          if (defaultFile) void loadTools(defaultFile)
        }
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant={label ? 'secondary' : 'ghost'}
          size="sm"
          aria-label={
            label
              ? `${label}: add this plate to the print queue`
              : openCount > 0
                ? `Print queue: ${openCount} open for this model`
                : 'Add this model to the print queue'
          }
        >
          <ClipboardList />
          <span className={label ? undefined : 'hidden sm:inline'}>
            {/* The count is the useful part when there is one: it says someone
                is already waiting, which changes whether you add another. */}
            {label ?? (openCount > 0 ? `Queued (${openCount})` : 'Queue')}
          </span>
        </Button>
      </PopoverTrigger>

      <PopoverContent className="max-h-[80vh] w-[min(26rem,calc(100vw-2rem))] overflow-y-auto p-3">
        <div className="space-y-3">
          <p className="text-sm font-medium">Add to the print queue</p>

          {openCount > 0 && (
            <p className="text-xs text-[var(--color-ink-muted)]">
              {openCount === 1 ? 'One request is' : `${openCount} requests are`} already open for
              this model.{' '}
              <Link href="/queue" className="text-[var(--color-accent)] hover:underline">
                See the queue
              </Link>
            </p>
          )}

          <div className="grid grid-cols-[1fr_5rem] gap-2">
            <Field label="Requested by" htmlFor="queue-model-requester">
              <Input
                autoFocus
                value={requestedBy}
                onChange={(event) => setRequestedBy(event.target.value)}
                placeholder="Optional"
                className="h-9"
              />
            </Field>

            <Field label="How many" htmlFor="queue-model-quantity">
              <Input
                type="number"
                min={1}
                max={999}
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
                className="h-9"
              />
            </Field>
          </div>

          {files.length > 1 && (
            <Field label="File to print" htmlFor="queue-model-file">
              <Select
                value={fileId}
                onChange={(event) => {
                  setFileId(event.target.value)
                  void suggest(event.target.value, estimate)
                  void loadTools(event.target.value)
                }}
              >
                <option value="">Not chosen yet</option>
                {sliced.length > 0 && (
                  <optgroup label="Sliced">
                    {sliced.map((file) => (
                      <option key={file.id} value={file.id}>
                        {file.filename}
                      </option>
                    ))}
                  </optgroup>
                )}
                {meshes.length > 0 && (
                  <optgroup label="Models">
                    {meshes.map((file) => (
                      <option key={file.id} value={file.id}>
                        {file.filename}
                      </option>
                    ))}
                  </optgroup>
                )}
              </Select>
            </Field>
          )}

          {plates && (
            <label className="flex cursor-pointer items-start gap-3">
              <Checkbox
                checked={perPlate}
                onChange={(event) => setPerPlate(event.target.checked)}
                className="mt-0.5"
              />
              <span className="text-sm">
                <span className="font-medium">One request per plate ({plates.length})</span>
                <span className="block text-xs text-[var(--color-ink-muted)]">
                  Each plate is sliced, printed and ticked off on its own:{' '}
                  {plates.slice(0, 4).join('; ')}
                  {plates.length > 4 && `; and ${plates.length - 4} more`}.
                </span>
              </span>
            </label>
          )}

          <FilamentRows
            key={pickerKey}
            rows={filamentRows}
            onChange={setFilamentRows}
            options={filaments}
            quantity={Number(quantity) || 1}
          />

          <EstimateInput
            id="queue-model-estimate"
            value={estimate}
            onChange={(value) => {
              setEstimate(value)
              if (value !== suggested.current) setHint(null)
            }}
            hint={hint}
            quantity={Number(quantity) || 1}
          />

          <Field label="Notes" htmlFor="queue-model-notes">
            <Textarea
              rows={2}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Optional"
            />
          </Field>

          {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}

          <Button size="sm" disabled={pending} onClick={submit} className="w-full">
            {pending ? <Loader2 className="animate-spin" /> : <Check />}
            Add to queue
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
