import { sym, type NamedNode } from 'rdflib'

export function isProtectedResource (resource: string | NamedNode): boolean {
  const resourceUri = typeof resource === 'string' ? resource : resource.uri
  const siteUri = sym(resourceUri).site().uri
  return [
    siteUri,
    `${siteUri}profile/`,
    `${siteUri}profile/card`,
    `${siteUri}profile/card.ttl`,
    `${siteUri}profile/publicTypeIndex.ttl`,
    `${siteUri}settings/`,
    `${siteUri}settings/prefs.ttl`,
    `${siteUri}settings/privateTypeIndex.ttl`,
    `${siteUri}settings/publicTypeIndex.ttl`,
    `${siteUri}settings/serverSide.ttl`
  ].includes(resourceUri)
}
