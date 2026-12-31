import bcrypt from 'bcryptjs'
import crypto from 'crypto'
import { EventEmitter } from 'node:events'
import { authenticator } from 'otplib'
import { prisma } from './prisma'
import { UserError } from './errors'
import { Prisma, type User } from '@prisma/client'

export type { User }
export type SafeUser = Omit<User, 'password_hash' | 'totp_secret'>

const BCRYPT_ROUNDS = 12
const INITIAL_SETUP_KEY = { id: 1 }
authenticator.options = { window: 1 }

export const VALID_ROLES = ['user', 'admin'] as const

const accountEvents = new EventEmitter<{ revoked: [userId: string] }>()

export function onUserAccessRevoked(listener: (userId: string) => void): () => void {
  accountEvents.on('revoked', listener)
  return () => { accountEvents.off('revoked', listener) }
}

const safeSelect = {
  id: true, username: true, display_name: true, email: true,
  role: true, enabled: true, totp_enabled: true, created_at: true,
  oidc_sub: true,
} as const

export async function listUsers(): Promise<SafeUser[]> {
  return prisma.user.findMany({
    select: safeSelect,
    orderBy: { created_at: 'desc' },
  })
}

export async function findById(id: string): Promise<User | null> {
  return prisma.user.findUnique({ where: { id } })
}

export async function findActiveUser(id: string): Promise<SafeUser | null> {
  return prisma.user.findUnique({
    where: { id, enabled: true, role: { in: [...VALID_ROLES] } },
    select: safeSelect,
  })
}

type LocalCredentials = {
  username: string
  displayName?: string
  password: string
}

async function localUserData({ username, displayName, password }: LocalCredentials) {
  return {
    id: crypto.randomUUID(),
    username,
    display_name: displayName ?? username,
    password_hash: await bcrypt.hash(password, BCRYPT_ROUNDS),
    created_at: new Date(),
  }
}

export async function createUser({ email, role = 'user', ...credentials }: LocalCredentials & {
  email?: string
  role?: string
}): Promise<SafeUser> {
  if (!(VALID_ROLES as readonly string[]).includes(role)) throw new Error(`Invalid role: ${role}`)
  return prisma.user.create({
    data: {
      ...await localUserData(credentials),
      email: email ?? null,
      role,
    },
    select: safeSelect,
  })
}

function isUniqueConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

function findInitialSetup() {
  return prisma.initialSetup.findUnique({ where: INITIAL_SETUP_KEY })
}

export async function isSetupAvailable(): Promise<boolean> {
  if (await findInitialSetup()) return false
  return !(await prisma.user.findFirst({ select: { id: true } }))
}

export async function recordExistingSetup(): Promise<void> {
  if (await findInitialSetup()) return
  if (!(await prisma.user.findFirst({ select: { id: true } }))) return

  try {
    await prisma.initialSetup.create({ data: INITIAL_SETUP_KEY })
  } catch (error) {
    if (!isUniqueConflict(error)) throw error
  }
}

async function persistInitialAdmin(data: Prisma.UserCreateInput): Promise<SafeUser | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      // 固定の主キーで初期化を排他し、ユーザー作成と同時に確定する。
      await tx.initialSetup.create({ data: INITIAL_SETUP_KEY })
      if (await tx.user.findFirst({ select: { id: true } })) return null
      return tx.user.create({ data: { ...data, role: 'admin' }, select: safeSelect })
    })
  } catch (error) {
    if (isUniqueConflict(error) && await findInitialSetup()) return null
    throw error
  }
}

let pendingInitialSetup = Promise.resolve()

async function createInitialAdmin(data: Prisma.UserCreateInput): Promise<SafeUser | null> {
  if (!(await isSetupAvailable())) return null

  // SQLite の書き込み待ちで Prisma のワーカーが埋まらないよう、プロセス内の初期化を直列化する。
  const attempt = pendingInitialSetup.then(() => persistInitialAdmin(data))
  pendingInitialSetup = attempt.then(() => undefined, () => undefined)
  return attempt
}

export async function createInitialLocalAdmin(credentials: LocalCredentials): Promise<SafeUser | null> {
  return createInitialAdmin(await localUserData(credentials))
}

export async function updateUser(id: string, { displayName, email, enabled, password, role }: {
  displayName?: string
  email?: string
  enabled?: boolean
  password?: string
  role?: string
}): Promise<SafeUser | null> {
  if (role !== undefined && !(VALID_ROLES as readonly string[]).includes(role))
    throw new Error(`Invalid role: ${role}`)
  const data: Record<string, unknown> = {}
  if (displayName !== undefined) data['display_name'] = displayName
  if (email       !== undefined) data['email']        = email
  if (enabled     !== undefined) data['enabled']      = enabled
  if (password)                  data['password_hash'] = await bcrypt.hash(password, BCRYPT_ROUNDS)
  if (role        !== undefined) data['role']         = role
  const user = await prisma.user.update({ where: { id }, data, select: safeSelect }).catch(() => null)
  if (enabled === false && user) accountEvents.emit('revoked', id)
  return user
}

export async function deleteUser(id: string): Promise<boolean> {
  const deleted = await prisma.user.delete({ where: { id } }).then(() => true).catch(() => false)
  if (deleted) accountEvents.emit('revoked', id)
  return deleted
}

export async function changePassword(id: string, currentPassword: string, newPassword: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id } })
  if (!user) throw new UserError('ユーザーが見つかりません')
  const ok = await bcrypt.compare(currentPassword, user.password_hash ?? '')
  if (!ok) throw new UserError('現在のパスワードが正しくありません')
  await prisma.user.update({ where: { id }, data: { password_hash: await bcrypt.hash(newPassword, BCRYPT_ROUNDS) } })
}

// Dummy hash ensures bcrypt runs even for unknown usernames (prevents timing-based enumeration)
const DUMMY_HASH = '$2b$12$dummy.hash.to.prevent.timing.attack.on.username.enum'

export async function verifyPassword(username: string, password: string): Promise<SafeUser | null> {
  const user = await prisma.user.findFirst({ where: { username, enabled: true } })
  const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH)
  if (!user || !ok) return null
  const { password_hash: _ph, totp_secret: _ts, ...safe } = user
  return safe
}

export function generateTotpSecret(): string {
  return authenticator.generateSecret()
}

// TOTP リプレイ防止: 使用済みトークンを 90 秒間保持
const _usedTotpTokens = new Map<string, number>()
setInterval(() => {
  const now = Date.now()
  for (const [k, exp] of _usedTotpTokens) if (exp <= now) _usedTotpTokens.delete(k)
}, 30_000).unref()

function consumeTotpToken(scope: string, token: string): boolean {
  const key = `${scope}:${token}`
  if (_usedTotpTokens.has(key)) return false
  _usedTotpTokens.set(key, Date.now() + 90_000)
  return true
}

export async function enableTotp(id: string, secret: string, token: string): Promise<void> {
  if (!authenticator.verify({ token, secret })) throw new UserError('コードが正しくありません')
  await prisma.user.update({ where: { id }, data: { totp_secret: secret, totp_enabled: true } })
}

export async function disableTotp(id: string, token: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id } })
  if (!user?.totp_enabled) throw new UserError('2段階認証は有効ではありません')
  if (!authenticator.verify({ token, secret: user.totp_secret! }))
    throw new UserError('コードが正しくありません')
  await prisma.user.update({ where: { id }, data: { totp_secret: null, totp_enabled: false } })
}

export async function findOrCreateOidcUser(params: {
  sub: string
  name: string
  email: string | null
}): Promise<SafeUser> {
  const where = { oidc_sub: params.sub }
  const profile = { display_name: params.name, email: params.email }
  const existing = await prisma.user.findUnique({ where, select: safeSelect })
  if (existing) {
    if (existing.display_name !== profile.display_name || existing.email !== profile.email) {
      return prisma.user.update({
        where,
        data: profile,
        select: safeSelect,
      })
    }
    return existing
  }
  const data = {
    ...profile,
    ...where,
    id: crypto.randomUUID(),
    username: `oidc:${params.sub}`,
    created_at: new Date(),
  }
  const admin = await createInitialAdmin(data)
  if (admin) return admin

  try {
    return await prisma.user.create({ data, select: safeSelect })
  } catch (error) {
    if (!isUniqueConflict(error)) throw error
    // 同じ OIDC ユーザーを並行ログインで作成済みなら、そのアカウントを使う。
    const concurrent = await prisma.user.findUnique({ where, select: safeSelect })
    if (!concurrent) throw error
    return prisma.user.update({ where, data: profile, select: safeSelect })
  }
}

export async function verifyTotpToken(userId: string, token: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user?.totp_enabled || !user.totp_secret) return false
  if (!authenticator.verify({ token, secret: user.totp_secret })) return false
  return consumeTotpToken(userId, token)
}
