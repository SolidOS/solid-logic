import { graph, parse, sym, type Fetcher, type LiveStore } from 'rdflib'

const STREAMING_HTTP_RELATION =
  'http://www.w3.org/ns/solid/terms#updatesViaStreamingHttp2023'
const UPDATES_VIA_HEADER = 'updates-via'
const STORAGE_DESCRIPTION_RELATION =
  'http://www.w3.org/ns/solid/terms#storageDescription'
const DESCRIBED_BY_RELATION = 'describedby'
const NOTIFICATION_NAMESPACE = 'http://www.w3.org/ns/solid/notifications#'
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const NOTIFICATION_SUBSCRIPTION = `${NOTIFICATION_NAMESPACE}subscription`
const NOTIFICATION_CHANNEL_TYPE = `${NOTIFICATION_NAMESPACE}channelType`
const WELL_KNOWN_SOLID = '/.well-known/solid'

export type NotificationState =
  | 'connecting'
  | 'connected'
  | 'reconnected'
  | 'changed'
  | 'disconnected'
  | 'error'

export type NotificationSubscription = {
  close: () => void
}

export type NotificationHandlers = {
  onChange: () => void
  onError: (error: Error) => void
  onStateChange?: (state: NotificationState) => void
}

export type NotificationChannel = {
  type: string
  url: string
  source: 'resource-link' | 'header' | 'description'
}

function normalizeNotificationError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

type Link = {
  relations: string[]
  url: string
}

function findLinks(linkHeader: string | null, topic: string): Link[] {
  if (!linkHeader) return []

  const links = linkHeader.match(/<[^>]+>\s*;\s*(?:[^",]|"(?:\\.|[^"\\])*")+/g) || []
  const result: Link[] = []
  for (const link of links) {
    const match = link.match(/<([^>]+)>\s*;\s*((?:[^",]|"(?:\\.|[^"\\])*")+)/)
    if (!match) continue

    const relations = match[2].match(/(?:^|;)\s*rel\s*=\s*(?:"([^"]+)"|([^;,\s]+))/i)
    const relation = relations?.[1] || relations?.[2] || ''
    result.push({
      relations: relation.split(/\s+/),
      url: new URL(match[1], topic).toString()
    })
  }
  return result
}

function findLink(linkHeader: string | null, topic: string, relation: string): string | null {
  return findLinks(linkHeader, topic)
    .find(link => link.relations.includes(relation))
    ?.url || null
}

function channelTypeName(type: string): string {
  return type.startsWith(NOTIFICATION_NAMESPACE)
    ? type.slice(NOTIFICATION_NAMESPACE.length)
    : type
}

async function readDescriptionChannels(
  content: string,
  descriptionUrl: string,
  contentType = 'text/turtle'
): Promise<NotificationChannel[]> {
  const description = graph()
  await new Promise<void>((resolve, reject) => {
    parse(content, description, descriptionUrl, contentType, error => {
      if (error) reject(error)
      else resolve()
    })
  })

  const channels: NotificationChannel[] = []
  const channelTypes = new Map<string, string>()
  const subscriptionPredicate = sym(NOTIFICATION_SUBSCRIPTION)
  const channelTypePredicate = sym(NOTIFICATION_CHANNEL_TYPE)

  description.each(null, subscriptionPredicate, undefined, null).forEach(subscription => {
    const channelType = description.any(sym(subscription.value), channelTypePredicate, undefined, null)
    if (channelType?.value) {
      channelTypes.set(subscription.value, channelType.value)
    }
  })

  for (const type of ['WebSocketChannel2023', 'StreamingHTTPChannel2023']) {
    const typeNode = sym(`${NOTIFICATION_NAMESPACE}${type}`)
    description.each(null, sym(RDF_TYPE), typeNode, null)
      .forEach(channel => channelTypes.set(channel.value, typeNode.value))
    description.each(null, channelTypePredicate, typeNode, null)
      .forEach(channel => channelTypes.set(channel.value, typeNode.value))
  }

  channelTypes.forEach((type, url) => {
    channels.push({
      type: channelTypeName(type),
      url,
      source: 'description'
    })
  })
  return channels
}

async function fetchDescriptionChannels(
  fetcher: Pick<Fetcher, '_fetch'>,
  descriptionUrl: string
): Promise<NotificationChannel[]> {
  const response = await fetcher._fetch(descriptionUrl, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'text/turtle, application/ld+json' }
  })
  if (!response.ok) {
    throw new Error(
      `Notification description request failed: ${response.status} ${response.statusText || ''}`.trim()
    )
  }
  const contentType = response.headers.get('content-type')?.split(';')[0] || 'text/turtle'
  return readDescriptionChannels(await response.text(), descriptionUrl, contentType)
}

async function discoverNotificationChannels(
  fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>,
  topic: string
): Promise<NotificationChannel[]> {
  const metadata = await fetcher.webOperation('HEAD', topic)
  const linkHeader = metadata.headers.get('link')
  const channels: NotificationChannel[] = []
  const updatesVia = metadata.headers.get(UPDATES_VIA_HEADER)
  if (updatesVia) {
    channels.push({
      type: 'UpdatesViaWebSocket',
      url: new URL(updatesVia.trim(), topic).toString(),
      source: 'header'
    })
  }
  const streamingChannel = findLink(linkHeader, topic, STREAMING_HTTP_RELATION)
  if (streamingChannel) {
    channels.push({
      type: 'StreamingHTTPChannel2023',
      url: streamingChannel,
      source: 'resource-link'
    })
  }

  const descriptionUrl =
    findLink(linkHeader, topic, STORAGE_DESCRIPTION_RELATION) ||
    findLink(linkHeader, topic, DESCRIBED_BY_RELATION)

  if (descriptionUrl) {
    try {
      channels.push(...await fetchDescriptionChannels(fetcher, descriptionUrl))
    } catch (error) {
      if (channels.length === 0) throw error
    }
  } else if (channels.length === 0) {
    const topicUrl = new URL(topic)
    channels.push(...await fetchDescriptionChannels(
      fetcher,
      new URL(WELL_KNOWN_SOLID, topicUrl.origin).toString()
    ))
  }

  return channels.filter((channel, index, all) =>
    all.findIndex(candidate => candidate.type === channel.type && candidate.url === channel.url) === index
  )
}

async function subscribeToWebSocketUpdates(
  fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>,
  topic: string,
  handlers: NotificationHandlers
): Promise<NotificationSubscription | null> {
  const channels = await discoverNotificationChannels(fetcher, topic)
  const channel = channels.find(candidate => candidate.type === 'WebSocketChannel2023')
  if (!channel || typeof WebSocket === 'undefined') return null

  const response = await fetcher._fetch(channel.url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/ld+json',
      'Content-Type': 'application/ld+json'
    },
    body: JSON.stringify({
      '@context': {
        notify: NOTIFICATION_NAMESPACE,
        topic: 'notify:topic'
      },
      '@type': `${NOTIFICATION_NAMESPACE}WebSocketChannel2023`,
      topic: { '@id': topic }
    })
  })
  if (!response.ok) {
    throw new Error(
      `WebSocket notification subscription failed: ${response.status} ${response.statusText || ''}`.trim()
    )
  }

  const subscription = await response.json() as { receiveFrom?: unknown }
  const receiveFrom = subscription.receiveFrom
  if (typeof receiveFrom !== 'string' || !receiveFrom) {
    throw new Error('WebSocket notification subscription did not return receiveFrom')
  }

  let closed = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = 1000
  let hasConnected = false
  let socket: WebSocket | undefined

  const reportError = (error: unknown) => {
    if (closed) return
    const normalized = normalizeNotificationError(error)
    handlers.onStateChange?.('error')
    handlers.onError(normalized)
  }

  const connect = () => {
    if (closed) return
    handlers.onStateChange?.('connecting')
    try {
      socket = new WebSocket(receiveFrom)
      socket.onopen = () => {
        if (closed) return
        handlers.onStateChange?.(hasConnected ? 'reconnected' : 'connected')
        hasConnected = true
        retryDelay = 1000
      }
      socket.onmessage = event => {
        if (!closed && typeof event.data === 'string') {
          handlers.onStateChange?.('changed')
          handlers.onChange()
        }
      }
      socket.onerror = () => {
        if (closed) return
        reportError(new Error('WebSocket notification channel failed'))
      }
      socket.onclose = () => {
        if (closed) return
        handlers.onStateChange?.('disconnected')
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          connect()
        }, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 30000)
      }
    } catch (error) {
      if (!closed) reportError(error)
    }
  }

  connect()
  return {
    close: () => {
      closed = true
      if (retryTimer) clearTimeout(retryTimer)
      socket?.close()
    }
  }
}

async function subscribeToStreamingUpdates(
  fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>,
  topic: string,
  handlers: NotificationHandlers
): Promise<NotificationSubscription | null> {
  const channels = await discoverNotificationChannels(fetcher, topic)
  const channel = channels.find(candidate => candidate.type === 'StreamingHTTPChannel2023')
  if (!channel) return null

  if (channel.source === 'description') {
    const response = await fetcher._fetch(channel.url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: 'application/ld+json',
        'Content-Type': 'application/ld+json'
      },
      body: JSON.stringify({
        '@context': {
          notify: NOTIFICATION_NAMESPACE,
          topic: 'notify:topic'
        },
        '@type': `${NOTIFICATION_NAMESPACE}StreamingHTTPChannel2023`,
        topic: { '@id': topic }
      })
    })
    if (!response.ok) {
      throw new Error(
        `Streaming notification subscription failed: ${response.status} ${response.statusText || ''}`.trim()
      )
    }
    const subscription = await response.json() as { receiveFrom?: unknown }
    const receiveFrom = subscription.receiveFrom
    if (typeof receiveFrom !== 'string' || !receiveFrom) {
      throw new Error('Streaming notification subscription did not return receiveFrom')
    }
    channel.url = receiveFrom
  }

  let closed = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = 1000
  let hasConnected = false
  let controller: AbortController | undefined

  const reportError = (error: unknown) => {
    if (closed) return
    const normalized = normalizeNotificationError(error)
    handlers.onStateChange?.('error')
    handlers.onError(normalized)
  }

  const connect = async () => {
    if (closed) return
    handlers.onStateChange?.('connecting')
    controller = new AbortController()

    try {
      const response = await fetcher._fetch(channel.url, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'text/turtle' },
        signal: controller.signal
      })
      if (!response.ok) {
        throw new Error(
          `Streaming notification request failed: ${response.status} ${response.statusText || ''}`.trim()
        )
      }
      if (!response.body) {
        throw new Error('Streaming notification response has no body')
      }

      handlers.onStateChange?.(hasConnected ? 'reconnected' : 'connected')
      hasConnected = true
      retryDelay = 1000
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done || closed) break
        if (value && decoder.decode(value, { stream: true }).trim()) {
          handlers.onStateChange?.('changed')
          handlers.onChange()
        }
      }
    } catch (error) {
      if (!closed && (!(error instanceof Error) || error.name !== 'AbortError')) {
        reportError(error)
      }
    } finally {
      if (!closed) {
        handlers.onStateChange?.('disconnected')
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          connect().catch(reportError)
        }, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 30000)
      }
    }
  }

  connect().catch(reportError)

  return {
    close: () => {
      closed = true
      if (retryTimer) clearTimeout(retryTimer)
      controller?.abort()
    }
  }
}

function webSocketUrl(channelUrl: string): string {
  return channelUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')
}

async function subscribeToUpdatesVia(
  fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>,
  topic: string,
  handlers: NotificationHandlers
): Promise<NotificationSubscription | null> {
  const channels = await discoverNotificationChannels(fetcher, topic)
  const channel = channels.find(candidate => candidate.type === 'UpdatesViaWebSocket')
  if (!channel || typeof WebSocket === 'undefined') return null

  let closed = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = 1500
  let hasConnected = false
  let socket: WebSocket | undefined

  const reportError = (error: unknown) => {
    const normalized = normalizeNotificationError(error)
    handlers.onStateChange?.('error')
    handlers.onError(normalized)
  }

  const connect = () => {
    if (closed) return
    handlers.onStateChange?.('connecting')
    try {
      socket = new WebSocket(webSocketUrl(channel.url))
      socket.onopen = () => {
        if (closed) return
        socket?.send(`sub ${topic}`)
        handlers.onStateChange?.(hasConnected ? 'reconnected' : 'connected')
        hasConnected = true
        retryDelay = 1500
      }
      socket.onmessage = event => {
        if (closed || typeof event.data !== 'string') return
        if (event.data === 'ping' || event.data.startsWith('ping ')) {
          socket?.send(`pong ${event.data.slice(5)}`)
        } else if (event.data.startsWith('pub ')) {
          handlers.onStateChange?.('changed')
          handlers.onChange()
        }
      }
      socket.onerror = () => {
        if (closed) return
        reportError(new Error('Updates-Via WebSocket failed'))
      }
      socket.onclose = () => {
        if (closed) return
        handlers.onStateChange?.('disconnected')
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          connect()
        }, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 30000)
      }
    } catch (error) {
      if (!closed) reportError(error)
    }
  }

  connect()
  return {
    close: () => {
      closed = true
      if (retryTimer) clearTimeout(retryTimer)
      socket?.close()
    }
  }
}

export interface NotificationLogic {
  discoverNotificationChannels: (topic: string) => Promise<NotificationChannel[]>
  subscribeToUpdates: (
    topic: string,
    handlers: NotificationHandlers
  ) => Promise<NotificationSubscription | null>
  subscribeToStreamingUpdates: (
    topic: string,
    handlers: NotificationHandlers
  ) => Promise<NotificationSubscription | null>
  subscribeToWebSocketUpdates: (
    topic: string,
    handlers: NotificationHandlers
  ) => Promise<NotificationSubscription | null>
}

export function createNotificationLogic(store: LiveStore): NotificationLogic {
  return {
    discoverNotificationChannels: topic =>
      discoverNotificationChannels(store.fetcher, topic),
    subscribeToUpdates: async (topic, handlers) => {
      const attempt = async (
        subscribe: () => Promise<NotificationSubscription | null>
      ): Promise<NotificationSubscription | null> => {
        try {
          return await subscribe()
        } catch (error) {
          handlers.onStateChange?.('error')
          handlers.onError(normalizeNotificationError(error))
          return null
        }
      }

      const websocket = await attempt(() =>
        subscribeToWebSocketUpdates(store.fetcher, topic, handlers)
      )
      if (websocket) return websocket
      const streaming = await attempt(() =>
        subscribeToStreamingUpdates(store.fetcher, topic, handlers)
      )
      if (streaming) return streaming
      return attempt(() => subscribeToUpdatesVia(store.fetcher, topic, handlers))
    },
    subscribeToStreamingUpdates: (topic, handlers) =>
      subscribeToStreamingUpdates(store.fetcher, topic, handlers),
    subscribeToWebSocketUpdates: (topic, handlers) =>
      subscribeToWebSocketUpdates(store.fetcher, topic, handlers)
  }
}
