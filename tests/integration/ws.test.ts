import { WebSocket } from 'ws'
import { once } from 'node:events'
import type { AddressInfo } from 'net'
import { vi } from 'vitest'
import request from 'supertest'
import { setup, teardown, reset } from '../helpers/db'
import { app, SESSION_SECRET } from '../../server/app'
import { setupWS } from '../../server/ws'
import { createUser } from '../../server/users'

let port: number

// --- helpers ---

function connect(cookie?: string): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}`, cookie ? { headers: { Cookie: cookie } } : undefined)
}

async function recv(ws: WebSocket): Promise<Record<string, unknown>> {
  const [data] = await once(ws, 'message', { signal: AbortSignal.timeout(3000) })
  return JSON.parse(data.toString())
}

function opened(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve()
  return new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
}

function closeWait(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve()
  return new Promise((resolve) => ws.once('close', resolve))
}

// --- setup ---

beforeAll(async () => {
  await setup()
  setupWS(app, SESSION_SECRET)
  await new Promise<void>((resolve) => app.listen(0, resolve))
  port = (app.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()))
  await teardown()
})

beforeEach(reset)

// --- tests ---

describe('join', () => {
  it('receiverは認証なしで参加できる', async () => {
    const ws = connect()
    await opened(ws)
    ws.send(JSON.stringify({ type: 'join', room: 'ROOM01', role: 'receiver' }))
    const msg = await recv(ws)
    expect(msg).toMatchObject({ type: 'joined', room: 'ROOM01', role: 'receiver', peers: 1 })
    ws.close()
    await closeWait(ws)
  })

  it('未認証のsenderはauth_requiredエラーを受け取る', async () => {
    const ws = connect()
    await opened(ws)
    ws.send(JSON.stringify({ type: 'join', room: 'ROOM02', role: 'sender' }))
    const msg = await recv(ws)
    expect(msg).toMatchObject({ type: 'error', code: 'auth_required' })
    ws.close()
    await closeWait(ws)
  })

  it('2人目の参加で先に参加したピアにpeer_joinedが通知される', async () => {
    const ws1 = connect()
    const ws2 = connect()
    await Promise.all([opened(ws1), opened(ws2)])

    ws1.send(JSON.stringify({ type: 'join', room: 'ROOM03', role: 'receiver' }))
    await recv(ws1) // joined

    const peerJoinedPromise = recv(ws1)
    ws2.send(JSON.stringify({ type: 'join', room: 'ROOM03', role: 'receiver' }))
    const [joined, peerJoined] = await Promise.all([recv(ws2), peerJoinedPromise])

    expect(joined).toMatchObject({ type: 'joined', peers: 2 })
    expect(peerJoined).toMatchObject({ type: 'peer_joined' })

    ws1.close(); ws2.close()
    await Promise.all([closeWait(ws1), closeWait(ws2)])
  })

  it('3人目の参加でroom_fullエラーを受け取る', async () => {
    const ws1 = connect()
    const ws2 = connect()
    await Promise.all([opened(ws1), opened(ws2)])

    ws1.send(JSON.stringify({ type: 'join', room: 'ROOM04', role: 'receiver' }))
    await recv(ws1) // joined

    const peerJoinedPromise = recv(ws1)
    ws2.send(JSON.stringify({ type: 'join', room: 'ROOM04', role: 'receiver' }))
    await Promise.all([recv(ws2), peerJoinedPromise]) // joined + peer_joined

    const ws3 = connect()
    await opened(ws3)
    ws3.send(JSON.stringify({ type: 'join', room: 'ROOM04', role: 'receiver' }))
    const msg = await recv(ws3)
    expect(msg).toMatchObject({ type: 'error', code: 'room_full' })

    ws1.close(); ws2.close(); ws3.close()
    await Promise.all([closeWait(ws1), closeWait(ws2), closeWait(ws3)])
  })

  it('参加済みの接続からの再参加を拒否し、切断時に元のルームから退出する', async () => {
    const ws = connect()
    const peer = connect()
    try {
      await Promise.all([opened(ws), opened(peer)])
      ws.send(JSON.stringify({ type: 'join', room: 'ROOM09', role: 'receiver' }))
      expect(await recv(ws)).toMatchObject({ type: 'joined', peers: 1 })

      for (const room of ['ROOM09', 'ROOM10']) {
        ws.send(JSON.stringify({ type: 'join', room, role: 'receiver' }))
        expect(await recv(ws)).toMatchObject({ type: 'error', code: 'already_joined' })
      }

      const peerJoined = recv(ws)
      peer.send(JSON.stringify({ type: 'join', room: 'ROOM09', role: 'receiver' }))
      expect(await recv(peer)).toMatchObject({ type: 'joined', peers: 2 })
      expect(await peerJoined).toMatchObject({ type: 'peer_joined' })

      const peerLeft = recv(peer)
      ws.close()
      expect(await peerLeft).toMatchObject({ type: 'peer_left' })
    } finally {
      ws.close()
      peer.close()
      await Promise.all([closeWait(ws), closeWait(peer)])
    }
  })
})

describe('入力エラー', () => {
  it('不正な形式の入力を拒否し、同じ接続から正常な入力を受け付ける', async () => {
    const ws = connect()
    const join = { type: 'join', room: 'VALID01', role: 'receiver' }
    try {
      await opened(ws)
      const invalidMessages = [
        '{', 'null', '[]', '{}',
        JSON.stringify({ ...join, type: 'unknown' }),
        JSON.stringify({ ...join, role: 'viewer' }),
        JSON.stringify({ type: 'join', room: join.room }),
        JSON.stringify({ ...join, room: 42 }),
        JSON.stringify({ ...join, room: '' }),
        JSON.stringify({ ...join, room: 'ROOM 01' }),
        JSON.stringify({ ...join, room: 'A'.repeat(65) }),
        Buffer.from(JSON.stringify(join)),
      ]
      for (const message of invalidMessages) {
        ws.send(message)
        expect(await recv(ws)).toMatchObject({ type: 'error', code: 'invalid_message' })
      }

      ws.send(JSON.stringify({ type: 'ice', candidate: null }))
      expect(await recv(ws)).toMatchObject({ type: 'error', code: 'not_joined' })

      ws.send(JSON.stringify(join))
      expect(await recv(ws)).toMatchObject({ type: 'joined', peers: 1 })
    } finally {
      ws.close()
      await closeWait(ws)
    }
  })

  it('64 KiB まで受信し、断片化したメッセージが上限を超えると 1009 で閉じる', async () => {
    const ws = connect()
    try {
      await opened(ws)
      const join = JSON.stringify({ type: 'join', room: 'LIMIT1', role: 'receiver' })
      const payload = join.padEnd(64 * 1024)
      ws.send(payload)
      expect(await recv(ws)).toMatchObject({ type: 'joined', peers: 1 })

      const closed = once(ws, 'close', { signal: AbortSignal.timeout(3000) })
      ws.send(payload, { fin: false })
      ws.send(' ', { fin: true })
      const [code] = await closed
      expect(code).toBe(1009)
    } finally {
      ws.terminate()
      await closeWait(ws)
    }
  })
})

describe('シグナリング', () => {
  async function setupRoom(room: string): Promise<[WebSocket, WebSocket]> {
    const ws1 = connect()
    const ws2 = connect()
    await Promise.all([opened(ws1), opened(ws2)])

    ws1.send(JSON.stringify({ type: 'join', room, role: 'receiver' }))
    await recv(ws1)

    const peerJoinedPromise = recv(ws1)
    ws2.send(JSON.stringify({ type: 'join', room, role: 'receiver' }))
    await Promise.all([recv(ws2), peerJoinedPromise])

    return [ws1, ws2]
  }

  it('offerメッセージが相手ピアに転送される', async () => {
    const [ws1, ws2] = await setupRoom('ROOM05')

    const relayPromise = recv(ws1)
    ws2.send(JSON.stringify({ type: 'offer', sdp: { type: 'offer', sdp: 'v=0\r\n' } }))
    const relayed = await relayPromise

    expect(relayed).toMatchObject({ type: 'offer', sdp: { type: 'offer' } })

    ws1.close(); ws2.close()
    await Promise.all([closeWait(ws1), closeWait(ws2)])
  })

  it('answerメッセージが相手ピアに転送される', async () => {
    const [ws1, ws2] = await setupRoom('ROOM06')

    const relayPromise = recv(ws2)
    ws1.send(JSON.stringify({ type: 'answer', sdp: { type: 'answer', sdp: 'v=0\r\n' } }))
    const relayed = await relayPromise

    expect(relayed).toMatchObject({ type: 'answer', sdp: { type: 'answer' } })

    ws1.close(); ws2.close()
    await Promise.all([closeWait(ws1), closeWait(ws2)])
  })

  it('iceメッセージが相手ピアに転送される', async () => {
    const [ws1, ws2] = await setupRoom('ROOM07')
    try {
      const candidate = {
        candidate: 'candidate:1 1 UDP 2122252543 192.168.1.1 54321 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
        usernameFragment: null,
      }
      ws2.send(JSON.stringify({ type: 'ice', candidate: { ...candidate, extra: 'example' }, extra: 'example' }))
      expect(await recv(ws1)).toEqual({ type: 'ice', candidate })
    } finally {
      ws1.close()
      ws2.close()
      await Promise.all([closeWait(ws1), closeWait(ws2)])
    }
  })

  it('必須項目が不正なシグナリングを転送せず、ICE の終了通知を転送する', async () => {
    const [ws1, ws2] = await setupRoom('SIGNAL1')
    try {
      const received: unknown[] = []
      ws1.on('message', (data) => received.push(JSON.parse(data.toString())))
      const invalidMessages = [
        { type: 'offer' },
        { type: 'offer', sdp: { type: 'answer', sdp: 'v=0\r\n' } },
        { type: 'answer', sdp: { type: 'answer', sdp: 42 } },
        { type: 'ice' },
        { type: 'ice', candidate: { candidate: 42 } },
        { type: 'ice', candidate: { candidate: '', sdpMid: 0 } },
        { type: 'ice', candidate: { candidate: '', sdpMLineIndex: -1 } },
        { type: 'ice', candidate: { candidate: '', usernameFragment: true } },
      ]
      for (const message of invalidMessages) {
        ws2.send(JSON.stringify(message))
        expect(await recv(ws2)).toMatchObject({ type: 'error', code: 'invalid_message' })
      }

      ws2.send(JSON.stringify({ type: 'ice', candidate: null }))
      await vi.waitFor(() => expect(received).toEqual([{ type: 'ice', candidate: null }]))
    } finally {
      ws1.close()
      ws2.close()
      await Promise.all([closeWait(ws1), closeWait(ws2)])
    }
  })
})

describe('切断', () => {
  it('一方が切断すると相手にpeer_leftが通知される', async () => {
    const ws1 = connect()
    const ws2 = connect()
    await Promise.all([opened(ws1), opened(ws2)])

    ws1.send(JSON.stringify({ type: 'join', room: 'ROOM08', role: 'receiver' }))
    await recv(ws1)

    const peerJoinedPromise = recv(ws1)
    ws2.send(JSON.stringify({ type: 'join', room: 'ROOM08', role: 'receiver' }))
    await Promise.all([recv(ws2), peerJoinedPromise])

    const peerLeftPromise = recv(ws1)
    ws2.close()
    const msg = await peerLeftPromise

    expect(msg).toMatchObject({ type: 'peer_left' })

    ws1.close()
    await Promise.all([closeWait(ws1), closeWait(ws2)])
  })
})

describe('アカウント変更後の接続', () => {
  async function loginCookie(username: string): Promise<string> {
    const res = await request(app).post('/auth/local/login').type('form')
      .send({ username, password: 'pass1234' }).expect(302).expect('Location', '/')
    const cookies = ([] as string[]).concat(res.headers['set-cookie'])
    return cookies[0].split(';')[0]
  }

  it('管理者を降格した後も既存の送信接続はシグナリングできる', async () => {
    await createUser({ username: 'admin', password: 'pass1234', role: 'admin' })
    const target = await createUser({ username: 'sender', password: 'pass1234', role: 'admin' })
    const adminCookie = await loginCookie('admin')
    const receiver = connect()
    const sender = connect(await loginCookie('sender'))
    try {
      await Promise.all([opened(receiver), opened(sender)])
      receiver.send(JSON.stringify({ type: 'join', room: 'DEMOTION', role: 'receiver' }))
      expect(await recv(receiver)).toMatchObject({ type: 'joined' })

      const peerJoined = recv(receiver)
      sender.send(JSON.stringify({ type: 'join', room: 'DEMOTION', role: 'sender' }))
      expect(await recv(sender)).toMatchObject({ type: 'joined', role: 'sender' })
      expect(await peerJoined).toMatchObject({ type: 'peer_joined' })

      await request(app).patch(`/admin/api/users/${target.id}`).set('Cookie', adminCookie)
        .send({ role: 'user' }).expect(200)

      const relayed = recv(receiver)
      sender.send(JSON.stringify({ type: 'offer', sdp: { type: 'offer', sdp: 'v=0\r\n' } }))
      expect(await relayed).toMatchObject({ type: 'offer' })
    } finally {
      receiver.close()
      sender.close()
      await Promise.all([closeWait(receiver), closeWait(sender)])
    }
  })

  it.each(['無効化', '削除'])('%sの直後に既存の送信接続を閉じ、同じセッションでの再参加を拒否する', async (action) => {
    await createUser({ username: 'admin', password: 'pass1234', role: 'admin' })
    const target = await createUser({ username: 'sender', password: 'pass1234' })
    const adminCookie = await loginCookie('admin')
    const senderCookie = await loginCookie('sender')
    const receiver = connect()
    const sender = connect(senderCookie)
    let reconnect: WebSocket | undefined
    try {
      await Promise.all([opened(receiver), opened(sender)])
      receiver.send(JSON.stringify({ type: 'join', room: 'REVOCATION', role: 'receiver' }))
      expect(await recv(receiver)).toMatchObject({ type: 'joined' })

      const peerJoined = recv(receiver)
      sender.send(JSON.stringify({ type: 'join', room: 'REVOCATION', role: 'sender' }))
      expect(await recv(sender)).toMatchObject({ type: 'joined', role: 'sender' })
      expect(await peerJoined).toMatchObject({ type: 'peer_joined' })

      const received: unknown[] = []
      receiver.on('message', (data) => received.push(JSON.parse(data.toString())))
      const path = `/admin/api/users/${target.id}`
      if (action === '無効化') {
        await request(app).patch(path).set('Cookie', adminCookie).send({ enabled: false }).expect(200)
      } else {
        await request(app).delete(path).set('Cookie', adminCookie).expect(200)
      }

      await vi.waitFor(() => expect(sender.readyState).toBe(WebSocket.CLOSED))
      await vi.waitFor(() => expect(received).toEqual([{ type: 'peer_left' }]))

      reconnect = connect(senderCookie)
      await opened(reconnect)
      reconnect.send(JSON.stringify({ type: 'join', room: 'REVOCATION', role: 'sender' }))
      expect(await recv(reconnect)).toMatchObject({ type: 'error', code: 'auth_required' })
    } finally {
      const sockets = reconnect ? [receiver, sender, reconnect] : [receiver, sender]
      for (const socket of sockets) socket.close()
      await Promise.all(sockets.map(closeWait))
    }
  })
})

describe('heartbeat', () => {
  it('接続後30秒でpingフレームを送信する', async () => {
    vi.useFakeTimers()
    try {
      const ws = connect()
      await opened(ws)

      const pingPromise = new Promise<void>((resolve) => ws.once('ping', resolve))
      vi.advanceTimersByTime(30_000)
      vi.useRealTimers()
      await pingPromise

      ws.close()
      await closeWait(ws)
    } finally {
      vi.useRealTimers()
    }
  })
})
