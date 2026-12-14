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

function createModernWebSocketFetcher(subscription: { receiveFrom: string, endAt?: string }) {
  const fetcher = createFetcher(
    '<https://pod.example/description>; rel="http://www.w3.org/ns/solid/terms#storageDescription"'
  )
  fetcher._fetch
    .mockResolvedValueOnce(new Response(`
      @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
      <https://pod.example/subscriptions> notify:channelType notify:WebSocketChannel2023 .
    `, { headers: { 'content-type': 'text/turtle' } }))
    .mockResolvedValueOnce(Response.json(subscription))
  return fetcher
}

function mockWebSockets(onConstruct?: () => void) {
  const sockets: FakeWebSocket[] = []
  class FakeWebSocket {
    onopen: (() => void) | null = null
    onmessage: ((event: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: (() => void) | null = null
    constructor(readonly url: string) {
      onConstruct?.()
      sockets.push(this)
    }
    send(_message: string) {}
    close = vi.fn(() => this.onclose?.())
  }
  vi.stubGlobal('WebSocket', FakeWebSocket)
  return sockets
}

describe('Notification logic', () => {
  it('does not report failed setup attempts when a fallback transport succeeds', async () => {
    const sockets = mockWebSockets()
    try {
      const fetcher = createFetcher(null)
      fetcher.webOperation.mockResolvedValue(new Response(null, {
        headers: {
          link: '</description>; rel="http://www.w3.org/ns/solid/terms#storageDescription"',
          'updates-via': 'https://pod.example/legacy'
        }
      }))
      fetcher._fetch.mockImplementation(async url => {
        if (url === 'https://pod.example/description') {
          return new Response(`
            @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
            <https://pod.example/subscriptions> notify:channelType notify:WebSocketChannel2023 .
          `, { headers: { 'content-type': 'text/turtle' } })
        }
        if (url === 'https://pod.example/subscriptions') {
          return new Response(null, { status: 503 })
        }
        throw new Error(`Unexpected request: ${url}`)
      })
      const onError = vi.fn()
      const onStateChange = vi.fn()
      const subscription = await createLogic(fetcher).subscribeToUpdates(topic, {
        onChange: vi.fn(), onError, onStateChange
      })

      sockets[0].onopen?.()
      await vi.waitFor(() => expect(onStateChange).toHaveBeenCalledWith('connected'))
      expect(subscription).not.toBeNull()
      expect(fetcher._fetch).toHaveBeenCalledWith(
        'https://pod.example/subscriptions',
        expect.objectContaining({ method: 'POST' })
      )
      expect(onError).not.toHaveBeenCalled()
      expect(onStateChange).not.toHaveBeenCalledWith('error')
      expect(fetcher.webOperation).toHaveBeenCalledOnce()
      expect(fetcher._fetch.mock.calls.filter(([url]) => url === 'https://pod.example/description')).toHaveLength(1)
      subscription?.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports a discovery failure once without repeating discovery', async () => {
    const fetcher = createFetcher(null)
    fetcher.webOperation.mockRejectedValue(new Error('discovery failed'))
    const onError = vi.fn()
    const onStateChange = vi.fn()

    await expect(createLogic(fetcher).subscribeToUpdates(topic, {
      onChange: vi.fn(), onError, onStateChange
    })).resolves.toBeNull()

    expect(onError).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith(new Error('discovery failed'))
    expect(fetcher.webOperation).toHaveBeenCalledOnce()
    expect(onStateChange.mock.calls).toEqual([['error']])
  })

  it('reports setup failure when no supported fallback is available', async () => {
    mockWebSockets()
    try {
      const fetcher = createFetcher(
        '</description>; rel="http://www.w3.org/ns/solid/terms#storageDescription"'
      )
      fetcher._fetch
        .mockResolvedValueOnce(new Response(`
          @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
          <https://pod.example/websocket> notify:channelType notify:WebSocketChannel2023 .
          <https://pod.example/streaming> notify:channelType notify:StreamingHTTPChannel2023 .
        `, { headers: { 'content-type': 'text/turtle' } }))
        .mockResolvedValue(new Response(null, { status: 503 }))
      const onError = vi.fn()
      const onStateChange = vi.fn()

      await expect(createLogic(fetcher).subscribeToUpdates(topic, {
        onChange: vi.fn(), onError, onStateChange
      })).resolves.toBeNull()

      expect(onError).toHaveBeenCalledOnce()
      expect(onError.mock.calls[0][0].message).toContain('WebSocket notification subscription failed')
      expect(onError.mock.calls[0][0].message).not.toContain('Streaming notification subscription failed')
      expect(onStateChange.mock.calls).toEqual([['error']])
      expect(fetcher.webOperation).toHaveBeenCalledOnce()
      expect(fetcher._fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns no subscription when no channel is advertised', async () => {
    const fetcher = createFetcher('<other>; rel="type"')
    fetcher._fetch.mockResolvedValue(new Response('', {
      headers: { 'content-type': 'text/turtle' }
    }))
    const logic = createLogic(fetcher)
    const subscription = await logic.subscribeToUpdates(topic, {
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

  it('parses Link parameters containing commas and semicolons', async () => {
    const fetcher = createFetcher(
      '<https://pod.example/stream>; rel="alternate http://www.w3.org/ns/solid/terms#updatesViaStreamingHttp2023"; title="Updates, notifications; v2", ' +
      '<https://pod.example/description>; rel="http://www.w3.org/ns/solid/terms#storageDescription"'
    )
    fetcher._fetch.mockResolvedValue(new Response('', {
      headers: { 'content-type': 'text/turtle' }
    }))
    const logic = createLogic(fetcher)

    await expect(logic.discoverNotificationChannels(topic)).resolves.toContainEqual({
      type: 'StreamingHTTPChannel2023',
      url: 'https://pod.example/stream',
      source: 'resource-link'
    })
    expect(fetcher._fetch).toHaveBeenNthCalledWith(
      2,
      'https://pod.example/.well-known/solid',
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('falls back to well-known discovery when a description has no channels', async () => {
    const descriptionUrl = 'https://pod.example/description'
    const fetcher = createFetcher(
      `<${descriptionUrl}>; rel="http://www.w3.org/ns/solid/terms#storageDescription"`
    )
    fetcher._fetch
      .mockResolvedValueOnce(new Response('', {
        headers: { 'content-type': 'text/turtle' }
      }))
      .mockResolvedValueOnce(new Response(`
        @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
        <https://pod.example/.notifications/WebSocketChannel2023/>
          notify:channelType notify:WebSocketChannel2023 .
      `, {
        headers: { 'content-type': 'text/turtle' }
      }))
    const logic = createLogic(fetcher)

    await expect(logic.discoverNotificationChannels(topic)).resolves.toContainEqual({
      type: 'WebSocketChannel2023',
      url: 'https://pod.example/.notifications/WebSocketChannel2023/',
      source: 'description'
    })
    expect(fetcher._fetch).toHaveBeenNthCalledWith(
      2,
      'https://pod.example/.well-known/solid',
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('falls back to a suffix pod well-known URL after the origin URL', async () => {
    const suffixTopic = 'http://localhost:3100/dimitri/notes/index.ttl'
    const descriptionUrl = 'http://localhost:3100/dimitri/notes/index.ttl.meta'
    const fetcher = createFetcher(
      `<${descriptionUrl}>; rel="http://www.w3.org/ns/solid/terms#storageDescription"`
    )
    fetcher._fetch
      .mockResolvedValueOnce(new Response('', {
        headers: { 'content-type': 'text/turtle' }
      }))
      .mockResolvedValueOnce(new Response('', { status: 501 }))
      .mockResolvedValueOnce(new Response(`
        @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
        <http://localhost:3100/.notifications/WebSocketChannel2023/>
          notify:channelType notify:WebSocketChannel2023 .
      `, {
        headers: { 'content-type': 'text/turtle' }
      }))
    const logic = createLogic(fetcher)

    await expect(logic.discoverNotificationChannels(suffixTopic)).resolves.toContainEqual({
      type: 'WebSocketChannel2023',
      url: 'http://localhost:3100/.notifications/WebSocketChannel2023/',
      source: 'description'
    })
    expect(fetcher._fetch).toHaveBeenNthCalledWith(
      3,
      'http://localhost:3100/dimitri/notes/.well-known/solid',
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('keeps direct channels when the storage description is unavailable', async () => {
    const descriptionUrl = 'https://pod.example/description'
    const fetcher = createFetcher(
      '<https://pod.example/stream>; rel="http://www.w3.org/ns/solid/terms#updatesViaStreamingHttp2023", ' +
      `<${descriptionUrl}>; rel="http://www.w3.org/ns/solid/terms#storageDescription"`
    )
    fetcher._fetch.mockRejectedValue(new Error('description unavailable'))
    const logic = createLogic(fetcher)

    await expect(logic.discoverNotificationChannels(topic)).resolves.toContainEqual({
      type: 'StreamingHTTPChannel2023',
      url: 'https://pod.example/stream',
      source: 'resource-link'
    })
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

  it('reports a modern WebSocket failure once before close-driven reconnect', async () => {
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
      fetcher._fetch
        .mockResolvedValueOnce(new Response(`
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

      sockets[0].onerror?.()
      sockets[0].onerror?.()
      sockets[0].onclose?.()

      expect(onError).toHaveBeenCalledOnce()
      expect(onStateChange).not.toHaveBeenCalledWith('error')
      expect(onStateChange).toHaveBeenCalledWith('disconnected')
      subscription?.close()
    } finally {
      globalThis.WebSocket = originalWebSocket
    }
  })

  it('renews an expired modern WebSocket subscription before reconnecting', async () => {
    vi.useFakeTimers()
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
      fetcher._fetch
        .mockResolvedValueOnce(new Response(`
          @prefix notify: <http://www.w3.org/ns/solid/notifications#> .
          <https://pod.example/.notifications/WebSocketChannel2023/>
            notify:channelType notify:WebSocketChannel2023 .
        `, { headers: { 'content-type': 'text/turtle' } }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          receiveFrom: 'wss://pod.example/expired',
          endAt: '2020-01-01T00:00:00Z'
        }), { headers: { 'content-type': 'application/ld+json' } }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          receiveFrom: 'wss://pod.example/renewed'
        }), { headers: { 'content-type': 'application/ld+json' } }))
      const logic = createLogic(fetcher)
      const subscription = await logic.subscribeToUpdates(topic, {
        onChange: vi.fn(),
        onError: vi.fn()
      })

      expect(sockets[0].url).toBe('wss://pod.example/expired')
      sockets[0].onclose?.()
      await vi.advanceTimersByTimeAsync(1000)

      expect(fetcher._fetch).toHaveBeenCalledTimes(3)
      expect(sockets[1].url).toBe('wss://pod.example/renewed')
      subscription?.close()
    } finally {
      globalThis.WebSocket = originalWebSocket
      vi.useRealTimers()
    }
  })

      it('renews an open channel before expiry and ignores replaced socket callbacks', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-13T00:00:00Z'))
        const sockets = mockWebSockets()
        try {
          const fetcher = createModernWebSocketFetcher({
            receiveFrom: 'wss://pod.example/original',
            endAt: new Date(Date.now() + 10000).toISOString()
          })
          fetcher._fetch.mockResolvedValueOnce(Response.json({
            receiveFrom: 'wss://pod.example/renewed',
            endAt: new Date(Date.now() + 100000).toISOString()
          }))
          const onChange = vi.fn()
          const onError = vi.fn()
          const onStateChange = vi.fn()
          const subscription = await createLogic(fetcher).subscribeToWebSocketUpdates(topic, {
            onChange, onError, onStateChange
          })
          sockets[0].onopen?.()

          await vi.advanceTimersByTimeAsync(8999)
          expect(fetcher._fetch).toHaveBeenCalledTimes(2)
          await vi.advanceTimersByTimeAsync(1)
          expect(fetcher._fetch).toHaveBeenCalledTimes(3)
          expect(sockets[0].close).toHaveBeenCalledOnce()
          expect(sockets[1].url).toBe('wss://pod.example/renewed')

          onStateChange.mockClear()
          sockets[0].onopen?.()
          sockets[0].onerror?.()
          sockets[0].onmessage?.({ data: 'late notification' })
          sockets[0].onclose?.()
          expect(onStateChange).not.toHaveBeenCalled()
          expect(onChange).not.toHaveBeenCalled()
          expect(onError).not.toHaveBeenCalled()
          sockets[1].onopen?.()
          expect(onStateChange).toHaveBeenCalledWith('connected')

          subscription?.close()
          await vi.advanceTimersByTimeAsync(200000)
          expect(fetcher._fetch).toHaveBeenCalledTimes(3)
          expect(sockets).toHaveLength(2)
        } finally {
          vi.unstubAllGlobals()
          vi.useRealTimers()
        }
      })

      it('retries failed proactive renewal before the old channel expires', async () => {
        vi.useFakeTimers()
        const random = vi.spyOn(Math, 'random').mockReturnValue(0)
        const sockets = mockWebSockets()
        try {
          const fetcher = createModernWebSocketFetcher({
            receiveFrom: 'wss://pod.example/original',
            endAt: new Date(Date.now() + 10000).toISOString()
          })
          fetcher._fetch
            .mockRejectedValueOnce(new Error('renewal failed'))
            .mockResolvedValueOnce(Response.json({ receiveFrom: 'wss://pod.example/renewed' }))
          const onError = vi.fn()
          const subscription = await createLogic(fetcher).subscribeToWebSocketUpdates(topic, {
            onChange: vi.fn(), onError
          })
          sockets[0].onopen?.()

          await vi.advanceTimersByTimeAsync(9000)
          expect(onError).toHaveBeenCalledWith(new Error('renewal failed'))
          await vi.advanceTimersByTimeAsync(499)
          expect(fetcher._fetch).toHaveBeenCalledTimes(3)
          await vi.advanceTimersByTimeAsync(1)
          expect(fetcher._fetch).toHaveBeenCalledTimes(4)
          expect(sockets[1].url).toBe('wss://pod.example/renewed')
          subscription?.close()
        } finally {
          random.mockRestore()
          vi.unstubAllGlobals()
          vi.useRealTimers()
        }
      })

      it('shares in-flight renewal with reconnect and ignores its response after close', async () => {
        vi.useFakeTimers()
        const sockets = mockWebSockets()
        try {
          const fetcher = createModernWebSocketFetcher({
            receiveFrom: 'wss://pod.example/original',
            endAt: new Date(Date.now() + 10000).toISOString()
          })
          let resolveRenewal!: (response: Response) => void
          fetcher._fetch.mockReturnValueOnce(new Promise(resolve => {
            resolveRenewal = resolve
          }))
          const onError = vi.fn()
          const onStateChange = vi.fn()
          const subscription = await createLogic(fetcher).subscribeToWebSocketUpdates(topic, {
            onChange: vi.fn(), onError, onStateChange
          })
          sockets[0].onopen?.()
          await vi.advanceTimersByTimeAsync(9000)
          sockets[0].onclose?.()
          await vi.advanceTimersByTimeAsync(1000)
          expect(fetcher._fetch).toHaveBeenCalledTimes(3)

          subscription?.close()
          onStateChange.mockClear()
          resolveRenewal(Response.json({ receiveFrom: 'wss://pod.example/renewed' }))
          await vi.advanceTimersByTimeAsync(60000)
          expect(sockets).toHaveLength(1)
          expect(onStateChange).not.toHaveBeenCalled()
          expect(onError).not.toHaveBeenCalled()
          expect(vi.getTimerCount()).toBe(0)
        } finally {
          vi.unstubAllGlobals()
          vi.useRealTimers()
        }
      })

      it.each(['modern', 'Updates-Via'])('retries %s WebSocket constructor failures with backoff', async transport => {
        vi.useFakeTimers()
        const random = vi.spyOn(Math, 'random').mockReturnValue(0)
        const construct = vi.fn()
          .mockImplementationOnce(() => { throw new Error('construction failed') })
          .mockImplementationOnce(() => { throw new Error('construction failed again') })
        const sockets = mockWebSockets(construct)
        try {
          const fetcher = transport === 'modern'
            ? createModernWebSocketFetcher({ receiveFrom: 'wss://pod.example/socket' })
            : createFetcher(null)
          if (transport === 'Updates-Via') {
            fetcher.webOperation.mockResolvedValue(new Response(null, {
              headers: { 'updates-via': 'https://pod.example/socket' }
            }))
          }
          const onError = vi.fn()
          const subscription = await createLogic(fetcher).subscribeToUpdates(topic, {
            onChange: vi.fn(), onError
          })
          const delay = transport === 'modern' ? 500 : 750
          expect(onError).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(delay - 1)
          expect(construct).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(1)
          expect(construct).toHaveBeenCalledTimes(2)
          expect(onError).toHaveBeenCalledTimes(2)
          await vi.advanceTimersByTimeAsync(delay * 2)
          expect(sockets).toHaveLength(1)
          subscription?.close()
          await vi.advanceTimersByTimeAsync(60000)
          expect(construct).toHaveBeenCalledTimes(3)
        } finally {
          random.mockRestore()
          vi.unstubAllGlobals()
          vi.useRealTimers()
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

  it('reports an Updates-Via WebSocket failure once before close-driven reconnect', async () => {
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

      sockets[0].onerror?.()
      sockets[0].onerror?.()
      sockets[0].onclose?.()

      expect(onError).toHaveBeenCalledOnce()
      expect(onStateChange).not.toHaveBeenCalledWith('error')
      expect(onStateChange).toHaveBeenCalledWith('disconnected')
      subscription?.close()
    } finally {
      globalThis.WebSocket = originalWebSocket
    }
  })

  it('backs off repeated Updates-Via disconnects and stops after close', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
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
      const retryDelays = [750, 1500, 3000, 6000, 12000, 15000]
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
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it('rejects direct Streaming HTTP use until message framing is supported', async () => {
    const fetcher = createFetcher(`</stream>; rel="${relation}"`)
    await expect(createLogic(fetcher).subscribeToStreamingUpdates(topic, {
      onChange: vi.fn(), onError: vi.fn()
    })).rejects.toThrow('Streaming HTTP notifications are disabled')
    expect(fetcher.webOperation).not.toHaveBeenCalled()
    expect(fetcher._fetch).not.toHaveBeenCalled()
  })

  it('does not open unverified streaming channels through automatic fallback', async () => {
    const fetcher = createFetcher(`</stream>; rel="${relation}"`)
    const onError = vi.fn()
    await expect(createLogic(fetcher).subscribeToUpdates(topic, {
      onChange: vi.fn(), onError
    })).resolves.toBeNull()
    expect(fetcher.webOperation).toHaveBeenCalledOnce()
    expect(fetcher._fetch).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('propagates discovery errors', async () => {
    const fetcher = createFetcher(null)
    fetcher.webOperation.mockRejectedValue(new Error('HEAD failed'))
    const logic = createLogic(fetcher)

    await expect(logic.subscribeToWebSocketUpdates(topic, {
      onChange: vi.fn(),
      onError: vi.fn()
    })).rejects.toThrow('HEAD failed')
  })
})
