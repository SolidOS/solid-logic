import { sym, type NamedNode } from 'rdflib'

const protectedPaths = [
  'profile/',
  'profile/card',
  'profile/card.ttl',
  'profile/publicTypeIndex.ttl',
  'settings/',
  'settings/prefs.ttl',
  'settings/privateTypeIndex.ttl',
  'settings/publicTypeIndex.ttl',
  'settings/serverSide.ttl'
]

export function hasProtectedResourcePath (resource: NamedNode): boolean {
  return protectedPaths.some(path => resource.uri.endsWith(`/${path}`))
}

export function isProtectedResource (
  resource: string | NamedNode,
  storageRoots: Array<string | NamedNode> = []
): boolean {
  const resourceUri = typeof resource === 'string' ? resource : resource.uri
  const roots = storageRoots.length > 0
    ? storageRoots.map(root => typeof root === 'string' ? root : root.uri)
    : [sym(resourceUri).site().uri]

  return roots.some(root => {
    const rootUri = root.endsWith('/') ? root : `${root}/`
    return resourceUri === rootUri ||
      protectedPaths.some(path => resourceUri === `${rootUri}${path}`)
  })
}
