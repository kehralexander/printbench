import { getSessionUser } from '@pb/auth'
import {
  can,
  catalogMaterials,
  catalogPicks,
  clearSpoolmanCache,
  listFilaments,
  listSpoolmanSpools,
  listSpools,
  spoolmanPublicUrl,
} from '@pb/core'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { spoolLoadTarget } from '@/lib/load-target'
import { pickSort } from '@/lib/sort'
import { FilamentLibrary } from './library'
import { SPOOLMAN_SORTS } from './sort'
import { SpoolmanInventory } from './spoolman-inventory'
import { FilamentTabs } from './tabs'
export const dynamic = 'force-dynamic'
export const metadata = { title: 'Filaments' }
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)
export default async function FilamentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const user = await getSessionUser()
  if (!can(user, 'filament:view')) return <NotPermitted what="the filament library" />
  const raw = await searchParams
  const db = getDb()

  // With Spoolman configured it owns the inventory, and this page only shows it.
  const spoolman = spoolmanPublicUrl()
  if (spoolman) {
    // This page is where people look after weighing a spool, so it is always current.
    clearSpoolmanCache()
    const [result, loadTarget] = await Promise.all([
      listSpoolmanSpools(),
      spoolLoadTarget(db, user),
    ])
    return (
      <>
        <PageHeader
          title="Filaments"
          description="Your spools in Spoolman and what’s left on them."
        />
        <FilamentTabs active="spools" />
        <SpoolmanInventory
          result={result}
          baseUrl={spoolman}
          showArchived={first(raw.archived) === '1'}
          sort={pickSort(first(raw.sort), SPOOLMAN_SORTS, 'name')}
          loadTarget={loadTarget}
        />
      </>
    )
  }

  const canManage = can(user, 'filament:manage')
  // `?add=<colour>&size=<spool>` comes from "Add spool" in the catalogue.
  const addVariant = canManage ? first(raw.add) : undefined
  const [spools, filaments, materials, picks] = await Promise.all([
    listSpools(db),
    listFilaments(db),
    catalogMaterials(db),
    addVariant ? catalogPicks(db, [addVariant]) : Promise.resolve([]),
  ])
  // The library renders its own header: its "Add spool" action opens a form in the list.
  return (
    <FilamentLibrary
      spools={spools}
      filaments={filaments}
      canManage={canManage}
      materials={materials}
      initialPick={picks[0] ?? null}
      initialSizeUuid={first(raw.size) ?? null}
    />
  )
}
