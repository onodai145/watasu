import type { Context } from 'hono'
import type { AppEnv, OurSessionData } from './session'
import { findActiveUser } from './users'

export function sessionUserId(sub?: string): string | null {
  if (sub?.startsWith('local:')) return sub.slice('local:'.length) || null
  if (sub?.startsWith('oidc:')) return sub.slice('oidc:'.length) || null
  return null
}

export async function resolveSessionUser(user: OurSessionData['user']) {
  if (!user) return null
  const id = sessionUserId(user.sub)
  if (!id) return null

  const account = await findActiveUser(id)
  const isLocal = user.sub.startsWith('local:')
  if (!account || isLocal !== (account.oidc_sub === null)) return null

  return {
    id,
    isLocal,
    totpEnabled: account.totp_enabled,
    profile: {
      sub: user.sub,
      name: account.display_name,
      email: account.email,
      picture: user.picture,
      role: account.role,
    },
  }
}

export type ActiveSessionUser = NonNullable<Awaited<ReturnType<typeof resolveSessionUser>>>

export async function getRequestUser<E extends AppEnv>(c: Context<E>) {
  const session = await c.var.session.get()
  return resolveSessionUser(session?.user)
}
