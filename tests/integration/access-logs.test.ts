import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../server/app'
import logger from '../../server/logger'

afterEach(() => vi.restoreAllMocks())

describe('HTTP アクセスログ', () => {
  it.each([
    { path: '/auth/callback', query: 'code=dummy-code&state=dummy-state', status: 503 },
    { path: '/', query: 'join=DUMMY123', status: 200 },
  ])('GET $path の開始・終了ログにクエリを出力しない', async ({ path, query, status }) => {
    const info = vi.spyOn(logger, 'info')

    await request(app).get(`${path}?${query}`).expect(status)

    expect(info.mock.calls).toEqual([
      [`<-- GET ${path}`],
      [expect.stringMatching(new RegExp(`^--> GET ${path} ${status} \\d+(?:ms|s)$`))],
    ])
  })

  it('静的アセットのアクセスログを出力しない', async () => {
    const info = vi.spyOn(logger, 'info')

    await request(app).get('/app.js?v=dummy-version').expect(200)

    expect(info).not.toHaveBeenCalled()
  })
})
