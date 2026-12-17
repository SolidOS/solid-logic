import { graph, NamedNode, parse, Statement, sym, Util, type Literal, type Statement as StatementType } from 'rdflib'
import { ACL_LINK } from '../acl/aclLogic'
import { ns } from '../util/ns'
import { assertSuccessfulHttpResponse, isMissingError } from './resourceHttp'
import { readWacAccessInfo } from './resourceMetadata'
import { hasProtectedResourcePath, isProtectedResource as isProtectedResourcePolicy } from './protectedResource'
import { reconcileBlankNodes } from './blankNodeReconciliation'
import { ResourceUploadError, type ResourceAccess, type ResourceAccessWithDelete, type ResourceContent, type ResourceDeleteOptions, type ResourceLogic, type ResourceMetadata, type ResourceMetadataError, type ResourceMetadataWithDelete, type ResourceRefreshChanges, type ResourceSubscriptionHandlers, type ResourceUploadResult, type TypeIndexLogic } from '../types'
import type { AclLogic } from '../types'
import * as mime from 'mime-types'
import { error as logError, log, warn } from '../util/debug'
import type { NotificationLogic } from '../notification/notificationLogic'
import { getStoreGeneration } from '../logic/storeGeneration'

type RefreshWaiter = {
  resolve: (changes: ResourceRefreshChanges) => void
  reject: (error: Error) => void
}

type PendingRefresh = {
  action: () => void
  changes: ResourceRefreshChanges
  initialStatements?: StatementType[]
  localAdditions: Map<string, StatementType>
  localDeletions: Map<string, StatementType>
  dirty: boolean
  refreshing: boolean
  scheduled: boolean
  waiters: RefreshWaiter[]
}

type RefreshSubscriber = {
  onRefresh: (changes: ResourceRefreshChanges) => void
  onError: (error: Error) => void
  isClosed: () => boolean
}

type NotificationRefresh = {
  subscribers: Set<RefreshSubscriber>
  requested: Set<RefreshSubscriber>
  refreshing: boolean
  scheduled: boolean
}

export function createResourceLogic(
  store,
  aclLogic: AclLogic,
  containerLogic,
  typeIndexLogic: TypeIndexLogic,
  notification?: NotificationLogic
): ResourceLogic {
  const pendingRefreshes = new Map<string, PendingRefresh>()
  const notificationRefreshes = new Map<string, NotificationRefresh>()

  function finishRefresh(uri: string, pending: PendingRefresh, error?: Error) {
    pendingRefreshes.delete(uri)
    pending.refreshing = false
    pending.scheduled = false
    pending.waiters.forEach(waiter => {
      if (error) waiter.reject(error)
      else waiter.resolve(pending.changes)
    })
  }

  function runRefresh(uri: string, pending: PendingRefresh) {
    pending.scheduled = false
    pending.refreshing = true
    pending.dirty = false
    const generation = getStoreGeneration(store)
    const document = sym(uri).doc()
    Promise.resolve().then(async () => {
      const previousStatements: StatementType[] = store.statementsMatching(
        undefined, undefined, undefined, document
      ).slice()
      if (!pending.initialStatements) {
        pending.initialStatements = previousStatements
      }
      const requestOptions = store.fetcher.initFetchOptions(document.uri, {
        force: true,
        noMeta: true,
        clearPreviousData: false
      })
      // Use the raw fetch so the response can be staged and parsed before
      // replacing the document; Fetcher's higher-level operation consumes
      // the body and cannot preserve this refresh's failure-safe commit.
      const response = await store.fetcher._fetch(
        requestOptions.actualProxyURI ?? document.uri,
        requestOptions
      )
      const refreshedGraph = graph()
      const resourceDeleted = response.status === 404 || response.status === 410
      if (!resourceDeleted) {
        assertSuccessfulHttpResponse(response, 'GET')
        const responseText = await response.text()
        const contentType = response.headers.get('content-type')?.split(';')[0] || 'text/turtle'
        await new Promise<void>((resolve, reject) => {
          parse(responseText, refreshedGraph, document.uri, contentType, error => {
            if (error) reject(error)
            else resolve()
          })
        })
      }

      const refreshedStatements: StatementType[] = refreshedGraph.statementsMatching(
        undefined, undefined, undefined, document
      )
      const termKey = (term: { termType: string, value: string }) => {
        if (term.termType === 'Literal') {
          const literal = term as Literal
          return [
            literal.termType,
            literal.value,
            literal.language,
            literal.datatype.value
          ]
        }
        return [term.termType, term.value]
      }
      const statementKey = (statement: StatementType) => JSON.stringify(
        [statement.subject, statement.predicate, statement.object, statement.graph]
          .map(termKey)
      )
      const liveStatements: StatementType[] = store.statementsMatching(
        undefined, undefined, undefined, document
      )
      const blankNodeMappings = reconcileBlankNodes(
        previousStatements,
        refreshedStatements,
        liveStatements
      )
      const remapTerm = <T extends { termType: string, value: string }>(term: T): T => {
        if (term.termType !== 'BlankNode') return term
        return (blankNodeMappings.get(term.value) ?? term) as T
      }
      const reconciledStatements = refreshedStatements.map(statement => new Statement(
        remapTerm(statement.subject),
        remapTerm(statement.predicate),
        remapTerm(statement.object),
        remapTerm(statement.graph)
      ))
      const changes = await new Promise<ResourceRefreshChanges>((resolve, reject) => {
        const commit = () => {
          try {
            if (generation !== getStoreGeneration(store)) {
              throw new Error('Resource refresh invalidated by an identity or store reset')
            }
            const currentStatements: Statement[] = store.statementsMatching(
              undefined, undefined, undefined, document
            ).slice()
            const previousKeys = new Set(previousStatements.map(statementKey))
            const currentKeys = new Set(currentStatements.map(statementKey))
            const initialKeys = new Set(
              (pending.initialStatements ?? []).map(statementKey)
            )
            currentStatements.forEach(current => {
              const key = statementKey(current)
              if (!previousKeys.has(key)) {
                pending.localAdditions.set(key, current)
              }
            })
            previousStatements.forEach(previous => {
              const key = statementKey(previous)
              if (!currentKeys.has(key)) {
                if (!initialKeys.has(key)) {
                  pending.localAdditions.delete(key)
                } else {
                  pending.localDeletions.set(key, previous)
                }
              }
            })
            const mergedStatements = new Map<string, Statement>()
            reconciledStatements.forEach(refreshed => {
              const key = statementKey(refreshed)
              if (!pending.localDeletions.has(key)) {
                mergedStatements.set(key, refreshed)
              }
            })
            currentStatements.forEach(current => {
              const key = statementKey(current)
              if (
                pending.localAdditions.has(key) &&
                !pending.localDeletions.has(key) &&
                !mergedStatements.has(key)
              ) {
                mergedStatements.set(key, current)
              }
            })

            const statementsToRemove = currentStatements.filter(current =>
              !mergedStatements.has(statementKey(current))
            )
            const statementsToAdd = [...mergedStatements.entries()]
              .filter(([key]) => !currentKeys.has(key))
              .map(([, statement]) => statement)
            try {
              statementsToRemove.forEach(current => store.removeStatement(current))
              statementsToAdd.forEach(statement => {
                store.add(statement.subject, statement.predicate, statement.object, statement.graph)
              })
            } catch (cause) {
              const rollbackErrors: unknown[] = []
              statementsToAdd.forEach(statement => {
                try {
                  if (store.holds(
                    statement.subject,
                    statement.predicate,
                    statement.object,
                    statement.graph
                  )) {
                    store.removeStatement(statement)
                  }
                } catch (error) {
                  rollbackErrors.push(error)
                }
              })
              statementsToRemove.forEach(statement => {
                try {
                  store.add(statement.subject, statement.predicate, statement.object, statement.graph)
                } catch (error) {
                  rollbackErrors.push(error)
                }
              })
              if (rollbackErrors.length > 0) {
                const rollbackError = rollbackErrors
                  .map(error => String(error))
                  .join('; ')
                throw new Error(
                  `Resource refresh commit failed (${String(cause)}) and rollback failed: ${rollbackError}`
                )
              }
              throw cause
            }

            // RDF is committed independently; Fetcher metadata is best effort so
            // a metadata failure does not report a successful RDF refresh as failed.
            const metadataErrors: unknown[] = []
            try {
              store.removeMetadata(document)
            } catch (error) {
              metadataErrors.push(error)
            }
            try {
              store.fetcher.invalidateCache(document.uri)
            } catch (error) {
              metadataErrors.push(error)
            }
            try {
              store.fetcher.saveRequestMetadata(document.uri, requestOptions)
            } catch (error) {
              metadataErrors.push(error)
            }
            try {
              store.fetcher.saveResponseMetadata(response, {
                ...requestOptions,
                req: requestOptions.req,
                resource: requestOptions.resource
              })
              const linkHeader = response.headers.get('link')
              if (!resourceDeleted && linkHeader) {
                store.fetcher.parseLinkHeader(linkHeader, requestOptions.original, requestOptions.req)
              }
            } catch (error) {
              metadataErrors.push(error)
            }
            try {
              if (!resourceDeleted) {
                store.fetcher.doneFetch(requestOptions, response)
              }
            } catch (error) {
              metadataErrors.push(error)
            }
            if (metadataErrors.length > 0) {
              logError(
                `Resource refresh metadata update failed for ${document.uri}`,
                new Error(metadataErrors.map(error => String(error)).join('; '))
              )
            }
            const finalStatements: StatementType[] = store.statementsMatching(
              undefined, undefined, undefined, document
            )
            const finalKeys = new Set(finalStatements.map(statementKey))
            resolve({
              added: finalStatements.filter(statement => !initialKeys.has(statementKey(statement))),
              removed: (pending.initialStatements ?? []).filter(statement => !finalKeys.has(statementKey(statement))),
              deleted: resourceDeleted
            })
          } catch (error) {
            reject(error)
          }
        }

        try {
          if (store.updater?.requestDownstreamAction) {
            store.updater.requestDownstreamAction(document, commit)
          } else {
            commit()
          }
        } catch (error) {
          reject(error)
        }
      })
      return changes
    }).then((changes) => {
      pending.changes = changes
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

  function refreshResource(uri: string): Promise<ResourceRefreshChanges> {
    const documentUri = sym(uri).doc().uri
    return new Promise<ResourceRefreshChanges>((resolve, reject) => {
      let pending = pendingRefreshes.get(documentUri)
      if (!pending) {
        const newPending: PendingRefresh = {
          action: () => runRefresh(documentUri, newPending),
          changes: { added: [], removed: [], deleted: false },
          initialStatements: undefined,
          localAdditions: new Map(),
          localDeletions: new Map(),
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

  const scheduleNotificationRefresh = (documentUri: string) => {
    const state = notificationRefreshes.get(documentUri)
    if (!state || state.refreshing || state.scheduled || state.requested.size === 0) return
    state.scheduled = true
    queueMicrotask(() => {
      state.scheduled = false
      if (state.refreshing || state.requested.size === 0) {
        if (state.subscribers.size === 0) notificationRefreshes.delete(documentUri)
        return
      }
      const requested = [...state.requested]
      state.requested.clear()
      state.refreshing = true
      void refreshResource(documentUri).then(changes => {
        requested.forEach(subscriber => {
          if (subscriber.isClosed()) return
          try {
            subscriber.onRefresh(changes)
          } catch (error) {
            logError(
              `Resource refresh callback failed for ${documentUri}`,
              error instanceof Error ? error : new Error(String(error))
            )
          }
        })
      }, cause => {
        const refreshError = cause instanceof Error ? cause : new Error(String(cause))
        requested.forEach(subscriber => {
          if (subscriber.isClosed()) return
          try {
            subscriber.onError(refreshError)
          } catch (error) {
            logError(
              `Resource refresh error callback failed for ${documentUri}`,
              error instanceof Error ? error : new Error(String(error))
            )
          }
        })
      }).finally(() => {
        state.refreshing = false
        if (state.requested.size > 0) {
          scheduleNotificationRefresh(documentUri)
        } else if (state.subscribers.size === 0) {
          notificationRefreshes.delete(documentUri)
        }
      })
    })
  }

  const requestNotificationRefresh = (
    documentUri: string,
    subscriber: RefreshSubscriber
  ) => {
    const state = notificationRefreshes.get(documentUri)
    if (!state) return
    state.requested.add(subscriber)
    scheduleNotificationRefresh(documentUri)
  }

  async function subscribeToResource(
    uri: string,
    handlers: ResourceSubscriptionHandlers = {}
  ) {
    if (!notification) {
      throw new Error('Resource subscriptions require notification support')
    }
    const documentUri = sym(uri).doc().uri
    let closed = false
    let notificationSubscription: Awaited<ReturnType<NotificationLogic['subscribeToUpdates']>> = null
    const safelyCallHandler = (callback: () => void, message: string) => {
      try {
        callback()
      } catch (error) {
        logError(
          message,
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
    const reportError = (cause: unknown) => {
      if (closed) return
      const refreshError = cause instanceof Error ? cause : new Error(String(cause))
      if (handlers.onError) {
        safelyCallHandler(
          () => handlers.onError?.(refreshError),
          `Resource subscription error handler failed for ${documentUri}`
        )
      } else {
        logError(`Resource subscription failed for ${documentUri}`, refreshError)
      }
    }
    const subscriber: RefreshSubscriber = {
      onRefresh: changes => {
        safelyCallHandler(
          () => handlers.onRefresh?.(changes),
          `Resource subscription refresh handler failed for ${documentUri}`
        )
      },
      onError: cause => reportError(cause),
      isClosed: () => closed
    }
    if (handlers.signal?.aborted) return null
    notificationRefreshes.set(
      documentUri,
      notificationRefreshes.get(documentUri) ?? {
        subscribers: new Set(),
        requested: new Set(),
        refreshing: false,
        scheduled: false
      }
    )
    notificationRefreshes.get(documentUri)?.subscribers.add(subscriber)
    const close = () => {
      if (closed) return
      closed = true
      const state = notificationRefreshes.get(documentUri)
      state?.subscribers.delete(subscriber)
      state?.requested.delete(subscriber)
      if (state && state.subscribers.size === 0 && !state.refreshing && !state.scheduled) {
        notificationRefreshes.delete(documentUri)
      }
      handlers.signal?.removeEventListener('abort', close)
      notificationSubscription?.close()
    }

    handlers.signal?.addEventListener('abort', close, { once: true })

    try {
      notificationSubscription = await notification.subscribeToUpdates(documentUri, {
        onChange: () => {
          if (closed) return
          requestNotificationRefresh(documentUri, subscriber)
        },
        onError: reportError,
        onStateChange: state => {
          if (closed) return
          if (state === 'connected') {
            requestNotificationRefresh(documentUri, subscriber)
          }
          safelyCallHandler(
            () => handlers.onStateChange?.(state),
            `Resource subscription state handler failed for ${documentUri}`
          )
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
    const contentTypeHeader = response.headers?.get('content-type')
    const wacAllowHeader = response.headers?.get('wac-allow')
    const eTagHeader = response.headers?.get('etag')

    if (response.headers) {
      contentType = contentTypeHeader?.split(';')[0] ?? undefined

      const accessFlags = readWacAccessInfo(wacAllowHeader)
      canEdit = accessFlags.canEdit
      canManageAccess = accessFlags.canManageAccess
      isPublic = accessFlags.isPublic
      isPublicKnown = accessFlags.isPublicKnown
      eTag = eTagHeader ?? undefined
      modified = response.headers.get('last-modified') ||
        store.anyValue(subject as any, ns.dct('modified')) ||
        store.anyValue(subject as any, ns.dc('modified')) ||
        undefined
    }

    const needsContentType = contentType === undefined
    const needsWacAllow = wacAllowHeader === null
    const needsETag = eTagHeader === null
    if (needsContentType || needsWacAllow || needsETag) {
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
          if (wacAllowHeader === null) {
            const accessFlags = readWacAccessInfo(wacAllow)
            canEdit = accessFlags.canEdit
            canManageAccess = accessFlags.canManageAccess
            isPublic = accessFlags.isPublic
            isPublicKnown = accessFlags.isPublicKnown
          }
          const responseETag = store.anyValue(responseNode as any, ns.httph('etag')) || undefined
          if (eTag === undefined) {
            eTag = responseETag
          }
          if (!modified) {
            modified = store.anyValue(subject as any, ns.dct('modified')) ||
              store.anyValue(subject as any, ns.dc('modified')) ||
              undefined
          }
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
    const roots = new Map<string, NamedNode>()
    const allRoots = [...typedStorageRoots, ...configuredStorageRoots]
    allRoots
      .filter(node => node.termType === 'NamedNode')
      .forEach(node => roots.set(node.value, node as NamedNode))
    return [...roots.values()]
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

      // rdflib's webOperation stores the consumed response body on its
      // non-standard responseText property.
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const responseStatus = typeof error === 'object' && error !== null &&
        'response' in error &&
        typeof error.response === 'object' &&
        error.response !== null &&
        'status' in error.response &&
        typeof error.response.status === 'number'
        ? error.response.status
        : undefined
      const statusFromMessage = Number(message.match(/(?:Status:|Web error:)\s*(\d+)/)?.[1]) || undefined
      const status = responseStatus ?? statusFromMessage
      const metadataError: ResourceMetadataError = {
        kind: status === 404 || status === 410
          ? 'not-found'
          : status === 401
            ? 'unauthorized'
            : status === 403
              ? 'forbidden'
              : status !== undefined && status >= 500
                ? 'server'
                : status === undefined
                  ? 'network'
                  : 'unknown',
        message,
        status
      }
      warn(`Unable to fetch metadata for ${subject.uri}; treating access as unknown`, error)
      resourceMetadata = {
        contentType: undefined,
        access: { canEdit: false, canManageAccess: false, isPublic: false },
        aclUri: undefined,
        eTag: undefined,
        modified: undefined,
        error: metadataError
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
    } catch (error) {
      // Keep resource deletion best-effort even if type-index cleanup fails.
      warn(`Unable to delete type-index registration for ${resourceNode.uri}`, error)
    }
  }

  // Permission checks are exposed through fetchMetadataWithDelete; callers must
  // perform them before invoking this low-level deletion operation.
  async function recursiveDelete(resourceNode: NamedNode, options: ResourceDeleteOptions = {}) {
    const visited = new Set<string>()

    const deleteResource = async (node: NamedNode): Promise<Response | undefined> => {
      if (visited.has(node.value)) return undefined
      visited.add(node.value)

      const resourceParent = node.dir()

      if (isContainer(node)) {
        const containerMembers = await containerLogic.getContainerMembers(node)
        for (const url of containerMembers) {
          await deleteResource(sym(url))
        }
      }

      let deleted
      try {
        deleted = await store.fetcher._fetch(node.value, { method: 'DELETE' })
        assertSuccessfulHttpResponse(deleted, 'DELETE', { allowNotFound: true })
      } catch (error) {
        if (!isMissingError(error)) {
          throw error
        }
      }

      if (options.deleteTypeIndexes) {
        await deleteTypeIndexesForResource(node, options.user)
      }

      if (resourceParent) {
        store.removeMatches(resourceParent, ns.ldp('contains'), node)
      }

      store.removeDocument(node)
      store.fetcher.unload(node.doc())
      log(`Deleted resource: ${node.value}`)
      return deleted
    }

    return deleteResource(resourceNode)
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
