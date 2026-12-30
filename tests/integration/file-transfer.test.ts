import { readFileSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const app = readFileSync('public/app.js', 'utf8')

class TestElement extends EventTarget {
  classList = { add() {}, remove() {}, toggle() {} }
  innerHTML = ''
  textContent = ''
  style = {}
  value = 'ROOM'
  files: File[] = []
  children: TestElement[] = []

  remove() {}
  removeAttribute() {}

  querySelector(selector: string) {
    return selector === '.empty-msg' ? null : new TestElement()
  }

  prepend(element: TestElement) {
    this.children.unshift(element)
  }
}

type Frame = string | ArrayBuffer

function createPeer(authenticated: boolean) {
  const elements = new Map<string, TestElement>()
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new TestElement())
    return elements.get(id)!
  }
  const blobs: Blob[] = []
  const outgoing: Frame[] = []
  const channel = {
    readyState: 'open',
    bufferedAmount: 0,
    send: (data: Frame) => outgoing.push(data),
    onmessage: (_event: { data: Frame }) => {},
  }
  let socket: EventTarget
  let connection: TestPeerConnection

  class TestPeerConnection {
    ondatachannel: ((event: { channel: typeof channel }) => void) | null = null
    constructor() { connection = this }
    close() {}
    createDataChannel() { return channel }
    async createOffer() {}
    async setLocalDescription() {}
  }

  runInNewContext(app, {
    document: {
      getElementById: element,
      createElement: () => new TestElement(),
      documentElement: { dataset: {} },
      addEventListener() {},
    },
    fetch: async () => ({ json: async () => ({ authenticated, user: {} }) }),
    location: { search: '', protocol: 'https:', host: 'watasu.test' },
    WebSocket: class extends EventTarget {
      readyState = 0
      constructor() {
        super()
        socket = this
      }
      close() {}
    },
    RTCPeerConnection: TestPeerConnection,
    FileReader: class {
      onload: ((event: { target: { result: ArrayBuffer } }) => void) | null = null
      async readAsArrayBuffer(chunk: Blob) {
        this.onload?.({ target: { result: await chunk.arrayBuffer() } })
      }
    },
    Blob,
    URL: { createObjectURL: (blob: Blob) => `blob:test/${blobs.push(blob) - 1}` },
    URLSearchParams,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
    clearTimeout,
  })

  return {
    outgoing,
    async connect() {
      await nextTurn()
      element(authenticated ? 'btn-create' : 'btn-join').dispatchEvent(new Event('click'))
      const msg = authenticated ? { type: 'peer_joined' } : { type: 'joined', room: 'ROOM' }
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }))
      if (!authenticated) connection.ondatachannel!({ channel })
    },
    select(file: File) {
      const input = element('file-input')
      input.files = [file]
      input.dispatchEvent(new Event('change'))
    },
    drop(file: File) {
      const event = Object.assign(new Event('drop'), { dataTransfer: { files: [file] } })
      element('drop-zone').dispatchEvent(event)
    },
    receive(data: Frame) { channel.onmessage({ data }) },
    status() { return element('send-speed').textContent },
    async downloads() {
      const files = element('received-list').children.flatMap(({ innerHTML }) => {
        const link = innerHTML.match(/href="blob:test\/(\d+)" download="([^"]*)"/)
        return link ? [{ name: link[2], blob: blobs[Number(link[1])] }] : []
      })
      return Promise.all(files.map(async ({ name, blob }) => ({ name, content: await blob.text() })))
    },
  }
}

describe('DataChannel file transfer', () => {
  it('keeps each name with its content when file selection and drop overlap', async () => {
    const sender = createPeer(true)
    const receiver = createPeer(false)
    await sender.connect()
    await receiver.connect()

    const firstContent = 'a'.repeat(64 * 1024 + 1)
    const first = new File([firstContent], 'first.txt')
    const second = new File(['second content'], 'second.txt')
    sender.select(first)
    sender.drop(second)
    await vi.waitFor(() => expect(sender.outgoing).toHaveLength(5))

    const [firstHeader, firstChunk, lastChunk, secondHeader, secondChunk] = sender.outgoing
    expect(JSON.parse(firstHeader as string).name).toBe(first.name)
    receiver.receive(firstHeader)
    receiver.receive(firstChunk)
    expect(await receiver.downloads()).toEqual([])
    receiver.receive(lastChunk)
    expect((await receiver.downloads()).map(file => file.name)).toEqual([first.name])
    receiver.receive(secondHeader)
    receiver.receive(secondChunk)
    const downloads = await receiver.downloads()
    expect(downloads.map(file => file.name)).toEqual([second.name, first.name])
    expect(downloads[0].content).toBe('second content')
    expect(downloads[1].content).toBe(firstContent)
  })

  it('does not offer a download if the received bytes exceed the declared size', async () => {
    const receiver = createPeer(false)
    await receiver.connect()

    receiver.receive(JSON.stringify({ name: 'truncated.txt', size: 2, type: 'text/plain' }))
    receiver.receive(new TextEncoder().encode('abc').buffer)
    expect(await receiver.downloads()).toEqual([])
  })

  it('discards the incomplete file when the following header is invalid', async () => {
    const receiver = createPeer(false)
    await receiver.connect()

    receiver.receive(JSON.stringify({ name: 'incomplete.txt', size: 2, type: 'text/plain' }))
    receiver.receive(new TextEncoder().encode('a').buffer)
    receiver.receive(JSON.stringify({ name: 'invalid.txt' }))
    receiver.receive(new TextEncoder().encode('b').buffer)
    expect(await receiver.downloads()).toEqual([])
  })

  it('continues sending queued files after a local file read fails', async () => {
    const sender = createPeer(true)
    const receiver = createPeer(false)
    await sender.connect()
    await receiver.connect()

    const unreadable = new File(['data'], 'unreadable.txt')
    const chunk = new Blob(['data'])
    vi.spyOn(chunk, 'arrayBuffer').mockRejectedValue(new Error('File unavailable'))
    vi.spyOn(unreadable, 'slice').mockReturnValue(chunk)
    sender.select(unreadable)
    sender.drop(new File(['next'], 'next.txt'))

    await vi.waitFor(() => expect(sender.status()).toMatch(/^完了/))
    for (const frame of sender.outgoing) receiver.receive(frame)
    expect(await receiver.downloads()).toEqual([{ name: 'next.txt', content: 'next' }])
  })

  it('offers an empty file as soon as its header arrives', async () => {
    const receiver = createPeer(false)
    await receiver.connect()

    receiver.receive(JSON.stringify({ name: 'empty.txt', size: 0, type: 'text/plain' }))
    expect(await receiver.downloads()).toEqual([{ name: 'empty.txt', content: '' }])
  })
})
