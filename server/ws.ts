import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage, Server } from 'http'
import logger from './logger'
import { getSessionFromRequest } from './session'
import { resolveSessionUser, sessionUserId } from './access'
import { onUserAccessRevoked } from './users'

class AppWebSocket extends WebSocket {
  userId: string | null = null
  userName?: string
  roomId: string | null = null
}

export function setupWS(server: Server, secret: string): void {
  const wss   = new WebSocketServer({ noServer: true, WebSocket: AppWebSocket })
  const rooms = new Map<string, Set<AppWebSocket>>()

  function leaveRoom(ws: AppWebSocket): void {
    const { roomId } = ws
    if (!roomId) return
    ws.roomId = null
    const room = rooms.get(roomId)
    if (!room?.delete(ws)) return
    broadcast(room, ws, { type: 'peer_left' })
    logger.info({ room: roomId, user: ws.userName ?? '(anonymous)' }, 'ws: left')
    if (room.size === 0) rooms.delete(roomId)
  }

  const unsubscribe = onUserAccessRevoked((userId) => {
    for (const ws of wss.clients) {
      if (ws.userId !== userId) continue
      ws.close(1008, 'Account access revoked')
      ws.resume()
      leaveRoom(ws)
    }
  })
  server.once('close', unsubscribe)

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })

  wss.on('connection', (ws, req) => {
    ws.pause()
    void getSessionFromRequest(req, secret).then(async (session) => {
      if (ws.readyState !== WebSocket.OPEN) return
      // Track the account before querying it so revocation also reaches pending connections.
      ws.userId = sessionUserId(session?.user?.sub)
      const user = await resolveSessionUser(session?.user)
      ws.userId = user?.id ?? null
      ws.userName = user?.profile.name
    }).catch((err) => {
      logger.error({ err }, 'ws: user authorization failed')
      ws.close(1011, 'Authorization unavailable')
    }).finally(() => ws.resume())

    // Keep the connection alive through proxies that close idle WebSocket connections
    const heartbeat = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping()
    }, 30_000)

    ws.on('message', (raw) => {
      if (ws.readyState !== WebSocket.OPEN) return
      if ((raw as Buffer).byteLength > 64 * 1024) {
        ws.send(JSON.stringify({ type: 'error', code: 'message_too_large', message: 'メッセージが大きすぎます' }))
        return
      }
      let msg: Record<string, string>
      try { msg = JSON.parse(raw.toString()) } catch { return }

      switch (msg['type']) {
        case 'join': {
          const { room, role } = msg
          if (!room || !role) return
          if (role === 'sender' && !ws.userId) {
            logger.warn({ room, ip: (ws as unknown as { _socket?: { remoteAddress?: string } })._socket?.remoteAddress }, 'ws: auth required')
            return ws.send(JSON.stringify({ type: 'error', code: 'auth_required', message: '送信にはログインが必要です' }))
          }
          if (!rooms.has(room)) rooms.set(room, new Set())
          const roomSet = rooms.get(room)!
          if (roomSet.size >= 2) {
            logger.warn({ room }, 'ws: room full')
            return ws.send(JSON.stringify({ type: 'error', code: 'room_full', message: 'ルームが満員です' }))
          }
          roomSet.add(ws)
          ws.roomId = room
          ws.send(JSON.stringify({ type: 'joined', room, peers: roomSet.size, role }))
          logger.info({ room, role, user: ws.userName ?? '(anonymous)' }, 'ws: joined')
          if (roomSet.size === 2) {
            broadcast(roomSet, ws, { type: 'peer_joined' })
            logger.info({ room }, 'ws: p2p ready')
          }
          break
        }
        case 'offer':
        case 'answer':
        case 'ice': {
          if (!ws.roomId) return
          const roomSet = rooms.get(ws.roomId)
          if (roomSet) broadcast(roomSet, ws, msg)
          break
        }
      }
    })

    ws.on('close', () => {
      clearInterval(heartbeat)
      leaveRoom(ws)
    })
  })
}

function broadcast(roomSet: Set<AppWebSocket>, sender: AppWebSocket, msg: object): void {
  const data = JSON.stringify(msg)
  for (const peer of roomSet) {
    if (peer !== sender && peer.readyState === WebSocket.OPEN) peer.send(data)
  }
}
