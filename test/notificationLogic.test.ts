// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Fetcher, LiveStore } from 'rdflib'
import { createNotificationLogic } from '../src/notification/notificationLogic'

const topic = 'https://pod.example/notes/index.ttl'
const relation = 'http://www.w3.org/ns/solid/terms#updatesViaStreamingHttp2023'

function createFetcher(link: string | null) {
  const webOperation = vi.fn<Fetcher['webOperation']>()
    .mockResolvedValue(new Response(null, {
      headers: link ? { link } : undefined
    }))
  const fetch = vi.fn<Fetcher['_fetch']>()
  return { webOperation, _fetch: fetch }
}

function createLogic(fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>) {
  return createNotificationLogic({ fetcher } as LiveStore)
}

describe('Notification logic', () => {
  it('does not open a stream when no channel is advertised', async () => {
    const fetcher = createFetcher('<other>; rel="type"')
    fetcher._fetch.mockResolvedValue(new Response('', {
      headers: { 'content-type': 'text/turtle' }
    }))
    const logic = createLogic(fetcher)
    const subscription = await logic.subscribeToStreamingUpdates(topic, {
      onChange: vi.fn(),
      onError: vi.fn()
    })

    expect(subscription).toBeNull()
    expect(fetcher.webOperation).toHaveBeenCalledWith('HEAD', topic)
    expect(fetcher._fetch).toHaveBeenCalledWith(
      'https://pod.example/.well-known/solid',
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('discovers channel types from an RDF service description', async () => {
    const descriptionUrl = 'https://pod.example/.well-known/solid'
    const fetcher = createFetcher(`<${descriptionUrl}>; rel="http://www.w3.org/ns/solid/terms#storageDescription"`)
    fetcher._fetch.mockResolvedValue(new Response(`
      @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
      <https://pod.example/.notifications/WebSocketChannel2023/>
        notify:channelType notify:WebSocketChannel2023 .
    `, {
      headers: { 'content-type': 'text/turtle' }
    }))
    const logic = createLogic(fetcher)

    await expect(logic.discoverNotificationChannels(topic)).resolves.toEqual([{
      type: 'WebSocketChannel2023',
      url: 'https://pod.example/.notifications/WebSocketChannel2023/',
      source: 'description'
    }])
  })

  it('discovers the legacy Updates-Via WebSocket from the response header', async () => {
    const fetcher = createFetcher(null)
    fetcher.webOperation.mockResolvedValue(new Response(null, {
      headers: { 'updates-via': '/.notifications/socket' }
    }))
    const logic = createLogic(fetcher)

    await expect(logic.discoverNotificationChannels(topic)).resolves.toEqual([{
      type: 'UpdatesViaWebSocket',
      url: 'https://pod.example/.notifications/socket',
      source: 'header'
    }])
  })

  it('prefers a modern WebSocket subscription over Streaming HTTP', async () => {
    const originalWebSocket = globalThis.WebSocket
    const sockets: FakeWebSocket[] = []
    class FakeWebSocket {
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(readonly url: string) { sockets.push(this) }
      close() { this.onclose?.() }
    }
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    try {
      const descriptionUrl = 'https://pod.example/.well-known/solid'
      const fetcher = createFetcher(
        `<${descriptionUrl}>; rel="http://www.w3.org/ns/solid/terms#storageDescription"`
      )
      fetcher._fetch
        .mockResolvedValueOnce(new Response(`
          @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
          <https://pod.example/.notifications/WebSocketChannel2023/>
            notify:channelType notify:WebSocketChannel2023 .
        `, { headers: { 'content-type': 'text/turtle' } }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          receiveFrom: 'wss://pod.example/.notifications/WebSocketChannel2023/abc'
        }), { headers: { 'content-type': 'application/ld+json' } }))
      const onChange = vi.fn()
      const logic = createLogic(fetcher)
      const subscription = await logic.subscribeToUpdates(topic, {
        onChange,
        onError: vi.fn()
      })

      expect(fetcher._fetch).toHaveBeenCalledWith(
        'https://pod.example/.notifications/WebSocketChannel2023/',
        expect.objectContaining({
          method: 'POST',
          credentials: 'include',
          body: expect.stringContaining('"@type":"http://www.w3.org/ns/solid/notifications#WebSocketChannel2023"')
        })
      )
      expect(sockets[0].url).toBe('wss://pod.example/.notifications/WebSocketChannel2023/abc')
      sockets[0].onopen?.()
      sockets[0].onmessage?.({ data: 'notification' })
      expect(onChange).toHaveBeenCalledOnce()
      subscription?.close()
    } finally {
      globalThis.WebSocket = originalWebSocket
    }
  })

  it('ignores modern WebSocket errors after close', async () => {
    const originalWebSocket = globalThis.WebSocket
    const sockets: FakeWebSocket[] = []
    class FakeWebSocket {
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(readonly url: string) { sockets.push(this) }
      close() {}
    }
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    try {
      const descriptionUrl = 'https://pod.example/.well-known/solid'
      const fetcher = createFetcher(
        `<${descriptionUrl}>; rel="http://www.w3.org/ns/solid/terms#storageDescription"`
      )
      fetcher._fetch.mockResolvedValueOnce(new Response(`
        @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
        <https://pod.example/.notifications/WebSocketChannel2023/>
          notify:channelType notify:WebSocketChannel2023 .
      `, { headers: { 'content-type': 'text/turtle' } }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          receiveFrom: 'wss://pod.example/.notifications/WebSocketChannel2023/abc'
        }), { headers: { 'content-type': 'application/ld+json' } }))
      const onError = vi.fn()
      const onStateChange = vi.fn()
      const logic = createLogic(fetcher)
      const subscription = await logic.subscribeToUpdates(topic, {
        onChange: vi.fn(),
        onError,
        onStateChange
      })

      subscription?.close()
      sockets[0].onerror?.()

      expect(onError).not.toHaveBeenCalled()
      expect(onStateChange).not.toHaveBeenCalledWith('error')
    } finally {
      globalThis.WebSocket = originalWebSocket
    }
  })

  it('subscribes to Updates-Via and sends the topic subscription', async () => {
    const originalWebSocket = globalThis.WebSocket
    const sockets: FakeWebSocket[] = []
    class FakeWebSocket {
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      sent: string[] = []
      constructor(readonly url: string) { sockets.push(this) }
      send(message: string) { this.sent.push(message) }
      close() { this.onclose?.() }
    }
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    try {
      const fetcher = createFetcher(null)
      fetcher.webOperation.mockResolvedValue(new Response(null, {
        headers: { 'updates-via': 'https://pod.example/updates' }
      }))
      const onChange = vi.fn()
      const logic = createLogic(fetcher)
      const subscription = await logic.subscribeToUpdates(topic, { onChange, onError: vi.fn() })

      expect(sockets[0].url).toBe('wss://pod.example/updates')
      sockets[0].onopen?.()
      expect(sockets[0].sent).toEqual([`sub ${topic}`])
      sockets[0].onmessage?.({ data: `pub ${topic}` })
      expect(onChange).toHaveBeenCalledOnce()
      subscription?.close()
    } finally {
      globalThis.WebSocket = originalWebSocket
    }
  })

  it('ignores Updates-Via WebSocket errors after close', async () => {
    const originalWebSocket = globalThis.WebSocket
    const sockets: FakeWebSocket[] = []
    class FakeWebSocket {
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(readonly url: string) { sockets.push(this) }
      send(_message: string) {}
      close() {}
    }
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    try {
      const fetcher = createFetcher(null)
      fetcher.webOperation.mockResolvedValue(new Response(null, {
        headers: { 'updates-via': 'https://pod.example/updates' }
      }))
      const onError = vi.fn()
      const onStateChange = vi.fn()
      const logic = createLogic(fetcher)
      const subscription = await logic.subscribeToUpdates(topic, {
        onChange: vi.fn(),
        onError,
        onStateChange
      })

      subscription?.close()
      sockets[0].onerror?.()

      expect(onError).not.toHaveBeenCalled()
      expect(onStateChange).not.toHaveBeenCalledWith('error')
    } finally {
      globalThis.WebSocket = originalWebSocket
    }
  })

  it('backs off repeated Updates-Via disconnects and stops after close', async () => {
    vi.useFakeTimers()
    const originalWebSocket = globalThis.WebSocket
    const sockets: FakeWebSocket[] = []
    class FakeWebSocket {
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(readonly url: string) { sockets.push(this) }
      send(_message: string) {}
      close() { this.onclose?.() }
    }
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket

    try {
      const fetcher = createFetcher(null)
      fetcher.webOperation.mockResolvedValue(new Response(null, {
        headers: { 'updates-via': 'https://pod.example/updates' }
      }))
      const logic = createLogic(fetcher)
      const subscription = await logic.subscribeToUpdates(topic, {
        onChange: vi.fn(),
        onError: vi.fn()
      })

      expect(sockets).toHaveLength(1)
      const retryDelays = [1500, 3000, 6000, 12000, 24000, 30000]
      for (let index = 0; index < retryDelays.length; index += 1) {
        const delay = retryDelays[index]
        sockets[sockets.length - 1]?.onclose?.()
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(sockets).toHaveLength(index + 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(sockets).toHaveLength(index + 2)
      }

      subscription?.close()
      await vi.advanceTimersByTimeAsync(60000)
      expect(sockets).toHaveLength(retryDelays.length + 1)
    } finally {
      globalThis.WebSocket = originalWebSocket
      vi.useRealTimers()
    }
  })

  it('uses the advertised relative channel and stops receiving updates after close', async () => {
    const fetcher = createFetcher(`<other>; rel="type", </stream>; title="Updates"; rel="alternate ${relation}"`)
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start: controller => { stream = controller }
    })
    fetcher._fetch.mockResolvedValue(new Response(body))
    const onChange = vi.fn()
    const onError = vi.fn()
    const onStateChange = vi.fn()
    const logic = createLogic(fetcher)

    const subscription = await logic.subscribeToStreamingUpdates(topic, {
      onChange,
      onError,
      onStateChange
    })
    expect(subscription).not.toBeNull()
    expect(fetcher._fetch).toHaveBeenCalledWith(
      'https://pod.example/stream',
      expect.objectContaining({ method: 'GET', credentials: 'include' })
    )
    const signal = fetcher._fetch.mock.calls[0][1]?.signal
    expect(onStateChange).toHaveBeenCalledWith('connected')
    stream?.enqueue(new TextEncoder().encode('notification'))
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce())
    expect(onStateChange).toHaveBeenCalledWith('changed')

    subscription?.close()
    expect(signal?.aborted).toBe(true)
    stream?.enqueue(new TextEncoder().encode('another notification'))
    stream?.close()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(onChange).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports a stream failure and reconnects unless closed', async () => {
    vi.useFakeTimers()
    try {
      const fetcher = createFetcher(`</stream>; rel="${relation}"`)
      fetcher._fetch.mockRejectedValue('connection failed')
      const onError = vi.fn()
      const logic = createLogic(fetcher)
      const subscription = await logic.subscribeToStreamingUpdates(topic, {
        onChange: vi.fn(),
        onError
      })
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(new Error('connection failed')))

      await vi.advanceTimersByTimeAsync(1000)
      expect(fetcher._fetch).toHaveBeenCalledTimes(2)
      subscription?.close()
      await vi.advanceTimersByTimeAsync(30000)
      expect(fetcher._fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('propagates discovery errors', async () => {
    const fetcher = createFetcher(null)
    fetcher.webOperation.mockRejectedValue(new Error('HEAD failed'))
    const logic = createLogic(fetcher)

    await expect(logic.subscribeToStreamingUpdates(topic, {
      onChange: vi.fn(),
      onError: vi.fn()
    })).rejects.toThrow('HEAD failed')
  })
})
