import { describe, expect, it, vi } from 'vitest'
import { BlankNode, Fetcher, graph, literal, st, sym, type Literal } from 'rdflib'
import { createResourceLogic } from '../../src/resource/resourceLogic'
import { invalidateStoreGeneration } from '../../src/logic/storeGeneration'
import type { AclLogic, TypeIndexLogic } from '../../src/types'
import type { NotificationHandlers } from '../../src/notification/notificationLogic'

function buildResourceLogic(overrides: {
  webOperation?: (method: string, uri: string) => Promise<any>
  getContainerElements?: (resource: any) => any[]
  getContainerMembers?: (resource: any) => Promise<string[]>
  isContainer?: (resource: any) => boolean
  findAclDocUrl?: (resource: any) => Promise<string | undefined>
  notification?: any
} = {}) {
  const typeIndexLogic = {
    deleteTypeIndexRegistrationForResource: vi.fn().mockResolvedValue(true)
  }

  const store = {
    fetcher: {
      webOperation: vi.fn(overrides.webOperation ?? (async () => { throw new Error('unexpected webOperation') })),
      _fetch: vi.fn(async (..._args: any[]) => new Response('', {
        headers: { 'content-type': 'text/turtle' }
      })),
      initFetchOptions: vi.fn((uri, options) => ({
        ...options,
        actualProxyURI: uri,
        baseURI: uri,
        headers: { accept: 'text/turtle' },
        method: 'GET'
      })),
      getHeader: vi.fn().mockReturnValue([]),
      invalidateCache: vi.fn(),
      saveRequestMetadata: vi.fn(),
      saveResponseMetadata: vi.fn(),
      doneFetch: vi.fn(),
      load: vi.fn().mockResolvedValue(undefined),
      unload: vi.fn()
    },
    updater: {
      requestDownstreamAction: vi.fn((_doc: any, action: () => void) => action())
    },
    anyValue: vi.fn().mockImplementation((_subject: any, predicate: any) => {
      const predicateUri = predicate?.value ?? predicate?.uri ?? ''
      if (predicateUri.endsWith('modified')) return '2026-08-10T00:00:00Z'
      return undefined
    }),
    any: vi.fn().mockReturnValue(undefined),
    holds: vi.fn().mockReturnValue(false),
    each: vi.fn().mockReturnValue([sym('https://example.com/')]),
    statementsMatching: vi.fn().mockReturnValue([]),
    findTypeURIs: vi.fn().mockReturnValue({}),
    removeMatches: vi.fn(),
    removeMetadata: vi.fn(),
    removeDocument: vi.fn(),
    sym
  }

  const resourceLogic = createResourceLogic(
    store as any,
    {
      findAclDocUrl: vi.fn(overrides.findAclDocUrl ?? (async () => undefined)),
      roleFromModes: vi.fn(),
      modesFromRole: vi.fn(),
      publicRoleFromModes: vi.fn(),
      modesFromPublicRole: vi.fn(),
      setACLUserPublic: vi.fn(),
      genACLText: vi.fn(),
      Authenticated: { type: 'agentClass', iri: 'http://www.w3.org/ns/auth/acl#AuthenticatedAgent' },
      Public: { type: 'agentClass', iri: 'http://xmlns.com/foaf/0.1/Agent' },
      PUBLIC_ACCESS_ROLES: ['No Access', 'Viewer']
    } as any,
    {
      createContainer: vi.fn(async () => undefined),
      isContainer: vi.fn(overrides.isContainer ?? (() => false)),
      getContainerMemberCount: vi.fn().mockReturnValue(0),
      getContainerElements: vi.fn(overrides.getContainerElements ?? (() => [])),
      getContainerMembers: vi.fn(overrides.getContainerMembers ?? (async () => []))
    } as any,
    typeIndexLogic as any,
    overrides.notification ?? { subscribeToUpdates: vi.fn().mockResolvedValue(null) }
  )

  return { resourceLogic, store, typeIndexLogic }
}

describe('storage root discovery', () => {
  function createLogic() {
    const store = graph()
    const fetcher = new Fetcher(store)
    vi.spyOn(fetcher, 'load').mockResolvedValue(undefined as never)
    const resourceLogic = createResourceLogic(store, {} as any, {
      isContainer: (node: { uri: string }) => node.uri.endsWith('/')
    }, {} as any, { subscribeToUpdates: vi.fn().mockResolvedValue(null) } as any)
    return { store, fetcher, resourceLogic }
  }

  it('uses the subject of a storage type statement and protects its settings and profile', async () => {
    const { store, resourceLogic } = createLogic()
    const root = sym('https://example.com/alice/')
    store.add(root, sym('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), sym('http://www.w3.org/ns/pim/space#Storage'))

    for (const path of [
      '', 'settings/', 'profile/', 'settings/prefs.ttl', 'settings/privateTypeIndex.ttl',
      'settings/publicTypeIndex.ttl', 'settings/serverSide.ttl', 'profile/card',
      'profile/card.ttl', 'profile/publicTypeIndex.ttl'
    ]) {
      await expect(resourceLogic.isProtectedResource(sym(root.uri + path))).resolves.toBe(true)
    }
    await expect(resourceLogic.isProtectedResource(sym(root.uri + 'settings/other.ttl'))).resolves.toBe(false)
  })

  it('uses the object of a storage link and does not infer a root from ordinary folder names', async () => {
    const { store, resourceLogic } = createLogic()
    const root = sym('https://example.com/alice/')
    store.add(sym('https://example.com/alice/profile/card#me'), sym('http://www.w3.org/ns/pim/space#storage'), root)

    await expect(resourceLogic.isProtectedResource(root.uri + 'settings/privateTypeIndex.ttl')).resolves.toBe(true)
    await expect(resourceLogic.isProtectedResource(root.uri + 'projects/demo/settings/privateTypeIndex.ttl')).resolves.toBe(false)
  })

  it('discovers the relevant root when another pod is already in the store', async () => {
    const { store, fetcher, resourceLogic } = createLogic()
    const rdfType = sym('http://www.w3.org/1999/02/22-rdf-syntax-ns#type')
    const storageType = sym('http://www.w3.org/ns/pim/space#Storage')
    store.add(sym('https://example.com/bob/'), rdfType, storageType)
    vi.mocked(fetcher.load).mockImplementation(async resource => {
      if (String(resource) === String(sym('https://example.com/alice/'))) {
        store.add(sym('https://example.com/alice/'), rdfType, storageType)
      }
      return undefined as never
    })

    await expect(resourceLogic.isProtectedResource('https://example.com/alice/settings/privateTypeIndex.ttl')).resolves.toBe(true)
    expect(fetcher.load).toHaveBeenCalledWith(sym('https://example.com/alice/'))
  })

  it.each([true, false])('uses a storage root past an inaccessible non-protecting ancestor (root already known: %s)', async rootKnown => {
    const { store, fetcher, resourceLogic } = createLogic()
    const root = sym('https://example.com/alice/')
    const folder = sym('https://example.com/alice/private/shared/folder/')
    const type = sym('http://www.w3.org/1999/02/22-rdf-syntax-ns#type')
    const storage = sym('http://www.w3.org/ns/pim/space#Storage')
    if (rootKnown) store.add(root, type, storage)
    vi.mocked(fetcher.load).mockImplementation(async resource => {
      if (String(resource) === String(sym('https://example.com/alice/private/'))) throw new Error('inaccessible')
      if (String(resource) === String(root)) store.add(root, type, storage)
      return undefined as never
    })
    vi.spyOn(fetcher, 'webOperation').mockResolvedValue(new Response('', {
      status: 200,
      headers: { 'wac-allow': 'user="read write"' }
    }))

    await expect(resourceLogic.isProtectedResource(folder)).resolves.toBe(false)
    const metadata = await resourceLogic.fetchMetadataWithDelete(folder)
    expect(metadata.access.canDelete).toBe(true)
    expect(fetcher.load).toHaveBeenCalledWith(sym('https://example.com/alice/private/'))
    expect(fetcher.webOperation).toHaveBeenCalledWith('HEAD', 'https://example.com/alice/private/shared/')
  })

  it('blocks deletion if an inaccessible ancestor could be the relevant storage root', async () => {
    const { store, fetcher, resourceLogic } = createLogic()
    store.add(sym('https://example.com/alice/'), sym('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), sym('http://www.w3.org/ns/pim/space#Storage'))
    vi.mocked(fetcher.load).mockImplementation(async resource => {
      if (String(resource) === String(sym('https://example.com/alice/private/'))) throw new Error('inaccessible')
      return undefined as never
    })

    await expect(resourceLogic.isProtectedResource('https://example.com/alice/private/settings/privateTypeIndex.ttl')).resolves.toBe(true)
    expect(fetcher.load).toHaveBeenCalledTimes(2)
  })

  it('skips root discovery for ordinary files but still checks their parent access', async () => {
    const { fetcher, resourceLogic } = createLogic()
    vi.spyOn(fetcher, 'webOperation').mockResolvedValue(new Response('', {
      status: 200,
      headers: { 'wac-allow': 'user="read write"' }
    }))

    await expect(resourceLogic.isProtectedResource('https://example.com/alice/file.ttl')).resolves.toBe(false)
    await expect(resourceLogic.isProtectedResource('https://example.com/alice/notsettings/prefs.ttl')).resolves.toBe(false)
    const metadata = await resourceLogic.fetchMetadataWithDelete(sym('https://example.com/alice/file.ttl'))
    expect(metadata.access.canDelete).toBe(true)
    expect(fetcher.load).not.toHaveBeenCalled()
    expect(fetcher.webOperation).toHaveBeenCalledWith('HEAD', 'https://example.com/alice/')

    vi.mocked(fetcher.webOperation).mockResolvedValue(new Response('', {
      status: 200,
      headers: { 'wac-allow': 'user="read"' }
    }))
    const readOnlyMetadata = await resourceLogic.fetchMetadataWithDelete(sym('https://example.com/alice/file.ttl'))
    expect(readOnlyMetadata.access.canDelete).toBe(false)
    expect(fetcher.load).not.toHaveBeenCalled()
  })

  it('blocks deletion of folders and matching paths when root discovery fails or finds no root', async () => {
    const { fetcher, resourceLogic } = createLogic()
    await expect(resourceLogic.isProtectedResource('https://example.com/alice/settings/')).resolves.toBe(true)
    vi.mocked(fetcher.load).mockRejectedValueOnce(new Error('unavailable'))
    await expect(resourceLogic.isProtectedResource('https://example.com/alice/settings/privateTypeIndex.ttl')).resolves.toBe(true)
  })

  it('does not report delete access when no root can be verified', async () => {
    const { fetcher, resourceLogic } = createLogic()
    vi.spyOn(fetcher, 'webOperation').mockResolvedValue(new Response('', {
      status: 200,
      headers: { 'wac-allow': 'user="read write"' }
    }))

    const metadata = await resourceLogic.fetchMetadataWithDelete(sym('https://example.com/alice/settings/'))
    expect(metadata.access.canDelete).toBe(false)
  })
})

describe('createResourceLogic', () => {

  it('delegates container helpers', async () => {
    const members = [sym('https://example.com/workspace/item.ttl')]
    const { resourceLogic } = buildResourceLogic({
      getContainerElements: () => members
    })
    const resource = sym('https://example.com/workspace/')

    expect(await resourceLogic.createContainer('https://example.com/workspace/new/')).toBeUndefined()
    expect(resourceLogic.isContainer(resource)).toBe(false)
    expect(resourceLogic.getContainerMemberCount(resource)).toBe(0)
    expect(resourceLogic.getContainerMembers(resource)).toEqual(members)
  })

  it('fetches resource content with its metadata', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async (method: string, uri: string) => {
        if (method === 'GET' && uri === subjectUri) {
          return {
            ok: true,
            headers: new Headers({
              'content-type': 'text/turtle; charset=utf-8',
              'wac-allow': 'user="read write", public="read"',
              etag: '"abc"'
            }),
            responseText: '<> a <#Thing>.'
          }
        }

        throw new Error(`unexpected request: ${method} ${uri}`)
      }
    })

    await expect(resourceLogic.fetchContentAndMetadata(sym(subjectUri))).resolves.toEqual({
      content: '<> a <#Thing>.',
      metadata: {
        contentType: 'text/turtle',
        access: { canEdit: true, canManageAccess: false, isPublic: true, isPublicKnown: true },
        aclUri: undefined,
        eTag: '"abc"',
        modified: '2026-08-10T00:00:00Z'
      }
    })
    expect(store.fetcher.webOperation).toHaveBeenCalledWith('GET', subjectUri)
  })

  it('rejects content responses without text', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const { resourceLogic } = buildResourceLogic({
      webOperation: async () => ({
        ok: true,
        headers: new Headers({ 'content-type': 'text/turtle' })
      })
    })

    await expect(resourceLogic.fetchContentAndMetadata(sym(subjectUri)))
      .rejects.toThrow('Error reading file: No text in response object')
  })

  it('rejects content responses without a content type', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const { resourceLogic } = buildResourceLogic({
      webOperation: async () => ({
        ok: true,
        headers: new Headers(),
        responseText: 'content'
      })
    })

    await expect(resourceLogic.fetchContentAndMetadata(sym(subjectUri)))
      .rejects.toThrow('Error reading file: No content-type available')
  })

  it('recognizes hidden Solid resource files', () => {
    const { resourceLogic } = buildResourceLogic()

    expect(resourceLogic.isHiddenFile(sym('https://example.com/workspace/.private'))).toBe(true)
    expect(resourceLogic.isHiddenFile(sym('https://example.com/workspace/file.acl'))).toBe(true)
    expect(resourceLogic.isHiddenFile(sym('https://example.com/workspace/file.meta'))).toBe(true)
    expect(resourceLogic.isHiddenFile(sym('https://example.com/workspace/file~'))).toBe(true)
    expect(resourceLogic.isHiddenFile(sym('https://example.com/workspace/file.ttl'))).toBe(false)
  })

  it('recognizes media from RDF types and cached content-type headers without fetching', () => {
    const { resourceLogic, store } = buildResourceLogic()
    const image = sym('https://example.com/workspace/image.png')
    const audio = sym('https://example.com/workspace/audio.mp3')
    const video = sym('https://example.com/workspace/video.mp4')

    store.fetcher.getHeader.mockImplementation((resource: any) => {
      if (resource.uri === image.uri) return ['image/png; charset=binary']
      if (resource.uri === audio.uri) return ['audio/mpeg']
      return []
    })

    expect(resourceLogic.isImage(image)).toBe(true)
    expect(resourceLogic.isAudio(audio)).toBe(true)
    expect(resourceLogic.isVideo(video)).toBe(false)
    expect(store.fetcher.webOperation).not.toHaveBeenCalled()
  })

  it('recognizes RDF media types when no content-type header is cached', () => {
    const { resourceLogic, store } = buildResourceLogic()
    const image = sym('https://example.com/workspace/image')
    store.findTypeURIs.mockReturnValue({
      'http://purl.org/dc/dcmitype/Image': true
    })

    expect(resourceLogic.isImage(image)).toBe(true)
    expect(store.fetcher.webOperation).not.toHaveBeenCalled()
  })

  it('builds index resources consistently for containers with or without a trailing slash', () => {
    const { resourceLogic } = buildResourceLogic()

    expect(resourceLogic.getContainerIndexThing(sym('https://example.com/workspace')).uri)
      .toBe('https://example.com/workspace/index.ttl#this')
    expect(resourceLogic.getContainerIndexThing(sym('https://example.com/workspace/')).uri)
      .toBe('https://example.com/workspace/index.ttl#this')
  })

  it('checks the container index and storage-root triples in the store', () => {
    const { resourceLogic, store } = buildResourceLogic()
    store.holds
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)

    const container = sym('https://example.com/workspace/')
    const storageRoot = sym('https://example.com/')

    expect(resourceLogic.containerHasIndexDocument(container)).toBe(true)
    expect(resourceLogic.isStorageRoot(storageRoot)).toBe(true)
    expect(store.holds).toHaveBeenNthCalledWith(
      1,
      container,
      expect.anything(),
      sym('https://example.com/workspace/index.ttl#this').doc()
    )
    expect(store.holds).toHaveBeenNthCalledWith(
      2,
      storageRoot,
      expect.anything(),
      expect.anything()
    )
  })

  it('recognizes storage roots from type triples in any graph', () => {
    const { resourceLogic, store } = buildResourceLogic()
    const storageRoot = sym('https://example.com/')

    store.holds.mockImplementation((subject, predicate, object, graph) =>
      subject.sameTerm(storageRoot) &&
      predicate.value === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' &&
      object.value === 'http://www.w3.org/ns/pim/space#Storage' &&
      graph === undefined
    )

    expect(resourceLogic.isStorageRoot(storageRoot)).toBe(true)
    expect(store.holds).toHaveBeenCalledWith(
      storageRoot,
      expect.anything(),
      expect.anything()
    )
  })

  it('returns resource metadata even when delete access probing fails for the container', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const containerUri = 'https://example.com/workspace/'

    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async (method: string, uri: string) => {
        if (method === 'HEAD' && uri === subjectUri) {
          return new Response('', {
            status: 200,
            headers: {
              'content-type': 'text/turtle',
              'wac-allow': 'user="read write", public="read"',
              etag: '"abc"'
            }
          })
        }

        if (method === 'HEAD' && uri === containerUri) {
          throw new Error('container head failed')
        }

        throw new Error(`unexpected request: ${method} ${uri}`)
      }
    })

    const metadata = await resourceLogic.fetchMetadataWithDelete(sym(subjectUri))

    expect(metadata.access).toEqual({
      canEdit: true,
      canManageAccess: false,
      isPublic: true,
      isPublicKnown: true,
      canDelete: false
    })
    expect(metadata.contentType).toBe('text/turtle')
    expect(store.fetcher.webOperation).toHaveBeenCalledWith('HEAD', subjectUri)
    expect(store.fetcher.webOperation).toHaveBeenCalledWith('HEAD', containerUri)
  })

  it('does not report delete access for a storage root even when its parent is writable', async () => {
    const root = sym('https://example.com/alice/')
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async () => new Response('', {
        status: 200,
        headers: { 'wac-allow': 'user="read write"' }
      })
    })
    store.holds.mockImplementation((subject, predicate, object) =>
      subject.sameTerm(root) &&
      predicate.value === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' &&
      object.value === 'http://www.w3.org/ns/pim/space#Storage'
    )

    const metadata = await resourceLogic.fetchMetadataWithDelete(root)

    expect(store.fetcher.load).toHaveBeenCalledWith(root)
    expect(metadata.access.canDelete).toBe(false)
  })

  it('does not report delete access for protected pod resources', async () => {
    const resource = sym('https://example.com/settings/privateTypeIndex.ttl')
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async () => new Response('', {
        status: 200,
        headers: { 'wac-allow': 'user="read write"' }
      })
    })

    const metadata = await resourceLogic.fetchMetadataWithDelete(resource)

    expect(metadata.access.canDelete).toBe(false)
    expect(store.fetcher.webOperation).toHaveBeenCalledTimes(1)
  })

  it('does not report delete access for protected paths below a path-based pod root', async () => {
    const storageRoot = sym('https://example.com/alice/')
    const resource = sym('https://example.com/alice/settings/privateTypeIndex.ttl')
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async () => new Response('', {
        status: 200,
        headers: { 'wac-allow': 'user="read write"' }
      })
    })
    store.each.mockReturnValue([storageRoot])

    const metadata = await resourceLogic.fetchMetadataWithDelete(resource)

    expect(metadata.access.canDelete).toBe(false)
    expect(store.fetcher.webOperation).toHaveBeenCalledTimes(1)
  })

  it('checks a non-empty folder parent rather than its child for delete access', async () => {
    const folder = sym('https://example.com/alice/folder/')
    const child = sym('https://example.com/alice/folder/child.ttl')
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async (_method, uri) => new Response('', {
        status: 200,
        headers: { 'wac-allow': uri === 'https://example.com/alice/' ? 'user="read write"' : 'user="read"' }
      })
    })
    store.any.mockImplementation((_subject, predicate) =>
      predicate.value === 'http://www.w3.org/ns/ldp#contains' ? child : undefined
    )

    const metadata = await resourceLogic.fetchMetadataWithDelete(folder)

    expect(metadata.access.canDelete).toBe(true)
    expect(store.fetcher.webOperation).toHaveBeenCalledWith('HEAD', 'https://example.com/alice/')
    expect(store.fetcher.webOperation).not.toHaveBeenCalledWith('HEAD', child.uri)
  })

  it('does not report delete access when a container cannot be verified', async () => {
    const folder = sym('https://example.com/alice/folder/')
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async () => new Response('', {
        status: 200,
        headers: { 'wac-allow': 'user="read write"' }
      })
    })
    store.fetcher.load.mockRejectedValue(new Error('Load failed'))

    const metadata = await resourceLogic.fetchMetadataWithDelete(folder)

    expect(metadata.access.canEdit).toBe(true)
    expect(metadata.access.canDelete).toBe(false)
  })

  it('reads access headers even when HEAD omits content-type', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'

    const { resourceLogic } = buildResourceLogic({
      webOperation: async (method: string, uri: string) => {
        if (method === 'HEAD' && uri === subjectUri) {
          return {
            ok: true,
            headers: new Headers({
              'wac-allow': 'user="read write", public="read"',
              etag: '"abc"'
            })
          }
        }

        throw new Error(`unexpected request: ${method} ${uri}`)
      }
    })

    const metadata = await resourceLogic.fetchMetadataWithDelete(sym(subjectUri))

    expect(metadata.access).toEqual({
      canEdit: true,
      canManageAccess: false,
      isPublic: true,
      isPublicKnown: true,
      canDelete: false
    })
    expect(metadata.contentType).toBeUndefined()
    expect(metadata.eTag).toBe('"abc"')
  })

  it('fills each missing metadata header from stored response metadata', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const responseNode = sym('https://example.com/workspace/doc.ttl#response')
    const requestNode = sym('https://example.com/request')
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async () => ({
        ok: true,
        headers: new Headers({
          'wac-allow': 'user="read write"',
          etag: '"abc"'
        })
      })
    })
    store.each.mockReturnValue([requestNode])
    store.any.mockImplementation((subject: any, predicate: any) => (
      subject === requestNode && predicate.value.endsWith('#response')
        ? responseNode
        : undefined
    ))
    store.anyValue.mockImplementation((subject: any, predicate: any) => (
      subject === responseNode && predicate.value.endsWith('content-type')
        ? 'text/turtle'
        : undefined
    ))

    const metadata = await resourceLogic.fetchMetadata(sym(subjectUri))

    expect(metadata.contentType).toBe('text/turtle')
    expect(metadata.access.canEdit).toBe(true)
    expect(metadata.eTag).toBe('"abc"')
  })

  it('does not restore stale public access from stored metadata', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const responseNode = sym('https://example.com/workspace/doc.ttl#response')
    const requestNode = sym('https://example.com/request')
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async () => ({
        ok: true,
        headers: new Headers({
          'wac-allow': 'user="read"',
          etag: '"current"'
        })
      })
    })
    store.each.mockReturnValue([requestNode])
    store.any.mockImplementation((subject: any, predicate: any) => (
      subject === requestNode && predicate.value.endsWith('#response')
        ? responseNode
        : undefined
    ))
    store.anyValue.mockImplementation((subject: any, predicate: any) => {
      if (subject !== responseNode) return undefined
      if (predicate.value.endsWith('content-type')) return 'text/turtle'
      if (predicate.value.endsWith('wac-allow')) return 'public="read"'
      return undefined
    })

    const metadata = await resourceLogic.fetchMetadata(sym(subjectUri))

    expect(metadata.contentType).toBe('text/turtle')
    expect(metadata.access).toEqual({
      canEdit: false,
      canManageAccess: false,
      isPublic: false,
      isPublicKnown: true
    })
    expect(metadata.eTag).toBe('"current"')
  })

  it('prefers Last-Modified response metadata over stored RDF metadata', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const { resourceLogic } = buildResourceLogic({
      webOperation: async () => ({
        ok: true,
        headers: new Headers({
          'last-modified': 'Wed, 17 Dec 2026 12:00:00 GMT'
        })
      })
    })

    const metadata = await resourceLogic.fetchMetadata(sym(subjectUri))

    expect(metadata.modified).toBe('Wed, 17 Dec 2026 12:00:00 GMT')
  })

  it('returns unknown public access when the metadata request fails', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const { resourceLogic } = buildResourceLogic({
      webOperation: async () => {
        throw new Error('HEAD failed')
      }
    })

    const metadata = await resourceLogic.fetchMetadataWithDelete(sym(subjectUri))

    expect(metadata.access).toEqual({
      canEdit: false,
      canManageAccess: false,
      isPublic: false,
      isPublicKnown: false,
      canDelete: false
    })
    expect(metadata.error).toEqual({
      kind: 'network',
      message: 'HEAD failed'
    })
  })

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not-found'],
    [500, 'server']
  ] as const)('preserves HTTP metadata failure status %s as %s', async (status, kind) => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const { resourceLogic } = buildResourceLogic({
      webOperation: async () => {
        const error = new Error(`Web error: ${status}`)
        Object.assign(error, { response: { status } })
        throw error
      }
    })

    const metadata = await resourceLogic.fetchMetadataWithDelete(sym(subjectUri))

    expect(metadata.error).toEqual({
      kind,
      message: `Web error: ${status}`,
      status
    })
  })

  it('fetches metadata through the guarded HEAD request', async () => {
    const subjectUri = 'https://example.com/workspace/doc.ttl'
    const { resourceLogic, store } = buildResourceLogic({
      webOperation: async (method: string, uri: string) => {
        if (method === 'HEAD' && uri === subjectUri) {
          return new Response('', {
            status: 200,
            headers: {
              'content-type': 'text/turtle',
              'wac-allow': 'user="read write"',
              etag: '"abc"'
            }
          })
        }

        throw new Error(`unexpected request: ${method} ${uri}`)
      }
    })

    await expect(resourceLogic.fetchMetadata(sym(subjectUri))).resolves.toMatchObject({
      contentType: 'text/turtle',
      access: { canEdit: true, isPublic: false },
      eTag: '"abc"'
    })
    expect(store.fetcher.webOperation).toHaveBeenCalledWith('HEAD', subjectUri)
  })

  it('recursively deletes containers and tolerates not found resource deletes', async () => {
    const rootUri = 'https://example.com/workspace/container/'
    const childUri = 'https://example.com/workspace/container/item.ttl'
    const rootNode = sym(rootUri)
    const childNode = sym(childUri)

    const { resourceLogic, store, typeIndexLogic } = buildResourceLogic({
      isContainer: (resource: any) => resource?.value === rootUri,
      getContainerMembers: async (resource: any) => resource?.value === rootUri ? [childUri] : [],
      findAclDocUrl: async (resource: any) => `${resource.value}.acl`,
      webOperation: async () => {
        throw new Error('unexpected webOperation')
      }
    })

    store.fetcher._fetch.mockImplementation(async (...args: any[]) => {
      const [uri, options] = args as [string, { method?: string }]

      if (options.method === 'DELETE' && uri.endsWith('.acl')) {
        return new Response('', { status: 200 })
      }

      if (options.method === 'DELETE' && uri === childUri) {
        throw { status: 404 }
      }

      if (options.method === 'DELETE' && uri === rootUri) {
        return new Response('', { status: 200 })
      }

      throw new Error(`unexpected delete: ${options.method} ${uri}`)
    })

    await expect(resourceLogic.recursiveDelete(rootNode as any)).resolves.toMatchObject({ ok: true })

    expect(store.fetcher._fetch).toHaveBeenCalledWith(childUri, { method: 'DELETE' })
    expect(store.fetcher._fetch).toHaveBeenCalledWith(rootUri, { method: 'DELETE' })
    expect(typeIndexLogic.deleteTypeIndexRegistrationForResource).toHaveBeenCalledTimes(0)
    expect(store.removeDocument).toHaveBeenCalledWith(childNode)
    expect(store.removeDocument).toHaveBeenCalledWith(rootNode)
  })

  it('deletes container members sequentially and avoids recursive cycles', async () => {
    const rootUri = 'https://example.com/workspace/container/'
    const firstChildUri = `${rootUri}first.ttl`
    const secondChildUri = `${rootUri}second.ttl`
    const deletedUris: string[] = []
    let activeDeletes = 0
    let maximumActiveDeletes = 0
    const { resourceLogic, store } = buildResourceLogic({
      isContainer: (resource: any) => resource?.value === rootUri,
      getContainerMembers: async (resource: any) =>
        resource?.value === rootUri ? [firstChildUri, secondChildUri, rootUri] : []
    })
    store.fetcher._fetch.mockImplementation(async (uri: string) => {
      activeDeletes += 1
      maximumActiveDeletes = Math.max(maximumActiveDeletes, activeDeletes)
      await new Promise(resolve => setTimeout(resolve, 0))
      deletedUris.push(uri)
      activeDeletes -= 1
      return new Response('', { status: 200 })
    })

    await resourceLogic.recursiveDelete(sym(rootUri))

    expect(maximumActiveDeletes).toBe(1)
    expect(deletedUris).toEqual([firstChildUri, secondChildUri, rootUri])
  })

  it('throws when DELETE resolves to a failed response and does not mutate the store', async () => {
    const resourceUri = 'https://example.com/workspace/doc.ttl'
    const resourceNode = sym(resourceUri)
    const { resourceLogic, store, typeIndexLogic } = buildResourceLogic({
      webOperation: async () => ({ ok: true, headers: new Headers({ 'content-type': 'text/turtle' }), responseText: 'ok' })
    })

    store.fetcher._fetch.mockResolvedValue(new Response('', { status: 403 }))

    await expect(resourceLogic.recursiveDelete(resourceNode as any)).rejects.toThrow('HTTP error on DELETE! Status: 403')
    expect(store.removeDocument).not.toHaveBeenCalled()
    expect(store.removeMatches).not.toHaveBeenCalled()
    expect(store.fetcher.unload).not.toHaveBeenCalled()
    expect(typeIndexLogic.deleteTypeIndexRegistrationForResource).not.toHaveBeenCalled()
  })

  it('deletes type-index registrations when requested', async () => {
    const resourceUri = 'https://example.com/workspace/doc.ttl'
    const userNode = sym('https://example.com/profile/card#me')
    const { resourceLogic, store, typeIndexLogic } = buildResourceLogic({
      webOperation: async () => ({ ok: true, headers: new Headers({ 'content-type': 'text/turtle' }), responseText: 'ok' })
    })

    store.fetcher._fetch.mockResolvedValue(new Response('', { status: 200 }))

    await expect(resourceLogic.deleteResourceAndTypeIndexIfExists(sym(resourceUri), userNode)).resolves.toBeUndefined()
    expect(typeIndexLogic.deleteTypeIndexRegistrationForResource).toHaveBeenCalledWith(sym(resourceUri), userNode)
    expect(store.fetcher._fetch).toHaveBeenCalledWith(resourceUri, { method: 'DELETE' })
  })

  it('prepares an uncached request for resource refreshes', async () => {
    const { resourceLogic, store } = buildResourceLogic()
    const uri = 'https://example.com/workspace/doc.ttl#subject'

    await expect(resourceLogic.refreshResource(uri)).resolves.toEqual({
      added: expect.any(Array),
      removed: expect.any(Array),
      deleted: false
    })

    expect(store.updater.requestDownstreamAction).toHaveBeenCalledWith(
      sym(uri).doc(),
      expect.any(Function)
    )
    expect(store.fetcher.initFetchOptions).toHaveBeenCalledWith(sym(uri).doc().uri, {
      force: true,
      noMeta: true,
      clearPreviousData: false
    })
    expect(store.fetcher._fetch).toHaveBeenCalledOnce()
  })

  it.each(['network', 'http', 'body', 'parse'])('retains existing RDF after a %s refresh failure', async failure => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const original = store.statementsMatching(undefined, undefined, undefined, document)[0]
    const otherDocument = sym('https://example.com/other.ttl')
    store.add(otherDocument, predicate, 'unrelated', otherDocument)
    const fetch = vi.fn<Fetcher['_fetch']>()
    if (failure === 'network') {
      fetch.mockRejectedValue(new Error('network failed'))
    } else if (failure === 'http') {
      fetch.mockResolvedValue(new Response('unavailable', { status: 503 }))
    } else if (failure === 'body') {
      fetch.mockResolvedValue(new Response(new ReadableStream({
        start: controller => controller.error(new Error('body read failed'))
      }), { headers: { 'content-type': 'text/turtle' } }))
    } else {
      fetch.mockResolvedValue(new Response(
        '<https://example.com/doc.ttl> <https://example.com/value> "partial" .\n@prefix broken',
        { headers: { 'content-type': 'text/turtle' } }
      ))
    }
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    await expect(resourceLogic.refreshResource(document.uri)).rejects.toThrow()

    expect(store.statementsMatching(undefined, undefined, undefined, document)).toEqual([original])
    expect(store.holds(otherDocument, predicate, 'unrelated', otherDocument)).toBe(true)
  })

  it('replaces previous document content after a successful refresh', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const otherDocument = sym('https://example.com/other.ttl')
    store.add(otherDocument, predicate, 'unrelated', otherDocument)
    new Fetcher(store, {
      fetch: vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response(
        '<https://example.com/doc.ttl> <https://example.com/value> "refreshed" .',
        { headers: { 'content-type': 'text/turtle' } }
      ))
    })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    const changes = await resourceLogic.refreshResource(document.uri)

    expect(store.holds(document, predicate, 'refreshed', document)).toBe(true)
    expect(store.holds(document, predicate, 'original', document)).toBe(false)
    expect(store.holds(otherDocument, predicate, 'unrelated', otherDocument)).toBe(true)
    expect(changes.added).toHaveLength(1)
    expect(changes.added[0].object.value).toBe('refreshed')
    expect(changes.removed).toHaveLength(1)
    expect(changes.removed[0].object.value).toBe('original')
  })

  it.each([404, 410])('removes document statements when refresh receives a %s deletion response', async status => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const fetcher = new Fetcher(store, {
      fetch: vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response('missing', { status }))
    })
    vi.spyOn(fetcher, 'invalidateCache')
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    const changes = await resourceLogic.refreshResource(document.uri)

    expect(store.statementsMatching(undefined, undefined, undefined, document)).toHaveLength(0)
    expect(changes.added).toHaveLength(0)
    expect(changes.removed).toHaveLength(1)
    expect(changes.removed[0].object.value).toBe('original')
    expect(changes.deleted).toBe(true)
    expect(fetcher.invalidateCache).toHaveBeenCalledWith(document.uri)
  })

  it('preserves local additions made while a deleted-resource refresh is pending', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const fetch = vi.fn<Fetcher['_fetch']>()
    let finishResponse!: (response: Response) => void
    fetch.mockReturnValue(new Promise(resolve => {
      finishResponse = resolve
    }))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    const refresh = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    store.add(document, predicate, 'local', document)
    finishResponse(new Response('missing', { status: 404 }))

    const changes = await refresh

    expect(store.holds(document, predicate, 'original', document)).toBe(false)
    expect(store.holds(document, predicate, 'local', document)).toBe(true)
    expect(changes.deleted).toBe(true)
    expect(changes.removed.map(statement => statement.object.value)).toContain('original')
    expect(changes.removed.map(statement => statement.object.value)).not.toContain('local')
  })

  it('reports net changes across coalesced refresh cycles', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const fetch = vi.fn<Fetcher['_fetch']>()
    let finishFirst!: (response: Response) => void
    fetch.mockReturnValueOnce(new Promise(resolve => {
      finishFirst = resolve
    }))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    const first = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const second = resourceLogic.refreshResource(document.uri)
    finishFirst(new Response(
      `<${document.uri}> <${predicate.uri}> "temporary" .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    fetch.mockResolvedValueOnce(new Response(
      `<${document.uri}> <${predicate.uri}> "final" .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))

    const [firstChanges, secondChanges] = await Promise.all([first, second])

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(firstChanges.added.map(statement => statement.object.value)).toEqual(['final'])
    expect(firstChanges.removed.map(statement => statement.object.value)).toEqual(['original'])
    expect(secondChanges).toEqual(firstChanges)
    expect(firstChanges.added.map(statement => statement.object.value)).not.toContain('temporary')
  })

  it('preserves local additions and deletions across overlapping refreshes', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    const original = st(document, predicate, literal('original'), document)
    store.add(original.subject, original.predicate, original.object, original.graph)
    const fetch = vi.fn<Fetcher['_fetch']>()
    let finishFirst!: (response: Response) => void
    fetch.mockReturnValueOnce(new Promise(resolve => {
      finishFirst = resolve
    }))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    const first = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const localAddition = st(document, predicate, literal('local addition'), document)
    store.add(localAddition.subject, localAddition.predicate, localAddition.object, localAddition.graph)
    store.removeStatement(original)
    const second = resourceLogic.refreshResource(document.uri)
    finishFirst(new Response(
      `<${document.uri}> <${predicate.uri}> "temporary" .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    fetch.mockResolvedValueOnce(new Response(
      `<${document.uri}> <${predicate.uri}> "final" .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))

    const [firstChanges, secondChanges] = await Promise.all([first, second])

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(store.holds(localAddition.subject, localAddition.predicate, localAddition.object, localAddition.graph)).toBe(true)
    expect(store.holds(original.subject, original.predicate, original.object, original.graph)).toBe(false)
    expect(firstChanges).toEqual(secondChanges)
    expect(firstChanges.added.map(statement => statement.object.value)).toEqual([
      'local addition',
      'final'
    ])
    expect(firstChanges.removed.map(statement => statement.object.value)).toEqual(['original'])
  })

  it('rolls back RDF changes when applying the refresh diff fails', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const originalAdd = store.add.bind(store)
    vi.spyOn(store, 'add').mockImplementation((subject: any, pred?: any, object?: any, graph?: any) => {
      if (object?.value === 'refreshed') {
        throw new Error('simulated RDF add failure')
      }
      return originalAdd(subject, pred, object, graph) as any
    })
    new Fetcher(store, {
      fetch: vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response(
        `<${document.uri}> <${predicate.uri}> "refreshed" .`,
        { headers: { 'content-type': 'text/turtle' } }
      ))
    })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    await expect(resourceLogic.refreshResource(document.uri)).rejects.toThrow(
      'simulated RDF add failure'
    )

    expect(store.holds(document, predicate, 'original', document)).toBe(true)
    expect(store.holds(document, predicate, 'refreshed', document)).toBe(false)
  })

  it('resolves the RDF refresh when Fetcher metadata synchronization fails', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    const fetcher = new Fetcher(store, {
      fetch: vi.fn<Fetcher['_fetch']>()
        .mockResolvedValueOnce(new Response(
          `<${document.uri}> <${predicate.uri}> "refreshed" .`,
          { headers: { 'content-type': 'text/turtle' } }
        ))
        .mockResolvedValueOnce(new Response(
          `<${document.uri}> <${predicate.uri}> "refreshed-again" .`,
          { headers: { 'content-type': 'text/turtle' } }
        ))
    })
    vi.spyOn(fetcher, 'saveResponseMetadata').mockImplementation(() => {
      throw new Error('simulated metadata failure')
    })
    const doneFetch = vi.spyOn(fetcher, 'doneFetch')
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    const changes = await resourceLogic.refreshResource(document.uri)

    expect(changes.added).toHaveLength(1)
    expect(store.holds(document, predicate, 'refreshed', document)).toBe(true)
    expect(doneFetch).toHaveBeenCalledOnce()

    await expect(resourceLogic.refreshResource(document.uri)).resolves.toMatchObject({
      added: expect.arrayContaining([
        expect.objectContaining({ object: expect.objectContaining({ value: 'refreshed-again' }) })
      ])
    })
    expect(doneFetch).toHaveBeenCalledTimes(2)
  })

  it('distinguishes literal language and datatype changes during refresh', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, literal('hello', 'en'), document)
    const fetch = vi.fn<Fetcher['_fetch']>()
      .mockResolvedValueOnce(new Response(
        `<${document.uri}> <${predicate.uri}> "hello"@fr .`,
        { headers: { 'content-type': 'text/turtle' } }
      ))
      .mockResolvedValueOnce(new Response(
        `<${document.uri}> <${predicate.uri}> "hello"^^<http://www.w3.org/2001/XMLSchema#string> .`,
        { headers: { 'content-type': 'text/turtle' } }
      ))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    await resourceLogic.refreshResource(document.uri)

    let refreshed = store.statementsMatching(document, predicate, undefined, document)[0].object as Literal
    expect(refreshed.value).toBe('hello')
    expect(refreshed.language).toBe('fr')
    expect(refreshed.datatype.value).toBe('http://www.w3.org/1999/02/22-rdf-syntax-ns#langString')
    expect(store.statementsMatching(document, predicate, undefined, document)).toHaveLength(1)

    await resourceLogic.refreshResource(document.uri)

    refreshed = store.statementsMatching(document, predicate, undefined, document)[0].object as Literal
    expect(refreshed.value).toBe('hello')
    expect(refreshed.language).toBe('')
    expect(refreshed.datatype.value).toBe('http://www.w3.org/2001/XMLSchema#string')
  })

  it('synchronizes Fetcher cache and response metadata after a successful refresh', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    const fetch = vi.fn<Fetcher['_fetch']>()
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
      .mockResolvedValueOnce(new Response(
        '<https://example.com/doc.ttl> <https://example.com/value> "refreshed" .',
        {
          headers: {
            'accept-patch': 'application/sparql-update',
            'content-type': 'text/turtle',
            'wac-allow': 'user="read write"'
          }
        }
      ))
    new Fetcher(store, { fetch })
    const fetcher = store.fetcher!
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    await expect(fetcher.load(document)).rejects.toThrow()
    await resourceLogic.refreshResource(document.uri)

    expect(store.holds(document, predicate, 'refreshed', document)).toBe(true)
    expect(fetcher.getHeader(document, 'wac-allow')).toEqual(['user="read write"'])
    expect(fetcher.getHeader(document, 'accept-patch')).toEqual(['application/sparql-update'])
    expect(fetcher.getHeader(document, 'content-type')).toEqual(['text/turtle'])

    await fetcher.load(document)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('recomputes local changes after waiting for an upstream patch before committing', async () => {
    const store = graph() as any
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    const original = sym('https://example.com/original')
    const local = sym('https://example.com/local')
    const remote = sym('https://example.com/remote')
    store.add(document, predicate, original, document)

    let releaseCommit!: () => void
    let downstreamCalls = 0
    store.updater = {
      requestDownstreamAction: vi.fn((_document: any, action: () => void) => {
        downstreamCalls += 1
        if (downstreamCalls === 1) action()
        else releaseCommit = action
      })
    }
    const fetch = vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response(
      `<${document.uri}> <${predicate.uri}> <${remote.uri}> .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    let settled = false
    const refresh = resourceLogic.refreshResource(document.uri).then(() => {
      settled = true
    })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    await Promise.resolve()
    expect(settled).toBe(false)

    store.removeStatement(store.statementsMatching(document, predicate, original, document)[0])
    store.add(document, predicate, local, document)
    releaseCommit()
    await refresh

    expect(store.holds(document, predicate, original, document)).toBe(false)
    expect(store.holds(document, predicate, local, document)).toBe(true)
    expect(store.holds(document, predicate, remote, document)).toBe(true)
  })

  it('does not commit a refresh after the store generation is invalidated', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    const fetch = vi.fn<Fetcher['_fetch']>()
    let finishResponse!: (response: Response) => void
    fetch.mockReturnValue(new Promise(resolve => {
      finishResponse = resolve
    }))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    const refresh = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    invalidateStoreGeneration(store)
    finishResponse(new Response(
      `<${document.uri}> <${predicate.uri}> <https://example.com/stale> .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))

    await expect(refresh).rejects.toThrow('invalidated')
    expect(store.holds(document, predicate, 'https://example.com/stale', document)).toBe(false)
  })

  it('preserves local edits made while a refresh is pending', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const original = store.statementsMatching(undefined, undefined, undefined, document)[0]
    const fetch = vi.fn<Fetcher['_fetch']>()
    let finishResponse!: (response: Response) => void
    fetch.mockReturnValue(new Promise(resolve => {
      finishResponse = resolve
    }))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    const refresh = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    store.removeStatement(original)
    store.add(document, predicate, 'local', document)
    finishResponse(new Response(
      '<https://example.com/doc.ttl> <https://example.com/value> "original" .\n' +
      '<https://example.com/doc.ttl> <https://example.com/value> "refreshed" .',
      { headers: { 'content-type': 'text/turtle' } }
    ))

    await refresh

    expect(store.holds(document, predicate, 'original', document)).toBe(false)
    expect(store.holds(document, predicate, 'local', document)).toBe(true)
    expect(store.holds(document, predicate, 'refreshed', document)).toBe(true)
  })

  it('reconciles refreshed blank nodes with the live graph before merging', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const childPredicate = sym('https://example.com/child')
    const namePredicate = sym('https://example.com/name')
    const child = new BlankNode()
    store.add(document, childPredicate, child, document)
    store.add(child, namePredicate, 'old', document)
    const fetch = vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response(
      `<${document.uri}> <${childPredicate.uri}> [ <${namePredicate.uri}> "new" ] .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    const refresh = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    store.add(child, sym('https://example.com/local'), 'edit', document)
    await refresh

    const children = store.each(document, childPredicate, undefined, document)
    expect(children).toHaveLength(1)
    expect(children[0]).toBe(child)
    expect(store.holds(child, namePredicate, 'new', document)).toBe(true)
    expect(store.holds(child, sym('https://example.com/local'), 'edit', document)).toBe(true)
  })

  it('reconciles nested blank nodes and preserves modified and added data', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const childPredicate = sym('https://example.com/child')
    const nestedPredicate = sym('https://example.com/nested')
    const namePredicate = sym('https://example.com/name')
    const localPredicate = sym('https://example.com/local')
    const addedPredicate = sym('https://example.com/added')
    const removedPredicate = sym('https://example.com/removed')
    const child = new BlankNode()
    const nested = new BlankNode()
    store.add(document, childPredicate, child, document)
    store.add(child, nestedPredicate, nested, document)
    store.add(nested, namePredicate, 'old', document)
    store.add(document, removedPredicate, new BlankNode(), document)
    const fetch = vi.fn<Fetcher['_fetch']>()
    let finishResponse!: (response: Response) => void
    fetch.mockReturnValue(new Promise(resolve => {
      finishResponse = resolve
    }))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    const refresh = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    store.add(nested, localPredicate, 'edit', document)
    finishResponse(new Response(
      `<${document.uri}> <${childPredicate.uri}> [
        <${nestedPredicate.uri}> [
          <${namePredicate.uri}> "new"
        ]
      ] .
      <${document.uri}> <${addedPredicate.uri}> [
        <${namePredicate.uri}> "added"
      ] .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    await refresh

    const refreshedChild = store.each(document, childPredicate, undefined, document)[0]
    const refreshedNested = store.each(refreshedChild as BlankNode, nestedPredicate, undefined, document)[0]
    expect(refreshedChild).toBe(child)
    expect(refreshedNested).toBe(nested)
    expect(store.holds(nested, namePredicate, 'new', document)).toBe(true)
    expect(store.holds(nested, localPredicate, 'edit', document)).toBe(true)
    expect(store.any(document, addedPredicate)).toBeDefined()
    expect(store.any(document, removedPredicate)).toBeNull()
  })

  it('rejects ambiguous identical blank-node structures', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const childPredicate = sym('https://example.com/child')
    const namePredicate = sym('https://example.com/name')
    store.add(document, childPredicate, new BlankNode(), document)
    store.add(document, childPredicate, new BlankNode(), document)
    store.statementsMatching(document, childPredicate, undefined, document)
      .forEach(statement => store.add(statement.object as BlankNode, namePredicate, 'same', document))
    const fetch = vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response(
      `<${document.uri}> <${childPredicate.uri}> [
        <${namePredicate.uri}> "same"
      ], [
        <${namePredicate.uri}> "same"
      ] .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    await expect(resourceLogic.refreshResource(document.uri)).rejects.toThrow(
      'could not safely reconcile blank nodes'
    )
  })

  it('uses the documented structural heuristic for an identical replacement node', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const childPredicate = sym('https://example.com/child')
    const namePredicate = sym('https://example.com/name')
    const originalChild = new BlankNode()
    store.add(document, childPredicate, originalChild, document)
    store.add(originalChild, namePredicate, 'same', document)
    const fetch = vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response(
      `<${document.uri}> <${childPredicate.uri}> [
        <${namePredicate.uri}> "same"
      ] .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    await resourceLogic.refreshResource(document.uri)

    const children = store.each(document, childPredicate, undefined, document)
    expect(children).toHaveLength(1)
    expect(children[0]).toBe(originalChild)
  })

  it('reconciles cyclic blank-node relationships without unbounded recursion', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const rootPredicate = sym('https://example.com/root')
    const nextPredicate = sym('https://example.com/next')
    const originalRoot = new BlankNode()
    const originalNext = new BlankNode()
    store.add(document, rootPredicate, originalRoot, document)
    store.add(originalRoot, nextPredicate, originalNext, document)
    store.add(originalNext, nextPredicate, originalRoot, document)
    const fetch = vi.fn<Fetcher['_fetch']>().mockResolvedValue(new Response(
      `<${document.uri}> <${rootPredicate.uri}> _:refreshedRoot .
      _:refreshedRoot <${nextPredicate.uri}> _:refreshedNext .
      _:refreshedNext <${nextPredicate.uri}> _:refreshedRoot .`,
      { headers: { 'content-type': 'text/turtle' } }
    ))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic)

    await resourceLogic.refreshResource(document.uri)

    const refreshedRoot = store.each(document, rootPredicate, undefined, document)[0]
    const refreshedNext = store.each(refreshedRoot as BlankNode, nextPredicate, undefined, document)[0]
    expect(refreshedRoot).toBe(originalRoot)
    expect(refreshedNext).toBe(originalNext)
    expect(store.each(refreshedNext as BlankNode, nextPredicate, undefined, document)[0])
      .toBe(originalRoot)
  })

  it('keeps local edits when a refresh fails after the edits are made', async () => {
    const store = graph()
    const document = sym('https://example.com/doc.ttl')
    const predicate = sym('https://example.com/value')
    store.add(document, predicate, 'original', document)
    const original = store.statementsMatching(undefined, undefined, undefined, document)[0]
    const fetch = vi.fn<Fetcher['_fetch']>()
    let finishResponse!: (response: Response) => void
    fetch.mockReturnValue(new Promise(resolve => {
      finishResponse = resolve
    }))
    new Fetcher(store, { fetch })
    const resourceLogic = createResourceLogic(store, {} as AclLogic, {}, {} as TypeIndexLogic, {
      discoverNotificationChannels: vi.fn(),
      subscribeToUpdates: vi.fn(),
      subscribeToStreamingUpdates: vi.fn(),
      subscribeToWebSocketUpdates: vi.fn()
    })

    const refresh = resourceLogic.refreshResource(document.uri)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    store.removeStatement(original)
    store.add(document, predicate, 'local', document)
    finishResponse(new Response(
      '<https://example.com/doc.ttl> <https://example.com/value> "partial" .\n@prefix broken',
      { headers: { 'content-type': 'text/turtle' } }
    ))

    await expect(refresh).rejects.toThrow()

    expect(store.holds(document, predicate, 'original', document)).toBe(false)
    expect(store.holds(document, predicate, 'local', document)).toBe(true)
  })

  it('fails explicitly when notification support is unavailable', async () => {
    const store = graph()
    const resourceLogic = createResourceLogic(
      store,
      {} as AclLogic,
      {},
      {} as TypeIndexLogic
    )

    await expect(
      resourceLogic.subscribeToResource('https://example.com/doc.ttl')
    ).rejects.toThrow('require notification support')
  })

  it('coalesces simultaneous notifications into one refresh', async () => {
    let handlers: NotificationHandlers | undefined
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, callbacks: NotificationHandlers) => {
        handlers = callbacks
        return { close: vi.fn() }
      })
    }
    const { resourceLogic, store } = buildResourceLogic({ notification })
    const onRefresh = vi.fn()
    const subscription = await resourceLogic.subscribeToResource('https://example.com/doc.ttl', {
      onRefresh
    })

    handlers?.onChange()
    handlers?.onChange()
    handlers?.onChange()
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledOnce())

    expect(store.fetcher._fetch).toHaveBeenCalledOnce()
    expect(onRefresh).toHaveBeenCalledWith({
      added: expect.any(Array),
      removed: expect.any(Array),
      deleted: false
    })
    subscription?.close()
  })

  it('coalesces two consumers refreshing subjects in the same document', async () => {
    const { resourceLogic, store } = buildResourceLogic()
    let finishLoad!: () => void
    const turtleResponse = () => new Response('', {
      headers: { 'content-type': 'text/turtle' }
    })
    store.fetcher._fetch.mockImplementationOnce(() => new Promise(resolve => {
      finishLoad = () => resolve(turtleResponse())
    }))
    store.fetcher._fetch.mockImplementation(async () => turtleResponse())

    const first = resourceLogic.refreshResource('https://example.com/doc.ttl#first')
    const second = resourceLogic.refreshResource('https://example.com/doc.ttl#second')
    await vi.waitFor(() => expect(store.fetcher._fetch).toHaveBeenCalledOnce())
    await new Promise(resolve => setTimeout(resolve, 0))
    // The second consumer must not start a concurrent fetch for the same document.
    expect(store.fetcher._fetch).toHaveBeenCalledOnce()
    finishLoad()
    const [firstChanges, secondChanges] = await Promise.all([first, second])

    // The request that arrived mid-refresh marks it dirty, so one follow-up pass
    // runs; both consumers share a single pending refresh and its result.
    expect(store.fetcher._fetch).toHaveBeenCalledTimes(2)
    expect(secondChanges).toBe(firstChanges)
  })

  it('refreshes on notifications, reports refresh failures, and closes the transport', async () => {
    let notificationHandlers: {
      onChange: () => void
      onError: (error: Error) => void
      onStateChange: (state: string) => void
    } | undefined
    const close = vi.fn()
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: typeof notificationHandlers) => {
        notificationHandlers = handlers
        return { close }
      })
    }
    const onRefresh = vi.fn()
    const onError = vi.fn()
    const { resourceLogic, store } = buildResourceLogic({ notification })
    const subscription = await resourceLogic.subscribeToResource(
      'https://example.com/workspace/doc.ttl',
      { onRefresh, onError }
    )

    notificationHandlers?.onChange()
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledOnce())
    expect(store.fetcher._fetch).toHaveBeenCalledOnce()

    store.fetcher._fetch.mockRejectedValueOnce(new Error('reload failed'))
    notificationHandlers?.onChange()
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(new Error('reload failed')))
    expect(onRefresh).toHaveBeenCalledOnce()

    notificationHandlers?.onChange()
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2))
    expect(store.fetcher._fetch).toHaveBeenCalledTimes(3)
    expect(onError).toHaveBeenCalledOnce()

    subscription?.close()
    expect(close).toHaveBeenCalledOnce()
  })

  it('coalesces overlapping notifications and performs a follow-up refresh', async () => {
    let notificationHandlers: { onChange: () => void } | undefined
    const pendingFetches: Array<() => void> = []
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: typeof notificationHandlers) => {
        notificationHandlers = handlers
        return { close: vi.fn() }
      })
    }
    const onRefresh = vi.fn()
    const { resourceLogic, store } = buildResourceLogic({ notification })
    store.fetcher._fetch.mockImplementation(() => new Promise(resolve => {
      pendingFetches.push(() => resolve(new Response('', {
        headers: { 'content-type': 'text/turtle' }
      })))
    }))
    await resourceLogic.subscribeToResource(
      'https://example.com/workspace/doc.ttl',
      { onRefresh }
    )

    notificationHandlers?.onChange()
    await vi.waitFor(() => expect(store.fetcher._fetch).toHaveBeenCalledOnce())
    notificationHandlers?.onChange()
    expect(store.fetcher._fetch).toHaveBeenCalledOnce()

    pendingFetches[0]()
    await vi.waitFor(() => expect(store.fetcher._fetch).toHaveBeenCalledTimes(2))
    pendingFetches[1]()
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2))
  })

  it('reports a failed refresh and preserves a notification received during it', async () => {
    let notificationHandlers: { onChange: () => void } | undefined
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: typeof notificationHandlers) => {
        notificationHandlers = handlers
        return { close: vi.fn() }
      })
    }
    const onRefresh = vi.fn()
    const onError = vi.fn()
    const { resourceLogic, store } = buildResourceLogic({ notification })
    store.fetcher._fetch
      .mockRejectedValueOnce(new Error('temporary reload failure'))
      .mockResolvedValueOnce(new Response('', {
        headers: { 'content-type': 'text/turtle' }
      }))
    await resourceLogic.subscribeToResource(
      'https://example.com/workspace/doc.ttl',
      { onRefresh, onError }
    )

    notificationHandlers?.onChange()
    await vi.waitFor(() => expect(store.fetcher._fetch).toHaveBeenCalledOnce())
    notificationHandlers?.onChange()

    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(
      new Error('temporary reload failure')
    ))
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledOnce())

    expect(store.fetcher._fetch).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledOnce()
  })

  it('does not call onRefresh when a subscription closes during refresh', async () => {
    let notificationHandlers: NotificationHandlers | undefined
    let finishFetch!: (response: Response) => void
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: NotificationHandlers) => {
        notificationHandlers = handlers
        return { close: vi.fn() }
      })
    }
    const onRefresh = vi.fn()
    const { resourceLogic, store } = buildResourceLogic({ notification })
    const subscription = await resourceLogic.subscribeToResource(
      'https://example.com/doc.ttl',
      { onRefresh }
    )
    store.fetcher._fetch.mockReturnValue(new Promise(resolve => {
      finishFetch = resolve
    }))

    notificationHandlers?.onChange()
    await vi.waitFor(() => expect(store.fetcher._fetch).toHaveBeenCalledOnce())
    subscription?.close()
    finishFetch(new Response('', { headers: { 'content-type': 'text/turtle' } }))
    await Promise.resolve()
    await Promise.resolve()

    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('coalesces simultaneous subscriptions for the same document into one fetch', async () => {
    const notificationHandlers: NotificationHandlers[] = []
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: NotificationHandlers) => {
        notificationHandlers.push(handlers)
        return { close: vi.fn() }
      })
    }
    const onRefresh = vi.fn()
    const { resourceLogic, store } = buildResourceLogic({ notification })
    const first = await resourceLogic.subscribeToResource('https://example.com/doc.ttl', { onRefresh })
    const second = await resourceLogic.subscribeToResource('https://example.com/doc.ttl', { onRefresh })

    notificationHandlers.forEach(handlers => handlers.onChange())
    await vi.waitFor(() => expect(store.fetcher._fetch).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2))

    expect(store.fetcher._fetch).toHaveBeenCalledOnce()
    first?.close()
    second?.close()
  })

  it('isolates throwing refresh callbacks between subscribers', async () => {
    const notificationHandlers: NotificationHandlers[] = []
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: NotificationHandlers) => {
        notificationHandlers.push(handlers)
        return { close: vi.fn() }
      })
    }
    const firstOnRefresh = vi.fn(() => {
      throw new Error('first callback failed')
    })
    const secondOnRefresh = vi.fn()
    const { resourceLogic } = buildResourceLogic({ notification })
    const first = await resourceLogic.subscribeToResource(
      'https://example.com/doc.ttl',
      { onRefresh: firstOnRefresh }
    )
    const second = await resourceLogic.subscribeToResource(
      'https://example.com/doc.ttl',
      { onRefresh: secondOnRefresh }
    )

    notificationHandlers.forEach(handlers => handlers.onChange())
    await vi.waitFor(() => expect(secondOnRefresh).toHaveBeenCalledOnce())

    expect(firstOnRefresh).toHaveBeenCalledOnce()
    expect(secondOnRefresh).toHaveBeenCalledOnce()
    first?.close()
    second?.close()
  })

  it('isolates throwing refresh error callbacks between subscribers', async () => {
    const notificationHandlers: NotificationHandlers[] = []
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: NotificationHandlers) => {
        notificationHandlers.push(handlers)
        return { close: vi.fn() }
      })
    }
    const firstOnError = vi.fn(() => {
      throw new Error('first error callback failed')
    })
    const secondOnError = vi.fn()
    const { resourceLogic, store } = buildResourceLogic({ notification })
    store.fetcher._fetch.mockRejectedValueOnce(new Error('refresh failed'))
    const first = await resourceLogic.subscribeToResource(
      'https://example.com/doc.ttl',
      { onError: firstOnError }
    )
    const second = await resourceLogic.subscribeToResource(
      'https://example.com/doc.ttl',
      { onError: secondOnError }
    )

    notificationHandlers.forEach(handlers => handlers.onChange())
    await vi.waitFor(() => expect(secondOnError).toHaveBeenCalledOnce())

    expect(firstOnError).toHaveBeenCalledOnce()
    expect(secondOnError).toHaveBeenCalledOnce()
    first?.close()
    second?.close()
  })

  it('isolates throwing transport error and state callbacks', async () => {
    let notificationHandlers: NotificationHandlers | undefined
    const notification = {
      subscribeToUpdates: vi.fn(async (_uri: string, handlers: NotificationHandlers) => {
        notificationHandlers = handlers
        return { close: vi.fn() }
      })
    }
    const onError = vi.fn(() => {
      throw new Error('transport error callback failed')
    })
    const onStateChange = vi.fn(() => {
      throw new Error('state callback failed')
    })
    const { resourceLogic } = buildResourceLogic({ notification })
    const subscription = await resourceLogic.subscribeToResource(
      'https://example.com/doc.ttl',
      { onError, onStateChange }
    )

    expect(() => notificationHandlers?.onError(new Error('transport failed'))).not.toThrow()
    expect(() => notificationHandlers?.onStateChange?.('connected')).not.toThrow()
    expect(onError).toHaveBeenCalledOnce()
    expect(onStateChange).toHaveBeenCalledWith('connected')
    subscription?.close()
  })

  it('closes a transport created after setup was aborted and ignores late callbacks', async () => {
    const controller = new AbortController()
    let resolveSubscription!: (subscription: { close: () => void }) => void
    let notificationHandlers: NotificationHandlers | undefined
    const notification = {
      subscribeToUpdates: vi.fn((_uri: string, handlers: NotificationHandlers) => {
        notificationHandlers = handlers
        return new Promise(resolve => { resolveSubscription = resolve })
      })
    }
    const { resourceLogic, store } = buildResourceLogic({ notification })
    const onRefresh = vi.fn()
    const onError = vi.fn()
    const onStateChange = vi.fn()
    const result = resourceLogic.subscribeToResource('https://example.com/doc.ttl', {
      signal: controller.signal, onRefresh, onError, onStateChange
    })

    controller.abort()
    notificationHandlers?.onChange()
    notificationHandlers?.onError(new Error('late error'))
    notificationHandlers?.onStateChange?.('connected')
    const close = vi.fn()
    resolveSubscription({ close })

    await expect(result).resolves.toBeNull()
    expect(close).toHaveBeenCalledOnce()
    expect(store.fetcher.load).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onStateChange).not.toHaveBeenCalled()
  })
})
