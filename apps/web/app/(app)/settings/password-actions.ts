'use server'

import { headers } from 'next/headers'
import { getAuth, requireUser } from '@pb/auth'
import { DEMO_UNAVAILABLE, isDemoMode } from '@pb/core'
import { audit } from '@/lib/audit'
import { MAX_PASSWORD, MIN_PASSWORD } from '@/lib/password'

export async function changeOwnPassword(input: {
  currentPassword: string
  newPassword: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  // The demo account is shared: one visitor's new password locks out the rest.
  if (isDemoMode()) return { ok: false, error: DEMO_UNAVAILABLE }
  try {
    const user = await requireUser()
    if (user.banned) return { ok: false, error: 'Not permitted.' }
    if (input.newPassword.length < MIN_PASSWORD || input.newPassword.length > MAX_PASSWORD) {
      return {
        ok: false,
        error: `Use a password between ${MIN_PASSWORD} and ${MAX_PASSWORD} characters.`,
      }
    }
    await getAuth().api.changePassword({
      headers: await headers(),
      body: { ...input, revokeOtherSessions: true },
    })
    await audit(user, 'auth.password_changed')
    return { ok: true }
  } catch {
    return {
      ok: false,
      error: 'Could not change your password. Check your current password and try again.',
    }
  }
}
