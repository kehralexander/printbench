import type { FilamentOption } from './filament-options'

/**
 * What a loose wish is matched against: the physical spools when there are
 * any, since those are what a print is actually made from; otherwise the
 * filament types on hand.
 *
 * Its own module, free of server imports, because the request form calls it
 * too, to show live what a typed-in wish would match.
 */
export function matchCandidates(options: readonly FilamentOption[]): FilamentOption[] {
  const spools = options.filter(
    (option) => option.spoolmanSpoolId != null || option.spoolId != null,
  )
  return spools.length > 0 ? spools : [...options]
}
