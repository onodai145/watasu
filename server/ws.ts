import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage, Server } from 'http'
import logger from './logger'
import { getSessionFromRequest } from './session'
import { resolveSessionUser, sessionUserId } from './access'
import { onUserAccessRevoked } from './users'

type IceCandidate = {
  candidate: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
  usernameFragment?: string | null
}

type SignalingMessage =
  | { type: 'join'; room: string; role: 'sender' | 'receiver' }
  | { type: 'offer' | 'answer'; sdp: { type: 'offer' | 'answer'; sdp: string } }
  | { type: 'ice'; candidate: IceCandidate | null }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseIceCandidate(value: unknown): IceCandidate | null | undefined {
  if (value === null) return null // End of ICE gathering from RTCPeerConnection
  if (!isRecord(value)) return

  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value
  if (typeof candidate !== 'string') return
  if (sdpMid != null && typeof sdpMid !== 'string') return
  if (usernameFragment != null && typeof usernameFragment !== 'string') return
  if (sdpMLineIndex != null && (typeof sdpMLineIndex !== 'number' ||
    !Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0 || sdpMLineIndex > 65535)) return
  return { candidate, sdpMid, sdpMLineIndex, usernameFragment }
}

function parseMessage(text: string): SignalingMessage | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return
  }
  if (!isRecord(value)) return

  const { type } = value
  switch (type) {
    case 'join': {
      const { room, role } = value
      if (typeof room !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(room)) return
      if (role !== 'sender' && role !== 'receiver') return
      return { type, room, role }
    }
    case 'offer':
    case 'answer': {
      const { sdp } = value
      if (!isRecord(sdp) || sdp.type !== type || typeof sdp.sdp !== 'string' || !sdp.sdp.trim()) return
      return { type, sdp: { type, sdp: sdp.sdp } }
    }
    case 'ice': {
      const candidate = parseIceCandidate(value.candidate)
      if (candidate !== undefined) return { type, candidate }
    }
  }
}

class AppWebSocket extends WebSocket {
  userId: string | null = null
  userName?: string
  roomId: string | null = null
}

export function setupWS(server: Server, secret: string): void {
  const wss = new WebSocketServer({ noServer: true, WebSocket: AppWebSocket, maxPayload: 64 * 1024 })
  const rooms = new Map<string, Set<AppWebSocket>>()

  function leaveRoom(ws: AppWebSocket): void {
    const { roomId } = ws
    if (roomId === null) return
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
    ws.on('error', (err) => {
      logger.warn({ err }, 'ws: connection error')
      leaveRoom(ws)
    })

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

    ws.on('message', (raw, isBinary) => {
      if (ws.readyState !== WebSocket.OPEN) return
      const msg = isBinary ? undefined : parseMessage(raw.toString())
      if (!msg) return sendError(ws, 'invalid_message', 'メッセージの形式が正しくありません')

      switch (msg.type) {
        case 'join': {
          const { room, role } = msg
          if (ws.roomId !== null) {
            return sendError(ws, 'already_joined', 'すでにルームに参加しています')
          }
          if (role === 'sender' && !ws.userId) {
            logger.warn({ room, ip: req.socket.remoteAddress }, 'ws: auth required')
            return sendError(ws, 'auth_required', '送信にはログインが必要です')
          }
          if (!rooms.has(room)) rooms.set(room, new Set())
          const roomSet = rooms.get(room)!
          if (roomSet.size >= 2) {
            logger.warn({ room }, 'ws: room full')
            return sendError(ws, 'room_full', 'ルームが満員です')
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
          if (ws.roomId === null) return sendError(ws, 'not_joined', 'ルームに参加してください')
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

function sendError(ws: AppWebSocket, code: string, message: string): void {
  ws.send(JSON.stringify({ type: 'error', code, message }))
}

function broadcast(roomSet: Set<AppWebSocket>, sender: AppWebSocket, msg: object): void {
  const data = JSON.stringify(msg)
  for (const peer of roomSet) {
    if (peer !== sender && peer.readyState === WebSocket.OPEN) peer.send(data)
  }
}
