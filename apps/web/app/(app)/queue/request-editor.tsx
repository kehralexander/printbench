'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import * as Dialog from '@radix-ui/react-dialog'
import { Loader2, Pencil, X } from 'lucide-react'
import { MAX_QUANTITY, type PrintRequestPriority } from '@pb/core/requests'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { FilamentOption } from '@/lib/filament-options'
import {
  editRequest,
  estimateFor,
  filamentsForFile,
  printableFiles,
  setRequestModel,
  type PrintableFile,
} from './actions'
import {
  EstimateInput,
  FilamentRows,
  estimateText,
  estimateValue,
  filamentsFrom,
  filamentsInput,
  suggestionHint,
  withFileTools,
  withSliced,
} from './request-fields'
import { RequestPricingPanel } from './request-pricing'
import type { QueueBilling, QueueRow } from './request-row'

/**
 * Everything about a request after it was raised: the wording, how many, how
 * urgent, the material and colour, which file to print and how long it takes.
 *
 * The file list is fetched on open — most rows are never edited — and choosing
 * a sliced plate offers its own print time, replacing the estimate only if it
 * was empty or was itself a suggestion.
 */
export function RequestEditor({
  request,
  filaments,
  billing,
  pending: rowPending,
  open: controlledOpen,
  onOpenChange,
}: {
  request: QueueRow
  filaments: FilamentOption[]
  /** Set when the viewer does the charging: adds who pays, the tier and the price. */
  billing: QueueBilling | null
  pending: boolean
  /** Opened from elsewhere, such as a row's menu: no button of its own then. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const router = useRouter()
  const [ownOpen, setOwnOpen] = useState(false)
  const controlled = controlledOpen !== undefined
  const open = controlled ? controlledOpen : ownOpen
  const setOpen = (next: boolean) => (controlled ? onOpenChange?.(next) : setOwnOpen(next))
  const [title, setTitle] = useState(request.title)
  const [quantity, setQuantity] = useState(String(request.quantity))
  const [priority, setPriority] = useState<PrintRequestPriority>(request.priority)
  const [dueAt, setDueAt] = useState(request.dueAt?.slice(0, 10) ?? '')
  const [requestedBy, setRequestedBy] = useState(request.requestedBy ?? '')
  const [notes, setNotes] = useState(request.notes ?? '')
  const [filamentRows, setFilamentRows] = useState(() => filamentsFrom(request.filaments))
  /** Remounts the pickers when a file replaces the rows. */
  const [rowsKey, setRowsKey] = useState(0)
  const [customerId, setCustomerId] = useState(request.customerId ?? '')
  const [tier, setTier] = useState(request.pricingTier ?? '')
  const [fileId, setFileId] = useState(request.modelFileId ?? '')
  const [files, setFiles] = useState<PrintableFile[] | null>(null)
  const [estimate, setEstimate] = useState(estimateText(request.estimatedMin))
  const [hint, setHint] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, startSaving] = useTransition()
  /** The last suggestion put in the field, so a later one may replace it. */
  const suggested = useRef<string | null>(null)
  /** Which file's tools the rows show, so a slow answer for an earlier choice is dropped. */
  const toolsFor = useRef<string | null>(null)

  /** A multi-colour plate brings a row per colour; a mesh turns them back into wishes. */
  async function loadTools(nextFileId: string) {
    if (!request.modelId) return
    toolsFor.current = nextFileId
    const { tools } = nextFileId
      ? await filamentsForFile(request.modelId, nextFileId)
      : { tools: null }
    if (toolsFor.current !== nextFileId) return
    setFilamentRows((rows) => withFileTools(rows, tools))
    setRowsKey((key) => key + 1)
  }

  function reset() {
    setTitle(request.title)
    setQuantity(String(request.quantity))
    setPriority(request.priority)
    setDueAt(request.dueAt?.slice(0, 10) ?? '')
    setRequestedBy(request.requestedBy ?? '')
    setNotes(request.notes ?? '')
    setFilamentRows(filamentsFrom(request.filaments))
    setRowsKey((key) => key + 1)
    setCustomerId(request.customerId ?? '')
    setTier(request.pricingTier ?? '')
    setFileId(request.modelFileId ?? '')
    setEstimate(estimateText(request.estimatedMin))
    setHint(null)
    setError(null)
    suggested.current = null
  }

  useEffect(() => {
    if (!open || !request.modelId || files !== null) return
    let cancelled = false
    void printableFiles(request.modelId).then((result) => {
      if (!cancelled) setFiles(result)
    })
    return () => {
      cancelled = true
    }
  }, [open, request.modelId, files])

  async function suggest(nextFileId: string, current: string) {
    if (!request.modelId) return
    const suggestion = await estimateFor(request.modelId, nextFileId || null)
    if (!suggestion) return
    const replaceable = current.trim() === '' || current === suggested.current
    if (!replaceable) return
    const text = estimateText(suggestion.minutes)
    suggested.current = text
    setEstimate(text)
    setHint(suggestionHint(suggestion.source))
  }

  // What the linked file was sliced in, so each pick can be checked against it.
  useEffect(() => {
    if (!open || !request.modelId || !request.modelFileId) return
    const fileAtOpen = request.modelFileId
    void filamentsForFile(request.modelId, fileAtOpen).then(({ tools }) => {
      // The file picker may have moved on; its own answer then stands.
      if (toolsFor.current == null || toolsFor.current === fileAtOpen) {
        setFilamentRows((rows) => withSliced(rows, tools))
      }
    })
  }, [open, request.modelId, request.modelFileId])

  // A request linked to a model but without an estimate gets one offered.
  useEffect(() => {
    if (open && request.modelId && request.estimatedMin == null) {
      void suggest(request.modelFileId ?? '', '')
    }
    // Only on opening; later changes go through the file picker.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  function save() {
    setError(null)
    const minutes = estimateValue(estimate)
    if (minutes === undefined) {
      setError('That print time is not one this understands.')
      return
    }

    startSaving(async () => {
      if (request.modelId && fileId !== (request.modelFileId ?? '')) {
        const linked = await setRequestModel(request.id, request.modelId, fileId || null)
        if (!linked.ok) {
          setError(linked.error)
          return
        }
      }

      const result = await editRequest(request.id, {
        title,
        quantity: Number(quantity) || 1,
        priority,
        dueAt: dueAt ? new Date(dueAt) : null,
        requestedBy: requestedBy.trim() || null,
        notes: notes.trim() || null,
        filaments: filamentsInput(filamentRows),
        estimatedMin: minutes,
        ...(billing ? { customerId: customerId || null, pricingTier: tier || null } : {}),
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
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return
        if (next) reset()
        setOpen(next)
      }}
    >
      {!controlled && (
        <Dialog.Trigger asChild>
          <Button
            variant="ghost"
            size="sm"
            disabled={rowPending}
            aria-label={`Edit ${request.title}`}
          >
            <Pencil />
          </Button>
        </Dialog.Trigger>
      )}

      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 shadow-xl">
          <div className="mb-4 flex items-start justify-between gap-4">
            <Dialog.Title className="text-base font-semibold">Edit request</Dialog.Title>
            <Dialog.Description className="sr-only">
              Change what was asked for, how many, the material and the print time.
            </Dialog.Description>
            <Dialog.Close asChild>
              <Button variant="ghost" size="sm" aria-label="Close" disabled={saving}>
                <X />
              </Button>
            </Dialog.Close>
          </div>

          <div className="space-y-4">
            <div className="grid grid-cols-[1fr_6rem] gap-3">
              <Field label="What" htmlFor={`edit-title-${request.id}`}>
                <Input value={title} onChange={(event) => setTitle(event.target.value)} />
              </Field>
              <Field label="How many" htmlFor={`edit-quantity-${request.id}`}>
                <Input
                  type="number"
                  min={1}
                  max={MAX_QUANTITY}
                  value={quantity}
                  onChange={(event) => setQuantity(event.target.value)}
                />
              </Field>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Requested by" htmlFor={`edit-requester-${request.id}`}>
                <Input
                  value={requestedBy}
                  onChange={(event) => setRequestedBy(event.target.value)}
                  placeholder="Optional"
                />
              </Field>
              <Field label="Priority" htmlFor={`edit-priority-${request.id}`}>
                <Select
                  value={priority}
                  onChange={(event) => setPriority(event.target.value as PrintRequestPriority)}
                >
                  <option value="high">Urgent</option>
                  <option value="normal">Normal</option>
                  <option value="low">Whenever</option>
                </Select>
              </Field>
              <Field label="Needed by" htmlFor={`edit-due-${request.id}`}>
                <Input
                  type="date"
                  value={dueAt}
                  onChange={(event) => setDueAt(event.target.value)}
                />
              </Field>
            </div>

            <FilamentRows
              key={rowsKey}
              rows={filamentRows}
              onChange={setFilamentRows}
              options={filaments}
              quantity={Math.max(1, (Number(quantity) || 1) - request.printsDone)}
            />

            {request.modelId && (
              <Field
                label="File to print"
                htmlFor={`edit-file-${request.id}`}
                hint={files === null ? 'Loading files…' : undefined}
              >
                <Select
                  value={fileId}
                  disabled={files === null}
                  onChange={(event) => {
                    setFileId(event.target.value)
                    void suggest(event.target.value, estimate)
                    void loadTools(event.target.value)
                  }}
                >
                  <option value="">Not chosen yet</option>
                  {/* The saved file stays selectable even before the list loads. */}
                  {files === null && request.modelFileId && (
                    <option value={request.modelFileId}>{request.filename}</option>
                  )}
                  {files?.some((file) => file.category === 'slicer') && (
                    <optgroup label="Sliced">
                      {files
                        .filter((file) => file.category === 'slicer')
                        .map((file) => (
                          <option key={file.id} value={file.id}>
                            {file.filename}
                          </option>
                        ))}
                    </optgroup>
                  )}
                  {files?.some((file) => file.category === 'model') && (
                    <optgroup label="Models">
                      {files
                        .filter((file) => file.category === 'model')
                        .map((file) => (
                          <option key={file.id} value={file.id}>
                            {file.filename}
                          </option>
                        ))}
                    </optgroup>
                  )}
                </Select>
              </Field>
            )}

            <EstimateInput
              id={`edit-estimate-${request.id}`}
              value={estimate}
              onChange={(value) => {
                setEstimate(value)
                if (value !== suggested.current) setHint(null)
              }}
              hint={hint}
              quantity={Number(quantity) || 1}
            />

            <Field label="Notes" htmlFor={`edit-notes-${request.id}`}>
              <Textarea
                rows={3}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="Infill, supports, who to hand it to…"
              />
            </Field>

            {billing && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  label="Who pays"
                  htmlFor={`edit-customer-${request.id}`}
                  hint={
                    billing.customers.length === 0 ? 'Add customers on the billing page' : undefined
                  }
                >
                  <Select
                    value={customerId}
                    onChange={(event) => setCustomerId(event.target.value)}
                  >
                    <option value="">{request.requestedBy || 'Nobody named'}</option>
                    {billing.customers.map((customer) => (
                      <option key={customer.id} value={customer.id}>
                        {customer.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Pricing tier" htmlFor={`edit-tier-${request.id}`}>
                  <Select value={tier} onChange={(event) => setTier(event.target.value)}>
                    <option value="">
                      The customer&apos;s, else{' '}
                      {billing.tiers.find((option) => option.key === billing.defaultTier)?.label ??
                        'the default'}
                    </option>
                    {billing.tiers.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            )}

            {error && <p className="text-sm text-[var(--color-danger)]">{error}</p>}

            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="ghost" disabled={saving}>
                  Cancel
                </Button>
              </Dialog.Close>
              <Button disabled={saving || title.trim().length === 0} onClick={save}>
                {saving && <Loader2 className="animate-spin" />}
                Save
              </Button>
            </div>

            {/* After Save, since it does not wait for it: saved changes the
                price depends on show up here as "quote again". */}
            {billing && <RequestPricingPanel request={request} billing={billing} />}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
