import { graph, NamedNode, parse, sym, Util, type Statement } from 'rdflib'
import { ACL_LINK } from '../acl/aclLogic'
import { ns } from '../util/ns'
import { assertSuccessfulHttpResponse, isMissingError } from './resourceHttp'
import { readWacAccessInfo } from './resourceMetadata'
import { hasProtectedResourcePath, isProtectedResource as isProtectedResourcePolicy } from './protectedResource'
import { ResourceUploadError, type ResourceAccess, type ResourceAccessWithDelete, type ResourceContent, type ResourceDeleteOptions, type ResourceLogic, type ResourceMetadata, type ResourceMetadataWithDelete, type ResourceSubscriptionHandlers, type ResourceUploadResult, type TypeIndexLogic } from '../types'
import type { AclLogic } from '../types'
import * as mime from 'mime-types'
import { error as logError, log, warn } from '../util/debug'
import type { NotificationLogic } from '../notification/notificationLogic'

type RefreshWaiter = {
  resolve: () => void
  reject: (error: Error) => void
}

type PendingRefresh = {
  action: () => void
  dirty: boolean
  refreshing: boolean
  scheduled: boolean
  waiters: RefreshWaiter[]
}

export function createResourceLogic(
  store,
  aclLogic: AclLogic,
  containerLogic,
  typeIndexLogic: TypeIndexLogic,
  notification: NotificationLogic
): ResourceLogic {
  const pendingRefreshes = new Map<string, PendingRefresh>()

  function finishRefresh(uri: string, pending: PendingRefresh, error?: Error) {
    pendingRefreshes.delete(uri)
    pending.waiters.forEach(waiter => {
      if (error) waiter.reject(error)
      else waiter.resolve()
    })
  }

  function runRefresh(uri: string, pending: PendingRefresh) {
    pending.scheduled = false
    pending.refreshing = true
    const document = sym(uri).doc()
    Promise.resolve().then(async () => {
      pending.dirty = false
      const previousStatements: Statement[] = store.statementsMatching(
        undefined, undefined, undefined, document
      ).slice()
      const requestOptions = store.fetcher.initFetchOptions(document.uri, {
        force: true,
        noMeta: true,
        clearPreviousData: false
      })
      const response = await store.fetcher._fetch(
        requestOptions.actualProxyURI ?? document.uri,
        requestOptions
      )
      assertSuccessfulHttpResponse(response, 'GET')
      const responseText = await response.text()
      const refreshedGraph = graph()
      const contentType = response.headers.get('content-type')?.split(';')[0] || 'text/turtle'
      await new Promise<void>((resolve, reject) => {
        parse(responseText, refreshedGraph, document.uri, contentType, error => {
          if (error) reject(error)
          else resolve()
        })
      })

      const refreshedStatements = refreshedGraph.statementsMatching(
        undefined, undefined, undefined, document
      )
      const statementKey = (statement: Statement) => JSON.stringify(
        [statement.subject, statement.predicate, statement.object, statement.graph]
          .map(term => [term.termType, term.toCanonical()])
      )
      const currentStatements: Statement[] = store.statementsMatching(
        undefined, undefined, undefined, document
      ).slice()
      const previousKeys = new Set(previousStatements.map(statementKey))
      const currentKeys = new Set(currentStatements.map(statementKey))
      const mergedStatements = new Map<string, Statement>()
      refreshedStatements.forEach(refreshed => {
        const key = statementKey(refreshed)
        if (!previousKeys.has(key) || currentKeys.has(key)) {
          mergedStatements.set(key, refreshed)
        }
      })
      currentStatements.forEach(current => {
        const key = statementKey(current)
        if (!previousKeys.has(key) && !mergedStatements.has(key)) {
          mergedStatements.set(key, current)
        }
      })

      currentStatements.forEach(current => {
        if (!mergedStatements.has(statementKey(current))) {
          store.removeStatement(current)
        }
      })
      mergedStatements.forEach((statement, key) => {
        if (!currentKeys.has(key)) {
          store.add(statement.subject, statement.predicate, statement.object, statement.graph)
        }
      })
    }).then(() => {
      pending.refreshing = false
      if (pending.dirty) {
        scheduleRefresh(uri, pending)
      } else {
        finishRefresh(uri, pending)
      }
    }, (cause: unknown) => {
      const refreshError = cause instanceof Error ? cause : new Error(String(cause))
      finishRefresh(uri, pending, refreshError)
    })
  }

  function scheduleRefresh(uri: string, pending: PendingRefresh) {
    if (pending.scheduled || pending.refreshing) return
    pending.scheduled = true
    const document = sym(uri).doc()
    try {
      if (store.updater?.requestDownstreamAction) {
        store.updater.requestDownstreamAction(document, pending.action)
      } else {
        pending.action()
      }
    } catch (cause) {
      finishRefresh(
        uri,
        pending,
        cause instanceof Error ? cause : new Error(String(cause))
      )
    }
  }

  function refreshResource(uri: string): Promise<void> {
    const documentUri = sym(uri).doc().uri
    return new Promise<void>((resolve, reject) => {
      let pending = pendingRefreshes.get(documentUri)
      if (!pending) {
        const newPending: PendingRefresh = {
          action: () => runRefresh(documentUri, newPending),
          dirty: false,
          refreshing: false,
          scheduled: false,
          waiters: []
        }
        pending = newPending
        pendingRefreshes.set(documentUri, pending)
      }
      pending.waiters.push({ resolve, reject })
      pending.dirty = true
      scheduleRefresh(documentUri, pending)
    })
  }

  async function subscribeToResource(
    uri: string,
    handlers: ResourceSubscriptionHandlers = {}
  ) {
    const documentUri = sym(uri).doc().uri
    let closed = false
    let refreshing = false
    let refreshPending = false
    let refreshScheduled = false
    let notificationSubscription: Awaited<ReturnType<NotificationLogic['subscribeToUpdates']>> = null
    const close = () => {
      if (closed) return
      closed = true
      refreshPending = false
      handlers.signal?.removeEventListener('abort', close)
      notificationSubscription?.close()
    }

    if (handlers.signal?.aborted) return null
    handlers.signal?.addEventListener('abort', close, { once: true })

    const reportError = (cause: unknown) => {
      if (closed) return
      const refreshError = cause instanceof Error ? cause : new Error(String(cause))
      if (handlers.onError) {
        handlers.onError(refreshError)
      } else {
        logError(`Resource subscription failed for ${documentUri}`, refreshError)
      }
    }

    const processRefreshes = async () => {
      if (refreshing || closed) return
      refreshing = true
      try {
        while (refreshPending && !closed) {
          refreshPending = false
          try {
            await refreshResource(documentUri)
            if (!closed) handlers.onRefresh?.()
          } catch (cause) {
            reportError(cause)
          }
        }
      } finally {
        refreshing = false
        if (refreshPending && !closed) scheduleRefreshProcessing()
      }
    }

    const scheduleRefreshProcessing = () => {
      if (refreshing || refreshScheduled || closed) return
      refreshScheduled = true
      queueMicrotask(() => {
        refreshScheduled = false
        if (!closed) void processRefreshes()
      })
    }

    try {
      notificationSubscription = await notification.subscribeToUpdates(documentUri, {
        onChange: () => {
          if (closed) return
          refreshPending = true
          scheduleRefreshProcessing()
        },
        onError: reportError,
        onStateChange: state => {
          if (closed) return
          if (state === 'connected') {
            refreshPending = true
            scheduleRefreshProcessing()
          }
          handlers.onStateChange?.(state)
        }
      })
    } catch (cause) {
      close()
      throw cause
    }

    if (closed) {
      notificationSubscription?.close()
      return null
    }
    if (!notificationSubscription) {
      close()
      return null
    }

    return { close }
  }

  function uploadFiles (
    files: File[],
    destination: string
  ): Promise<ResourceUploadResult[]> {
    const getUploadError = (destUri: string | undefined, error: unknown) => {
      const uploadError = typeof error === 'object' && error !== null
        ? error as { response?: { status?: unknown }, status?: unknown, message?: unknown }
        : undefined
      const responseStatus = uploadError?.response?.status
      const directStatus = uploadError?.status
      const status = typeof responseStatus === 'number'
        ? responseStatus
        : typeof directStatus === 'number' ? directStatus : undefined
      const message = error instanceof Error
        ? error.message
        : typeof uploadError?.message === 'string'
          ? uploadError.message
          : typeof error === 'string' ? error : 'Upload failed'
      return new ResourceUploadError(message, destUri, status)
    }

    const upload = (file: File): Promise<ResourceUploadResult> => new Promise<ResourceUploadResult>(resolve => {
      const reader = new FileReader()
      reader.onload = event => {
        try {
          const data = event.target?.result
          if (!(data instanceof ArrayBuffer)) {
            resolve({ success: false, file, error: getUploadError(undefined, new Error('Unable to read file as an ArrayBuffer')) })
            return
          }

          let suffix = ''
          let contentType = file.type
          if (!contentType) {
            contentType = mime.lookup(file.name) || ''
            if (!contentType) {
              resolve({ success: false, file, error: getUploadError(undefined, new Error('Filename has no recognized content type')) })
              return
            }
          } else {
            const extension = mime.extension(file.type)
            if (extension && extension !== 'false' && !file.name.endsWith(`.${extension}`) && file.type !== mime.lookup(file.name)) {
              suffix = `_.${extension}`
            }
          }

          const destUri = `${destination}${destination.endsWith('/') ? '' : '/'}${encodeURIComponent(file.name)}${suffix}`

          store.fetcher.webOperation('PUT', destUri, { data, contentType }).then(
            response => resolve(response.ok
              ? { success: true, file, uploadedUri: destUri }
              : { success: false, file, error: new ResourceUploadError(`HTTP error on PUT! Status: ${response.status}`, destUri, response.status) }),
            error => resolve({ success: false, file, error: getUploadError(destUri, error) })
          )
        } catch (error) {
          resolve({ success: false, file, error: getUploadError(undefined, error) })
        }
      }
      reader.onerror = () => {
        resolve({ success: false, file, error: getUploadError(undefined, new Error('Unable to read file')) })
      }
      reader.onabort = () => {
        resolve({ success: false, file, error: getUploadError(undefined, new Error('File reading was aborted')) })
      }
      try {
        reader.readAsArrayBuffer(file)
      } catch (error) {
        resolve({ success: false, file, error: getUploadError(undefined, error) })
      }
    }).catch(error => ({
      success: false as const,
      file,
      error: getUploadError(undefined, error)
    }))

    return Promise.all(files.map(upload))
  }

  function createContainer(url: string) {
    return containerLogic.createContainer(url)
  }

  function isContainer(resourceNode: NamedNode) {
    return containerLogic.isContainer(resourceNode)
  }

  function getContainerMemberCount(resourceNode: NamedNode) {
    return containerLogic.getContainerMemberCount(resourceNode)
  }

  function getContainerMembers(resourceNode: NamedNode) {
    return containerLogic.getContainerElements(resourceNode)
  }

  function getContainerIndexThing(containerNode: NamedNode) {
    const folderUri = containerNode.uri.endsWith('/') ? containerNode.uri : `${containerNode.uri}/`
    return store.sym(`${folderUri}index.ttl#this`)
  }

  function containerHasIndexDocument(containerNode: NamedNode) {
    return store.holds(
      containerNode,
      ns.ldp('contains'),
      getContainerIndexThing(containerNode).doc()
    )
  }

  function isStorageRoot(resourceNode: NamedNode) {
    return store.holds(
      resourceNode,
      ns.rdf('type'),
      ns.space('Storage')
    )
  }

  function isHiddenFile(resourceNode: NamedNode) {
    const directory = resourceNode.dir()
    if (!directory) {
      return false
    }

    const pathEnd = resourceNode.uri.slice(directory.uri.length)
    return pathEnd.startsWith('.') || pathEnd.endsWith('.acl') || pathEnd.endsWith('.meta') || pathEnd.endsWith('~')
  }

  function isMediaType(resourceNode: NamedNode, mediaType: string) {
    const typeURIs = store.findTypeURIs(resourceNode as any)
    const normalizedMediaType = mediaType.toLowerCase()
    const mediaTypePrefix = Util.mediaTypeClass(`${normalizedMediaType}/*`).uri.split('*')[0]

    if (Object.keys(typeURIs).some(typeURI => typeURI.startsWith(mediaTypePrefix))) {
      return true
    }

    const mediaTypeClasses: Record<string, string> = {
      audio: 'http://purl.org/dc/dcmitype/Sound',
      image: 'http://purl.org/dc/dcmitype/Image',
      video: 'http://purl.org/dc/dcmitype/MovingImage'
    }
    if (mediaTypeClasses[normalizedMediaType] in typeURIs) {
      return true
    }

    const contentTypes = store.fetcher.getHeader(resourceNode, 'content-type') || []
    return contentTypes.some((contentType: string) =>
      contentType.split(';', 1)[0].trim().toLowerCase().startsWith(`${normalizedMediaType}/`)
    )
  }

  function isImage(resourceNode: NamedNode) {
    return isMediaType(resourceNode, 'image')
  }

  function isAudio(resourceNode: NamedNode) {
    return isMediaType(resourceNode, 'audio')
  }

  function isVideo(resourceNode: NamedNode) {
    return isMediaType(resourceNode, 'video')
  }

  function isWebId(resource: string | NamedNode) {
    const uri = typeof resource === 'string' ? resource : resource.value

    try {
      const parsed = new URL(uri)
      return parsed.hash === '#me' && /\/profile\/card\.ttl$/.test(parsed.pathname)
    } catch (_error) {
      return false
    }
  }

  function readMetadata(subject: NamedNode, response: Response): ResourceMetadata {
    let contentType: string | undefined
    let canEdit = false
    let canManageAccess = false
    let isPublic = false
    let isPublicKnown = false
    let eTag: string | undefined
    let modified: string | undefined

    if (response.headers) {
      const contentTypeHeader = response.headers.get('content-type')
      contentType = contentTypeHeader?.split(';')[0] ?? undefined

      const accessFlags = readWacAccessInfo(response.headers.get('wac-allow'))
      canEdit = accessFlags.canEdit
      canManageAccess = accessFlags.canManageAccess
      isPublic = accessFlags.isPublic
      isPublicKnown = accessFlags.isPublicKnown
      eTag = response.headers.get('etag') ?? undefined
      modified = store.anyValue(subject as any, ns.dct('modified')) || store.anyValue(subject as any, ns.dc('modified')) || undefined
    }

    if ((!response.headers || !response.headers.get('content-type')) && (!response.headers || !response.headers.get('wac-allow') || !response.headers.get('etag'))) {
      const reqs = store.each(
        null,
        store.sym('http://www.w3.org/2007/ont/link#requestedURI'),
        subject
      )
      reqs.map((req: any) => {
        const responseNode = store.any(
          req as any,
          store.sym('http://www.w3.org/2007/ont/link#response')
        )
        if (responseNode && responseNode.termType === 'NamedNode') {
          const responseContentType = store.anyValue(responseNode as any, ns.httph('content-type')) || undefined
          if (contentType === undefined) {
            contentType = responseContentType
          }
          const wacAllow = (store.anyValue(responseNode as any, ns.httph('wac-allow')) as string | undefined) ||
            (store.anyValue(responseNode as any, ns.httph('WAC-Allow')) as string | undefined)
          const accessFlags = readWacAccessInfo(wacAllow)
          canEdit = canEdit || accessFlags.canEdit
          canManageAccess = canManageAccess || accessFlags.canManageAccess
          isPublic = isPublic || accessFlags.isPublic
          isPublicKnown = isPublicKnown || accessFlags.isPublicKnown
          const responseETag = store.anyValue(responseNode as any, ns.httph('etag')) || undefined
          if (eTag === undefined) {
            eTag = responseETag
          }
          modified = store.anyValue(subject as any, ns.dct('modified')) || store.anyValue(subject as any, ns.dc('modified')) || undefined
        }
      })
    }

    const aclUri = store.any(subject, ACL_LINK)?.value || undefined
    const access: ResourceAccess = { canEdit, canManageAccess, isPublic, isPublicKnown }
    return { contentType, access, aclUri, eTag, modified }
  }

  async function fetchHeadMetadata(subject: NamedNode): Promise<ResourceMetadata> {
    const response = await store.fetcher.webOperation('HEAD', subject.uri)
    assertSuccessfulHttpResponse(response, 'HEAD')
    return readMetadata(subject, response)
  }

  async function canWriteToParentContainer(resourceNode: NamedNode): Promise<boolean> {
    const containerNode = resourceNode.dir()
    if (!containerNode || containerNode.termType !== 'NamedNode') {
      return false
    }

    try {
      const containerMetadata = await fetchHeadMetadata(containerNode as NamedNode)
      return containerMetadata.access.canEdit
    } catch (_error) {
      return false
    }
  }

  function getStorageRoots(): NamedNode[] {
    const typedStorageRoots = store.each(null, ns.rdf('type'), ns.space('Storage'))
    const configuredStorageRoots = store.statementsMatching(null, ns.space('storage'), null, null)
      .map(statement => statement.object)
    return [...typedStorageRoots, ...configuredStorageRoots]
      .filter(node => node.termType === 'NamedNode') as NamedNode[]
  }

  async function isProtectedResource(resource: string | NamedNode): Promise<boolean> {
    const node = (typeof resource === 'string' ? sym(resource) : resource).doc()
    if (!node.uri.endsWith('/') && !isContainer(node) && !hasProtectedResourcePath(node)) {
      return false
    }

    let container = node.uri.endsWith('/') ? node : node.dir()

    while (container) {
      const currentContainer = container
      if (getStorageRoots().some(root => root.uri === currentContainer.uri)) {
        return isProtectedResourcePolicy(node, [container])
      }

      try {
        await store.fetcher.load(container)
      } catch (error) {
        warn(`Unable to load ancestor ${container.uri} while checking deletion protection for ${node.uri}`, error)
        if (isProtectedResourcePolicy(node, [container])) return true
      }
      if (getStorageRoots().some(root => root.uri === currentContainer.uri)) {
        return isProtectedResourcePolicy(node, [container])
      }

      const parent = container.dir()
      container = parent?.uri === container.uri ? null : parent
    }

    warn(`Unable to determine storage root for ${node.uri}; deletion is disabled`)
    return true
  }

  async function canDeleteResource(resourceNode: NamedNode): Promise<boolean> {
    if (await isProtectedResource(resourceNode)) return false

    const canWriteToParent = await canWriteToParentContainer(resourceNode)
    if (!canWriteToParent) return false

    const isContainerResource = resourceNode.uri.endsWith('/') || isContainer(resourceNode)
    if (!isContainerResource) {
      // Solid authorizes deleting a file through write access on its parent.
      return canWriteToParent
    }

    try {
      await store.fetcher.load(resourceNode)
    } catch (err) {
      warn('Unable to verify container before deletion', err)
      return false
    }
    return !isStorageRoot(resourceNode)
  }

  async function fetchMetadata(subject: NamedNode): Promise<ResourceMetadata> {
    return fetchHeadMetadata(subject)
  }

  async function fetchContentAndMetadata(subject: NamedNode): Promise<ResourceContent> {
    try {
      const response = await store.fetcher.webOperation('GET', subject.uri)
      assertSuccessfulHttpResponse(response, 'GET')

      const content = (response as Response & { responseText?: string }).responseText
      if (content === undefined) {
        throw new Error('No text in response object')
      }

      const metadata = readMetadata(subject, response)
      if (!metadata.contentType) {
        throw new Error('No content-type available')
      }

      return { content, metadata }
    } catch (error) {
      throw new Error(`Error reading file: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function fetchMetadataWithDelete(subject: NamedNode): Promise<ResourceMetadataWithDelete> {
    let resourceMetadata: ResourceMetadata

    try {
      resourceMetadata = await fetchHeadMetadata(subject)
    } catch (_error) {
      resourceMetadata = {
        contentType: undefined,
        access: { canEdit: false, canManageAccess: false, isPublic: false },
        aclUri: undefined,
        eTag: undefined,
        modified: undefined
      }
    }

    const canDelete = await canDeleteResource(subject)
    const access: ResourceAccessWithDelete = {
      canEdit: resourceMetadata.access?.canEdit ?? false,
      canManageAccess: resourceMetadata.access?.canManageAccess ?? false,
      isPublic: resourceMetadata.access?.isPublic ?? false,
      isPublicKnown: resourceMetadata.access?.isPublicKnown ?? false,
      canDelete
    }
    return { ...resourceMetadata, access }
  }

  async function deleteTypeIndexesForResource(resourceNode: NamedNode, user?: NamedNode | null) {
    if (!user) return

    try {
      await typeIndexLogic.deleteTypeIndexRegistrationForResource(resourceNode, user)
    } catch (_error) {
      // Keep resource deletion best-effort even if type-index cleanup fails.
    }
  }

  async function recursiveDelete(resourceNode: NamedNode, options: ResourceDeleteOptions = {}) {
    const resourceParent = resourceNode.dir()

    if (isContainer(resourceNode)) {
      const containerMembers = await containerLogic.getContainerMembers(resourceNode)
      await Promise.all(containerMembers.map((url) => recursiveDelete(sym(url), options)))
    }

    let deleted
    try {
      deleted = await store.fetcher._fetch(resourceNode.value, { method: 'DELETE' })
      assertSuccessfulHttpResponse(deleted, 'DELETE', { allowNotFound: true })
    } catch (error) {
      if (!isMissingError(error)) {
        throw error
      }
    }

    if (options.deleteTypeIndexes) {
      await deleteTypeIndexesForResource(resourceNode, options.user)
    }

    if (resourceParent) {
      store.removeMatches(resourceParent, ns.ldp('contains'), resourceNode)
    }

    store.removeDocument(resourceNode)
    store.fetcher.unload(resourceNode.doc())
    log(`Deleted resource: ${resourceNode.value}`)
    return deleted
  }

  async function deleteResourceAndTypeIndexIfExists(resourceNode: NamedNode, user?: NamedNode | null) {
    await recursiveDelete(resourceNode, { deleteTypeIndexes: true, user })
  }

  return {
    refreshResource,
    subscribeToResource,
    uploadFiles,
    recursiveDelete,
    deleteResourceAndTypeIndexIfExists,
    fetchMetadata,
    fetchMetadataWithDelete,
    fetchContentAndMetadata,
    createContainer,
    isContainer,
    getContainerMembers,
    getContainerMemberCount,
    getContainerIndexThing,
    containerHasIndexDocument,
    isProtectedResource,
    isStorageRoot,
    isHiddenFile,
    isMediaType,
    isImage,
    isAudio,
    isVideo,
    isWebId
  }
}
