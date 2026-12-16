import { describe, expect, it, vi } from 'vitest'
import { Fetcher, graph, sym } from 'rdflib'
import { createResourceLogic } from '../../src/resource/resourceLogic'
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

    await expect(resourceLogic.refreshResource(uri)).resolves.toBeUndefined()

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

    await resourceLogic.refreshResource(document.uri)

    expect(store.holds(document, predicate, 'refreshed', document)).toBe(true)
    expect(store.holds(document, predicate, 'original', document)).toBe(false)
    expect(store.holds(otherDocument, predicate, 'unrelated', otherDocument)).toBe(true)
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
    subscription?.close()
  })

  it('coalesces two consumers refreshing subjects in the same document', async () => {
    const { resourceLogic, store } = buildResourceLogic()
    let finishLoad!: () => void
    store.fetcher._fetch.mockReturnValue(new Promise(resolve => {
      finishLoad = () => resolve(new Response('', {
        headers: { 'content-type': 'text/turtle' }
      }))
    }))

    const first = resourceLogic.refreshResource('https://example.com/doc.ttl#first')
    const second = resourceLogic.refreshResource('https://example.com/doc.ttl#second')
    await vi.waitFor(() => expect(store.fetcher._fetch).toHaveBeenCalledOnce())
    finishLoad()
    await Promise.all([first, second])

    expect(store.fetcher._fetch).toHaveBeenCalledOnce()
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
