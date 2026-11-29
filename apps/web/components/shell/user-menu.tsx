'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ChevronsUpDown, CircleHelp, LogOut, Settings } from 'lucide-react'
import type { PolicyUser } from '@pb/core/policy'
import { signOut } from '@/lib/auth-client'
import { ThemeToggle } from './theme-toggle'

/** The user guide. Written for upstream PrintBench, so it covers what the fork shares with it. */
const DOCS_URL = 'https://docs.printbench.app/'

const ROLE_LABEL: Record<string, string> = {
  admin: 'Admin',
  member: 'Member',
  viewer: 'Viewer',
}

export function UserMenu({ user }: { user: PolicyUser & { name: string; email: string } }) {
  const router = useRouter()
  const initials =
    user.name
      .split(/\s+/)
      .map((part) => part[0])
      .filter(Boolean)
      .slice(0, 2)
      .join('')
      .toUpperCase() || '?'

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="flex w-full items-center gap-2.5 rounded-[var(--radius-control)] p-1.5 text-left transition-colors hover:bg-[var(--color-surface-2)]">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-accent-soft)] text-xs font-semibold text-[var(--color-accent)]">
          {initials}
        </span>
        <span className="min-w-0 flex-1 lg:block">
          <span className="block truncate text-sm font-medium">{user.name}</span>
          <span className="block truncate text-xs text-[var(--color-ink-faint)]">
            {ROLE_LABEL[String(user.role)] ?? 'Viewer'}
          </span>
        </span>
        <ChevronsUpDown className="size-3.5 shrink-0 text-[var(--color-ink-faint)]" />
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-60">
        <div className="px-2 py-1.5">
          <p className="truncate text-sm font-medium">{user.name}</p>
          <p className="truncate text-xs text-[var(--color-ink-faint)]">{user.email}</p>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings">
            <Settings className="size-4" />
            Account settings
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href={DOCS_URL} target="_blank" rel="noreferrer noopener">
            <CircleHelp className="size-4" />
            Help and documentation
          </a>
        </DropdownMenuItem>
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-sm text-[var(--color-ink-muted)]">Theme</span>
          <ThemeToggle />
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={async () => {
            await signOut()
            router.push('/login')
            router.refresh()
          }}
        >
          <LogOut className="size-4" />
          Sign out
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <p className="select-text px-2 py-1.5 text-xs text-[var(--color-ink-faint)]">
          PrintBench v{process.env.NEXT_PUBLIC_APP_VERSION}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
