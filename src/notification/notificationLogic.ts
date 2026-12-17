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
const NOTIFICATION_RECEIVE_FROM = `${NOTIFICATION_NAMESPACE}receiveFrom`
const WELL_KNOWN_SOLID = '/.well-known/solid'
const MAX_RETRY_DELAY = 30000

function retryDelayWithJitter(delay: number): number {
  return Math.floor(delay * (0.5 + Math.random() * 0.5))
}

export type NotificationState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error'

export type NotificationSubscription = {
  close: () => void
}

export type NotificationHandlers = {
  /** Called for each notification; transport errors are recoverable while reconnecting when possible. */
  onChange: (notification?: unknown) => void
  /** Called for recoverable transport errors and terminal setup/discovery failures. */
  onError: (error: Error) => void
  onStateChange?: (state: NotificationState) => void
}

export type NotificationChannel = {
  type: string
  url: string
  receiveFrom?: string
  topic?: string
  source: 'resource-link' | 'header' | 'description'
}

function normalizeNotificationError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

type Link = {
  relations: string[]
  url: string
}

type WebSocketSubscriptionResponse = {
  receiveFrom?: unknown
  endAt?: unknown
}

function splitHeaderValue(value: string, delimiter: string): string[] {
  const parts: string[] = []
  let start = 0
  let quoted = false
  let angleBrackets = false
  let escaped = false

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (escaped) {
      escaped = false
    } else if (quoted && character === '\\') {
      escaped = true
    } else if (character === '"') {
      quoted = !quoted
    } else if (!quoted && character === '<') {
      angleBrackets = true
    } else if (!quoted && character === '>') {
      angleBrackets = false
    } else if (!quoted && !angleBrackets && character === delimiter) {
      parts.push(value.slice(start, index))
      start = index + 1
    }
  }
  parts.push(value.slice(start))
  return parts
}

function findLinks(linkHeader: string | null, topic: string): Link[] {
  if (!linkHeader) return []

  const result: Link[] = []
  for (const link of splitHeaderValue(linkHeader, ',')) {
    const start = link.indexOf('<')
    const end = start >= 0 ? link.indexOf('>', start + 1) : -1
    if (start >= 0 && end > start) {
      let relation = ''
      for (const parameter of splitHeaderValue(link.slice(end + 1), ';')) {
        const equals = parameter.indexOf('=')
        const name = (equals >= 0 ? parameter.slice(0, equals) : parameter).trim()
        if (name.toLowerCase() === 'rel' && equals >= 0) {
          const value = parameter.slice(equals + 1).trim()
          relation = value.startsWith('"') && value.endsWith('"')
            ? value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
            : value
        }
      }
      result.push({
        relations: relation.split(/\s+/).filter(Boolean),
        url: new URL(link.slice(start + 1, end), topic).toString()
      })
    }
  }
  return result
}

function findLink(linkHeader: string | null, topic: string, relation: string): string | null {
  return findLinks(linkHeader, topic)
    .find(link => link.relations.some(candidate =>
      relation.includes(':')
        ? candidate === relation
        : candidate.toLowerCase() === relation.toLowerCase()
    ))
    ?.url || null
}

function subscriptionExpiry(endAt: unknown): number | undefined {
  if (typeof endAt !== 'string') return undefined
  const timestamp = Date.parse(endAt)
  return Number.isNaN(timestamp) ? undefined : timestamp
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
  const receiveFromPredicate = sym(NOTIFICATION_RECEIVE_FROM)
  const topicPredicate = sym(`${NOTIFICATION_NAMESPACE}topic`)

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
    const receiveFrom = description.any(sym(url), receiveFromPredicate, undefined, null)?.value
    const topic = description.any(sym(url), topicPredicate, undefined, null)?.value
    channels.push({
      type: channelTypeName(type),
      url,
      ...(receiveFrom ? { receiveFrom } : {}),
      ...(topic ? { topic } : {}),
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

function hasNotificationMetadata (response: Response, topic: string): boolean {
  const linkHeader = response.headers.get('link')
  return Boolean(
    response.headers.get(UPDATES_VIA_HEADER) ||
    findLink(linkHeader, topic, STREAMING_HTTP_RELATION) ||
    findLink(linkHeader, topic, STORAGE_DESCRIPTION_RELATION) ||
    findLink(linkHeader, topic, DESCRIBED_BY_RELATION)
  )
}

async function fetchTopicMetadata (
  fetcher: Pick<Fetcher, 'webOperation'>,
  topic: string
): Promise<Response> {
  let headFailure: unknown
  try {
    const headResponse = await fetcher.webOperation('HEAD', topic)
    if (headResponse.ok && hasNotificationMetadata(headResponse, topic)) return headResponse
    headFailure = new Error(
      `Notification metadata HEAD request failed: ${headResponse.status} ${headResponse.statusText || ''}`.trim()
    )
  } catch (error) {
    headFailure = error
  }

  try {
    const getResponse = await fetcher.webOperation('GET', topic)
    if (getResponse.ok) return getResponse
    throw new Error(
      `Notification metadata GET request failed: ${getResponse.status} ${getResponse.statusText || ''}`.trim()
    )
  } catch (error) {
    if (headFailure instanceof Error) {
      throw new Error(
        `Unable to discover notification metadata: HEAD failed (${headFailure.message}); GET failed (${error instanceof Error ? error.message : String(error)})`
      )
    }
    throw error
  }
}

function wellKnownUrls(topic: string, descriptionUrl?: string): string[] {
  const topicUrl = new URL(topic)
  const urls = [new URL(WELL_KNOWN_SOLID, topicUrl.origin).toString()]
  if (!descriptionUrl) return urls

  const description = new URL(descriptionUrl)
  let directory = description.pathname.endsWith('/')
    ? description.pathname
    : description.pathname.slice(0, description.pathname.lastIndexOf('/') + 1)
  while (directory !== '/') {
    if (!directory.endsWith('/.well-known/')) {
      urls.push(new URL(`${directory}.well-known/solid`, description.origin).toString())
    }
    const withoutTrailingSlash = directory.slice(0, -1)
    const parentSlash = withoutTrailingSlash.lastIndexOf('/')
    directory = parentSlash >= 0 ? withoutTrailingSlash.slice(0, parentSlash + 1) : '/'
  }
  return [...new Set(urls)]
}

async function discoverNotificationChannels(
  fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>,
  topic: string
): Promise<NotificationChannel[]> {
  const metadata = await fetchTopicMetadata(fetcher, topic)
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

  const descriptionUrl: string | undefined =
    findLink(linkHeader, topic, STORAGE_DESCRIPTION_RELATION) ||
    findLink(linkHeader, topic, DESCRIBED_BY_RELATION) ||
    undefined

  let tryWellKnown = !descriptionUrl && channels.length === 0
  let descriptionFailure: unknown
  if (descriptionUrl) {
    try {
      const descriptionChannels = await fetchDescriptionChannels(fetcher, descriptionUrl)
      channels.push(...descriptionChannels)
      tryWellKnown = descriptionChannels.length === 0
    } catch (error) {
      descriptionFailure = error
      tryWellKnown = true
    }
  }

  if (tryWellKnown) {
    let lastError: unknown
    for (const wellKnownUrl of wellKnownUrls(topic, descriptionUrl)) {
      try {
        channels.push(...await fetchDescriptionChannels(fetcher, wellKnownUrl))
        if (channels.length > 0) break
      } catch (error) {
        lastError = error
      }
    }
    if (channels.length === 0 && lastError) {
      if (descriptionFailure) {
        const descriptionMessage = descriptionFailure instanceof Error
          ? descriptionFailure.message
          : String(descriptionFailure)
        const wellKnownMessage = lastError instanceof Error
          ? lastError.message
          : String(lastError)
        throw new Error(
          `Unable to discover notification channels: description failed (${descriptionMessage}); well-known discovery failed (${wellKnownMessage})`
        )
      }
      throw lastError
    }
  }

  const seen = new Set<string>()
  return channels.filter(channel => {
    const key = JSON.stringify([channel.type, channel.url])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

async function subscribeToWebSocketUpdates(
  fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>,
  topic: string,
  channels: NotificationChannel[],
  handlers: NotificationHandlers
): Promise<NotificationSubscription | null> {
  const channel = channels.find(candidate =>
    candidate.type === 'WebSocketChannel2023' &&
    candidate.receiveFrom &&
    candidate.topic === topic
  ) || channels.find(candidate =>
    candidate.type === 'WebSocketChannel2023' && !candidate.receiveFrom
  ) || channels.find(candidate => candidate.type === 'WebSocketChannel2023')
  if (!channel || typeof WebSocket === 'undefined') return null

  const requestSubscription = async (): Promise<WebSocketSubscriptionResponse & { receiveFrom: string }> => {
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

    const subscription = await response.json() as WebSocketSubscriptionResponse
    if (typeof subscription.receiveFrom !== 'string' || !subscription.receiveFrom) {
      throw new Error('WebSocket notification subscription did not return receiveFrom')
    }
    const receiveFrom = subscription.receiveFrom
    return { ...subscription, receiveFrom }
  }

  const reusableChannel = channel.receiveFrom !== undefined && channel.topic === topic
  const subscription = reusableChannel
    ? undefined
    : await requestSubscription()
  let receiveFrom = reusableChannel ? channel.receiveFrom : subscription?.receiveFrom
  if (!receiveFrom) {
    throw new Error('WebSocket notification channel did not provide receiveFrom')
  }
  let expiresAt = subscriptionExpiry(subscription?.endAt)

  let closed = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let renewalTimer: ReturnType<typeof setTimeout> | undefined
  let renewAt = renewalTime(expiresAt)
  let renewalRequired = false
  let renewing = false
  let retryDelay = 1000
  let hasConnected = false
  let socket: WebSocket | undefined

  const reportError = (error: unknown, updateState = true) => {
    if (closed) return
    const normalized = normalizeNotificationError(error)
    if (updateState) handlers.onStateChange?.('error')
    handlers.onError(normalized)
  }

  const scheduleReconnect = () => {
    if (closed || retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      reconnect()
    }, retryDelayWithJitter(retryDelay))
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY)
  }

  function renewalTime(expiry: number | undefined): number | undefined {
    if (expiry === undefined) return undefined
    return expiry - Math.min(30000, Math.max(0, expiry - Date.now()) * 0.1)
  }

  const scheduleRenewal = () => {
    if (closed || renewAt === undefined) return
    if (renewalTimer !== undefined) clearTimeout(renewalTimer)
    renewalTimer = setTimeout(() => {
      renewalTimer = undefined
      if (closed) return
      if (renewAt !== undefined && Date.now() < renewAt) {
        scheduleRenewal()
      } else {
        renewalRequired = true
        void reconnect()
      }
    }, Math.min(2147483647, Math.max(0, renewAt - Date.now())))
  }

  const reconnect = async () => {
    if (closed || renewing) return
    if (!reusableChannel && (renewalRequired || (expiresAt !== undefined && expiresAt <= Date.now()))) {
      renewing = true
      renewalRequired = true
      if (renewalTimer !== undefined) clearTimeout(renewalTimer)
      renewalTimer = undefined
      try {
        const renewedSubscription = await requestSubscription()
        if (closed) return
        const renewedExpiry = subscriptionExpiry(renewedSubscription.endAt)
        if (renewedExpiry !== undefined && renewedExpiry <= Date.now()) {
          throw new Error('WebSocket notification renewal returned an expired channel')
        }
        receiveFrom = renewedSubscription.receiveFrom
        expiresAt = renewedExpiry
        renewAt = renewalTime(expiresAt)
        renewalRequired = false
        if (retryTimer !== undefined) clearTimeout(retryTimer)
        retryTimer = undefined
        const previousSocket = socket
        socket = undefined
        previousSocket?.close()
        scheduleRenewal()
      } catch (error) {
        if (!closed) {
          reportError(error)
          scheduleReconnect()
        }
        return
      } finally {
        renewing = false
      }
    }
    if (!closed) connect()
  }

  const connect = () => {
    if (closed) return
    handlers.onStateChange?.(hasConnected ? 'reconnecting' : 'connecting')
    if (closed) return
    let socketErrorReported = false
    try {
      const currentReceiveFrom = receiveFrom
      if (!currentReceiveFrom) {
        throw new Error('WebSocket notification channel did not provide receiveFrom')
      }
      const currentSocket = new WebSocket(currentReceiveFrom)
      socket = currentSocket
      currentSocket.onopen = () => {
        if (closed || socket !== currentSocket) return
        const wasConnected = hasConnected
        handlers.onStateChange?.('connected')
        hasConnected = true
        retryDelay = 1000
        if (wasConnected) handlers.onChange()
      }
      currentSocket.onmessage = event => {
        if (!closed && socket === currentSocket && typeof event.data === 'string') {
          handlers.onChange(event.data)
        }
      }
      currentSocket.onerror = () => {
        if (closed || socket !== currentSocket || socketErrorReported) return
        socketErrorReported = true
        reportError(new Error('WebSocket notification channel failed'), false)
      }
      currentSocket.onclose = () => {
        if (closed || socket !== currentSocket) return
        socket = undefined
        handlers.onStateChange?.('disconnected')
        scheduleReconnect()
      }
    } catch (error) {
      if (!closed) {
        reportError(error)
        scheduleReconnect()
      }
    }
  }

  scheduleRenewal()
  connect()
  return {
    close: () => {
      closed = true
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      if (renewalTimer !== undefined) {
        clearTimeout(renewalTimer)
        renewalTimer = undefined
      }
      const currentSocket = socket
      socket = undefined
      currentSocket?.close()
    }
  }
}

function webSocketUrl(channelUrl: string): string {
  return channelUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')
}

async function subscribeToUpdatesVia(
  fetcher: Pick<Fetcher, 'webOperation' | '_fetch'>,
  topic: string,
  channels: NotificationChannel[],
  handlers: NotificationHandlers
): Promise<NotificationSubscription | null> {
  const channel = channels.find(candidate => candidate.type === 'UpdatesViaWebSocket')
  if (!channel || typeof WebSocket === 'undefined') return null

  let closed = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = 1500
  let hasConnected = false
  let socket: WebSocket | undefined

  const reportError = (error: unknown, updateState = true) => {
    if (closed) return
    const normalized = normalizeNotificationError(error)
    if (updateState) handlers.onStateChange?.('error')
    handlers.onError(normalized)
  }

  const scheduleReconnect = () => {
    if (closed || retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      connect()
    }, retryDelayWithJitter(retryDelay))
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY)
  }

  const connect = () => {
    if (closed) return
    handlers.onStateChange?.(hasConnected ? 'reconnecting' : 'connecting')
    let socketErrorReported = false
    try {
      const currentSocket = new WebSocket(webSocketUrl(channel.url))
      socket = currentSocket

      currentSocket.onopen = () => {
        if (closed || socket !== currentSocket) return
        const wasConnected = hasConnected
        currentSocket.send(`sub ${topic}`)
        handlers.onStateChange?.('connected')
        hasConnected = true
        retryDelay = 1500
        if (wasConnected) handlers.onChange()
      }

      currentSocket.onmessage = event => {
        if (closed || socket !== currentSocket || typeof event.data !== 'string') return
        if (event.data === 'ping' || event.data.startsWith('ping ')) {
          currentSocket.send(`pong ${event.data.slice(5)}`)
        } else if (event.data.startsWith('pub ')) {
          handlers.onChange(event.data)
        }
      }

      currentSocket.onerror = () => {
        if (closed || socket !== currentSocket || socketErrorReported) return
        socketErrorReported = true
        reportError(new Error('Updates-Via WebSocket failed'), false)
      }

      currentSocket.onclose = () => {
        if (closed || socket !== currentSocket) return
        socket = undefined
        handlers.onStateChange?.('disconnected')
        scheduleReconnect()
      }
    } catch (error) {
      if (!closed) {
        reportError(error)
        scheduleReconnect()
      }
    }
  }

  connect()
  return {
    close: () => {
      closed = true
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      const currentSocket = socket
      socket = undefined
      currentSocket?.close()
    }
  }
}

export interface NotificationLogic {
  discoverNotificationChannels: (topic: string) => Promise<NotificationChannel[]>
  subscribeToUpdates: (
    topic: string,
    handlers: NotificationHandlers
  ) => Promise<NotificationSubscription | null>
  /** Disabled until Streaming HTTP message framing is supported. */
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
      let channels: NotificationChannel[]
      try {
        channels = await discoverNotificationChannels(store.fetcher, topic)
      } catch (error) {
        handlers.onStateChange?.('error')
        handlers.onError(normalizeNotificationError(error))
        return null
      }
      const errors: Error[] = []
      const attempt = async (
        subscribe: () => Promise<NotificationSubscription | null>
      ): Promise<NotificationSubscription | null> => {
        try {
          return await subscribe()
        } catch (error) {
          errors.push(normalizeNotificationError(error))
          return null
        }
      }

      const websocket = await attempt(() =>
        subscribeToWebSocketUpdates(store.fetcher, topic, channels, handlers)
      )
      if (websocket) return websocket
      const updatesVia = await attempt(() => subscribeToUpdatesVia(store.fetcher, topic, channels, handlers))
      if (updatesVia) return updatesVia
      if (errors.length > 0) {
        handlers.onStateChange?.('error')
        handlers.onError(errors.length === 1
          ? errors[0]
          : new Error(`Could not establish resource notifications: ${errors.map(error => error.message).join('; ')}`))
      }
      return null
    },
    subscribeToStreamingUpdates: async () => {
      throw new Error('Streaming HTTP notifications are disabled until message framing is supported')
    },
    subscribeToWebSocketUpdates: async (topic, handlers) =>
      subscribeToWebSocketUpdates(
        store.fetcher, topic, await discoverNotificationChannels(store.fetcher, topic), handlers
      )
  }
}
