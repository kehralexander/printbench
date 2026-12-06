'use client'

import { useEffect, useState, useTransition, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { Layers, Loader2, Scissors, Send } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select } from '@/components/ui/select'
import type { SlotAssignment } from '@pb/core'
import type { SlotChoice } from '../models/[publicId]/send-actions'
import { SlotChooser } from '../models/[publicId]/slot-chooser'
import {
  sendRequestToPrinter,
  sliceProgress,
  sliceRequestForPrinter,
  splitRequestIntoPlates,
} from './actions'
import type { QueueRow, SendTarget, SliceOptions } from './request-row'

/** How often the panel asks after a slice. Slicing a simple print takes seconds. */
const POLL_MS = 2000

type Step =
  | { kind: 'pick' }
  | { kind: 'profile'; target: SendTarget }
  | { kind: 'slicing'; target: SendTarget; sliceId: string }
  | { kind: 'choosing'; target: SendTarget; choice: SlotChoice }

/**
 * Sends the request's file to a printer and starts it, from the queue row, so
 * working the queue does not mean a trip to the model page.
 *
 * Printer-aware: a G-code goes only to printers it fits, and a slice only to
 * the printer it was made for. A 3MF is sliced first, for the printer picked,
 * and sent as soon as the worker has it, so "3MF in the queue, G-code on the
 * printer" is one click and a short wait.
 *
 * Always a confirming step — it starts a printer — and the printer list says
 * which ones were busy at the worker's last look; the server asks the printer
 * again before sending. A KX-Bridge printer that cannot tell which slot to
 * print from asks here, with its best guess picked.
 */
export function SendButton({
  request,
  targets,
  sliceOptions,
  disabled,
  onError,
  variant = 'ghost',
  label = 'Send & start',
  open: controlledOpen,
  onOpenChange,
  anchor,
}: {
  request: Pick<QueueRow, 'id' | 'title' | 'filename' | 'fit' | 'slice' | 'splitInto'>
  targets: SendTarget[]
  sliceOptions: Record<string, SliceOptions>
  disabled: boolean
  onError: (message: string | null) => void
  variant?: 'ghost' | 'secondary' | 'primary'
  label?: string
  /** Opened from elsewhere, such as a row's menu: no button of its own then. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** What the panel hangs from when opened from elsewhere. */
  anchor?: ReactNode
}) {
  const router = useRouter()
  const [ownOpen, setOwnOpen] = useState(false)
  const controlled = controlledOpen !== undefined
  const open = controlled ? controlledOpen : ownOpen
  const setOpen = (next: boolean) => (controlled ? onOpenChange?.(next) : setOwnOpen(next))
  const [pending, startTransition] = useTransition()
  const [message, setMessage] = useState<string | null>(null)
  const [step, setStep] = useState<Step>({ kind: 'pick' })
  const [problem, setProblem] = useState<string | null>(null)
  const [process, setProcess] = useState('')
  const [filament, setFilament] = useState('')

  const sendTo = targets.filter((target) => request.fit.send.includes(target.id))
  const sliceFor = targets.filter((target) => request.fit.slice.includes(target.id))
  const slicing =
    request.slice && (request.slice.status === 'queued' || request.slice.status === 'slicing')
      ? request.slice
      : null
  const filename = (request.filename ?? '').split('/').pop()

  function send(target: SendTarget, slots?: SlotAssignment[]) {
    onError(null)
    setMessage(null)
    setProblem(null)
    startTransition(async () => {
      const result = await sendRequestToPrinter(request.id, target.id, slots)
      if (!result.ok) {
        if (result.choose) {
          setStep({ kind: 'choosing', target, choice: result.choose })
          return
        }
        onError(result.error)
        setStep({ kind: 'pick' })
        setOpen(false)
        router.refresh()
        return
      }
      setMessage(result.message)
      setStep({ kind: 'pick' })
      setOpen(false)
      router.refresh()
    })
  }

  function slice(target: SendTarget) {
    setProblem(null)
    startTransition(async () => {
      const result = await sliceRequestForPrinter(request.id, target.id, { process, filament })
      if (!result.ok) {
        setProblem(result.error)
        return
      }
      setStep({ kind: 'slicing', target, sliceId: result.sliceId })
      router.refresh()
    })
  }

  function split() {
    setProblem(null)
    startTransition(async () => {
      const result = await splitRequestIntoPlates(request.id)
      if (!result.ok) {
        setProblem(result.error)
        return
      }
      setOpen(false)
      router.refresh()
    })
  }

  function chooseProfiles(target: SendTarget) {
    const options = sliceOptions[target.id]
    setProcess(options?.process ?? '')
    setFilament(options?.filament ?? '')
    setProblem(null)
    setStep({ kind: 'profile', target })
  }

  // Waits on the worker, then sends what it made.
  const watching = step.kind === 'slicing' ? step : null
  useEffect(() => {
    if (!watching || !open) return
    let stopped = false
    const timer = setInterval(async () => {
      const progress = await sliceProgress(watching.sliceId)
      if (stopped) return
      if (!progress.ok) {
        setProblem(progress.error)
        setStep({ kind: 'pick' })
        return
      }
      if (progress.status === 'failed') {
        setProblem(`Slicing failed: ${progress.error ?? 'the slicer gave no reason.'}`)
        setStep({ kind: 'pick' })
        router.refresh()
      } else if (progress.status === 'done') {
        stopped = true
        clearInterval(timer)
        send(watching.target)
      }
    }, POLL_MS)
    return () => {
      stopped = true
      clearInterval(timer)
    }
    // send is recreated every render; the watch is keyed on the slice alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watching?.sliceId, open])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          setStep({ kind: 'pick' })
          setProblem(null)
        }
      }}
    >
      {controlled ? (
        <PopoverAnchor asChild>{anchor ?? <span />}</PopoverAnchor>
      ) : (
        <PopoverTrigger asChild>
          <Button
            variant={variant}
            size="sm"
            disabled={disabled || pending}
            aria-label={`Send ${request.title} to a printer and start it`}
            title={message ?? 'Send the sliced file to a printer and start it'}
          >
            {pending ? <Loader2 className="animate-spin" /> : <Send />}
            <span className="hidden sm:inline">{label}</span>
          </Button>
        </PopoverTrigger>
      )}
      <PopoverContent className={step.kind === 'choosing' ? 'w-80 p-3' : 'w-72 p-3'}>
        {step.kind === 'choosing' ? (
          <SlotChooser
            choice={step.choice}
            pending={pending}
            onStart={(slots) => send(step.target, slots)}
            onCancel={() => setStep({ kind: 'pick' })}
          />
        ) : step.kind === 'slicing' ? (
          <div className="space-y-2">
            <p className="flex items-center gap-2 text-sm font-medium">
              <Loader2 className="size-4 animate-spin" />
              Slicing for {step.target.name}…
            </p>
            <p className="text-xs text-[var(--color-ink-muted)]">
              It starts as soon as the G-code is ready. Closing this leaves it slicing; send it from
              the queue when it is done.
            </p>
          </div>
        ) : step.kind === 'profile' ? (
          <ProfileStep
            target={step.target}
            options={sliceOptions[step.target.id]}
            process={process}
            filament={filament}
            onProcess={setProcess}
            onFilament={setFilament}
            pending={pending}
            problem={problem}
            onSlice={() => slice(step.target)}
            onBack={() => setStep({ kind: 'pick' })}
          />
        ) : (
          <>
            <p className="text-sm font-medium">Print {filename}?</p>
            <p className="mt-1 text-xs text-[var(--color-ink-muted)]">
              {sendTo.length > 0
                ? 'The file is sent and the print starts straight away. Check the bed is clear.'
                : request.fit.needsSplit
                  ? 'A project with several plates.'
                  : 'It is sliced for the printer you pick, then sent and started. Check the bed is clear.'}
            </p>
            {slicing && (
              <p className="mt-2 flex items-center gap-1.5 text-xs">
                <Loader2 className="size-3 animate-spin" />
                Slicing for {slicing.hostName}…
              </p>
            )}
            {request.fit.needsSplit && request.splitInto && (
              <div className="mt-2 space-y-1.5">
                <p className="text-xs text-[var(--color-ink-muted)]">
                  It has {request.splitInto.length} plates, and each is sliced and printed on its
                  own. Split it into a request per plate, then print them one by one.
                </p>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={pending}
                  className="w-full justify-start"
                  onClick={split}
                >
                  <Layers />
                  Split into {request.splitInto.length} requests
                </Button>
              </div>
            )}
            {problem && <p className="mt-2 text-xs text-[var(--color-danger)]">{problem}</p>}
            <div className="mt-3 space-y-1.5">
              {sendTo.map((target) => (
                <Button
                  key={target.id}
                  size="sm"
                  variant={target.busy ? 'secondary' : 'primary'}
                  disabled={pending || target.busy}
                  className="w-full justify-start"
                  onClick={() => send(target)}
                >
                  <Send />
                  {target.busy ? `${target.name} (busy)` : `Start on ${target.name}`}
                </Button>
              ))}
              {sliceFor.map((target) => (
                <Button
                  key={`slice-${target.id}`}
                  size="sm"
                  variant={sendTo.length > 0 ? 'ghost' : 'primary'}
                  disabled={pending}
                  className="w-full justify-start"
                  onClick={() => chooseProfiles(target)}
                >
                  <Scissors />
                  {request.slice?.status === 'done' && request.slice.hostId === target.id
                    ? `Slice again for ${target.name}`
                    : `Slice & start on ${target.name}`}
                </Button>
              ))}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

function ProfileStep({
  target,
  options,
  process,
  filament,
  onProcess,
  onFilament,
  pending,
  problem,
  onSlice,
  onBack,
}: {
  target: SendTarget
  options: SliceOptions | undefined
  process: string
  filament: string
  onProcess: (value: string) => void
  onFilament: (value: string) => void
  pending: boolean
  problem: string | null
  onSlice: () => void
  onBack: () => void
}) {
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">Slice for {target.name}</p>
      <Field label="Print profile" htmlFor="slice-process">
        <Select id="slice-process" value={process} onChange={(e) => onProcess(e.target.value)}>
          {(options?.processes ?? [process]).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Filament" htmlFor="slice-filament">
        <Select id="slice-filament" value={filament} onChange={(e) => onFilament(e.target.value)}>
          {(options?.filaments ?? [filament]).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </Select>
      </Field>
      {problem && <p className="text-xs text-[var(--color-danger)]">{problem}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onBack} disabled={pending}>
          Back
        </Button>
        <Button size="sm" onClick={onSlice} disabled={pending}>
          {pending ? <Loader2 className="animate-spin" /> : <Scissors />}
          Slice &amp; start
        </Button>
      </div>
    </div>
  )
}
