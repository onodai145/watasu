import { BlockList, isIP, SocketAddress } from 'node:net'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'
import logger from './logger'

function parseAddress(address: string): SocketAddress | undefined {
  const version = isIP(address)
  if (!version || address.includes('%')) return undefined
  return new SocketAddress({ address, family: version === 6 ? 'ipv6' : 'ipv4' })
}

function loadTrustedProxies(value: string | undefined): BlockList | undefined {
  const config = value?.trim()
  if (!config || config === '0') return undefined

  const proxies = new BlockList()
  for (const entry of config.split(',')) {
    const [address, prefix, extra] = entry.trim().split('/')
    const ip = parseAddress(address)
    const maxPrefix = ip?.family === 'ipv6' ? 128 : 32
    if (!ip || extra !== undefined ||
        (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > maxPrefix))) {
      logger.warn('Invalid TRUST_PROXY setting; X-Forwarded-For will be ignored')
      return undefined
    }
    if (prefix === undefined) proxies.addAddress(ip.address, ip.family)
    else proxies.addSubnet(ip.address, Number(prefix), ip.family)
  }
  return proxies
}

const trustedProxies = loadTrustedProxies(process.env.TRUST_PROXY)

export function getClientIp(c: Context): string {
  let remote: string | undefined
  try {
    remote = getConnInfo(c).remote.address
  } catch {
    // Without socket information, the forwarding header cannot be trusted.
    return ''
  }

  let client = remote && parseAddress(remote)
  if (!client) return remote ?? ''

  if (trustedProxies?.check(client.address, client.family)) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',') ?? []
    // Each trusted hop vouches only for the address immediately to its left.
    for (let i = forwarded.length - 1; i >= 0; i--) {
      const hop = parseAddress(forwarded[i].trim())
      if (!hop) break
      client = hop
      if (!trustedProxies.check(client.address, client.family)) break
    }
  }

  return client.address.replace(/^::ffff:(?=\d+\.)/, '')
}
