import { createHmac } from 'crypto'
import { Hono } from 'hono'
import QRCode from 'qrcode'
import logger from '../logger'
import * as users from '../users'
import oidc from '../oidc'
import { UserError } from '../errors'
import type { AppEnv, OurSessionData } from '../session'
import { getRequestUser } from '../access'

const router = new Hono<AppEnv>()

router.get('/health', (c) => c.json({ status: 'ok' }))

router.get('/api/ice-servers', (c) => {
  type IceServer = { urls: string; username?: string; credential?: string }
  const servers: IceServer[] = []
  const stunUrls = process.env.STUN_URLS
    ? process.env.STUN_URLS.split(',').map(s => s.trim()).filter(Boolean)
    : ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302']
  stunUrls.forEach(urls => servers.push({ urls }))
  if (process.env.TURN_URL) {
    const secret = process.env.TURN_SECRET
    if (secret) {
      // TURN REST API: 時刻ベースの認証情報を動的生成
      const expires  = Math.floor(Date.now() / 1000) + 24 * 60 * 60
      const username = `${expires}:watasu`
      const credential = createHmac('sha1', secret).update(username).digest('base64')
      servers.push({ urls: process.env.TURN_URL.trim(), username, credential })
    } else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
      // フォールバック: 静的認証情報
      servers.push({ urls: process.env.TURN_URL.trim(), username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL })
    }
  }
  return c.json(servers)
})

router.get('/api/me', async (c) => {
  const user = await getRequestUser(c)
  if (!user) {
    return c.json({ authenticated: false, oidcAvailable: !!oidc.client, registrationEnabled: process.env.ALLOW_REGISTRATION === 'true' })
  }
  const profile = user.isLocal ? { ...user.profile, totpEnabled: user.totpEnabled } : user.profile
  return c.json({ authenticated: true, user: profile })
})

router.patch('/api/me', async (c) => {
  const user = await getRequestUser(c)
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  if (!user.isLocal) {
    return c.json({ error: 'OIDC ユーザーのプロフィールは変更できません' }, 400)
  }
  const body   = await c.req.json<{ displayName?: string; currentPassword?: string; newPassword?: string }>()
  const { displayName, currentPassword, newPassword } = body
  try {
    if (newPassword !== undefined) {
      if (!currentPassword) return c.json({ error: '現在のパスワードを入力してください' }, 400)
      if (newPassword.length < 6) return c.json({ error: 'パスワードは6文字以上にしてください' }, 400)
      await users.changePassword(user.id, currentPassword, newPassword)
    }
    if (displayName !== undefined) {
      const updated = await users.updateUser(user.id, { displayName })
      if (!updated) throw new Error('Failed to update display name')
      return c.json({ ok: true, name: updated.display_name })
    }
    return c.json({ ok: true, name: user.profile.name })
  } catch (err) {
    if (err instanceof UserError) return c.json({ error: err.message }, 400)
    logger.error({ err }, 'patch /api/me failed')
    return c.json({ error: 'サーバーエラーが発生しました' }, 500)
  }
})

router.post('/api/me/totp/setup', async (c) => {
  const user = await getRequestUser(c)
  if (!user?.isLocal) return c.json({ error: 'Unauthorized' }, 401)
  const secret     = users.generateTotpSecret()
  const account    = encodeURIComponent(user.profile.email ?? user.profile.name)
  const otpauthUrl = `otpauth://totp/Watasu:${account}?secret=${secret}&issuer=Watasu`
  const qrDataUri  = await QRCode.toDataURL(otpauthUrl, { width: 200, margin: 1 })
  await c.var.session.update(prev => ({ ...prev, pendingTotpSecret: secret }))
  return c.json({ secret, qrDataUri })
})

router.post('/api/me/totp/enable', async (c) => {
  const user = await getRequestUser(c)
  if (!user?.isLocal) return c.json({ error: 'Unauthorized' }, 401)
  const secret = c.var.session.data?.pendingTotpSecret
  if (!secret) return c.json({ error: 'セットアップを先に実行してください' }, 400)
  try {
    const body = await c.req.json<{ token?: string }>()
    await users.enableTotp(user.id, secret, body.token ?? '')
    await c.var.session.update(prev => {
      const { pendingTotpSecret: _, ...rest } = prev ?? {}
      return rest as OurSessionData
    })
    logger.info({ user: user.profile.name }, 'totp: enabled')
    return c.json({ ok: true })
  } catch (err) {
    if (err instanceof UserError) return c.json({ error: err.message }, 400)
    logger.error({ err }, 'totp enable failed')
    return c.json({ error: 'サーバーエラーが発生しました' }, 500)
  }
})

router.post('/api/me/totp/disable', async (c) => {
  const user = await getRequestUser(c)
  if (!user?.isLocal) return c.json({ error: 'Unauthorized' }, 401)
  try {
    const body = await c.req.json<{ token?: string }>()
    await users.disableTotp(user.id, body.token ?? '')
    logger.info({ user: user.profile.name }, 'totp: disabled')
    return c.json({ ok: true })
  } catch (err) {
    if (err instanceof UserError) return c.json({ error: err.message }, 400)
    logger.error({ err }, 'totp disable failed')
    return c.json({ error: 'サーバーエラーが発生しました' }, 500)
  }
})

export default router
