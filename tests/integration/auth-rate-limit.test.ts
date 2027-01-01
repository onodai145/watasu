import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'

async function loadApp(trustProxy?: string) {
  vi.stubEnv('TRUST_PROXY', trustProxy)
  vi.stubEnv('NODE_ENV', 'production')
  vi.resetModules()
  const { app } = await import('../../server/app')
  return app
}

async function login(target: Server | string, forwardedFor: string) {
  const response = await request(target)
    .post('/auth/local/login')
    .set('X-Forwarded-For', forwardedFor)
    .type('form')
    .send({})
  return { status: response.status, remaining: response.headers['ratelimit-remaining'] }
}

afterEach(() => vi.unstubAllEnvs())

describe('認証レート制限のクライアント IP', () => {
  it('信頼済みプロキシを右からたどり、クライアントごとに制限する', async () => {
    const app = await loadApp('127.0.0.1, 10.0.0.0/8, 2001:db8:1::/48')
    const first = '198.51.100.1, 203.0.113.10, 2001:db8:1::1, 10.1.0.1'
    const sameClient = '198.51.100.2, ::ffff:cb00:710a, 10.1.0.2'
    const second = '203.0.113.11, 10.1.0.1'

    expect(await login(app, first)).toEqual({ status: 302, remaining: '19' })
    expect(await login(app, sameClient)).toEqual({ status: 302, remaining: '18' })
    for (let remaining = 17; remaining >= 0; remaining--) {
      expect(await login(app, first)).toEqual({ status: 302, remaining: String(remaining) })
    }
    expect(await login(app, sameClient)).toEqual({ status: 429, remaining: '0' })
    expect(await login(app, second)).toEqual({ status: 302, remaining: '19' })
  })

  it('直接接続ではソケットの IP ごとに制限する', async () => {
    const app = await loadApp()
    app.listen({ port: 0, host: '::', ipv6Only: false })
    await once(app, 'listening')
    try {
      const { port } = app.address() as AddressInfo
      const ipv4 = `http://127.0.0.1:${port}`
      const ipv6 = `http://[::1]:${port}`

      expect(await login(ipv4, '203.0.113.10')).toEqual({ status: 302, remaining: '19' })
      expect(await login(ipv4, '203.0.113.11')).toEqual({ status: 302, remaining: '18' })
      expect(await login(ipv6, '203.0.113.11')).toEqual({ status: 302, remaining: '19' })
    } finally {
      await new Promise<void>((resolve, reject) => {
        app.close((error) => error ? reject(error) : resolve())
      })
    }
  })

  it.each([
    ['信頼範囲外の直接接続', '10.0.0.0/8'],
    ['明示的に無効', '0'],
    ['ホップ数指定', '1'],
    ['不正な CIDR を含む設定', '127.0.0.1, ::/129'],
  ])('%sでは直接接続の IP を使う', async (_name, config) => {
    const app = await loadApp(config)

    expect(await login(app, '203.0.113.10')).toEqual({ status: 302, remaining: '19' })
    expect(await login(app, '203.0.113.11')).toEqual({ status: 302, remaining: '18' })
  })

  it('無効な転送元を越えず、直前に確認できた IP を使う', async () => {
    const app = await loadApp('127.0.0.0/8, 10.0.0.0/8')

    expect(await login(app, '203.0.113.10, unknown, 10.1.0.1')).toEqual({ status: 302, remaining: '19' })
    expect(await login(app, '203.0.113.11, , 10.1.0.1')).toEqual({ status: 302, remaining: '18' })
    expect(await login(app, '203.0.113.11, 10.1.0.1')).toEqual({ status: 302, remaining: '19' })
  })
})
