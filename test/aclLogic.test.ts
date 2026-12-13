import { beforeEach, describe, expect, it, vi } from 'vitest'
import { blankNode, Fetcher, Store, literal, namedNode, parse, Query, sparqlUpdateParser, sym, UpdateManager, variable } from 'rdflib'
import { ACL, applyPlan, authorizationsFromDataset, buildACLContext, findEffectiveACL, parseTurtle, planGrant, planPublicRead, planRevoke, Public, quad, toN3Patch, toSparqlUpdate, type AccessMode, type PatchPlan, type Quad, type Term } from '@dokieli/web-access-control'
import { ACL_LINK, analyzeContainerAccessScope, classifyAuthorizationScope, classifyContainerAccessScope, createAclLogic, filterAuthorizationsByContainerScope } from '../src/acl/aclLogic'

var actualFindEffectiveACL: typeof findEffectiveACL
var actualPlanGrant: typeof planGrant
var actualPlanPublicRead: typeof planPublicRead
var actualPlanRevoke: typeof planRevoke

vi.mock('@dokieli/web-access-control', async importOriginal => {
  const actual = await importOriginal<typeof import('@dokieli/web-access-control')>()
  actualFindEffectiveACL = actual.findEffectiveACL
  actualPlanGrant = actual.planGrant
  actualPlanPublicRead = actual.planPublicRead
  actualPlanRevoke = actual.planRevoke

  return {
    ...actual,
  findEffectiveACL: vi.fn(),
  planGrant: vi.fn(),
  planPublicRead: vi.fn(),
  planRevoke: vi.fn(),
  applyPlan: vi.fn(),
  planOwnerControl: vi.fn()
  }
})

const root = 'http://localhost:3100/sharon/'
const owner = root + 'profile/card#me'
const container = root + 'Questionnaires/questionare1/published/2026-10-13T04-04-43.658Z/'
const rootACL = `@prefix acl: <${ACL}>.
<#owner> a acl:Authorization;
    acl:accessTo <./>; acl:default <./>;
    acl:agent <${owner}>; acl:mode acl:Read, acl:Write, acl:Control.`

function sharingLogic(resource: string, ownACL?: string, inheritedACL = rootACL, protectedResource = false) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') {
      return new Response(null, { headers: { Link: `<${url + '.acl'}>; rel="acl"` } })
    }
    if (url === root + '.acl') {
      return new Response(inheritedACL, { headers: { 'Content-Type': 'text/turtle' } })
    }
    if (url === resource + '.acl' && ownACL) {
      return new Response(ownACL, { headers: { 'Content-Type': 'text/turtle' } })
    }
    return new Response(null, { status: 404 })
  })
  vi.mocked(findEffectiveACL).mockImplementation(actualFindEffectiveACL as any)
  vi.mocked(planGrant).mockImplementation(actualPlanGrant as any)
  vi.mocked(planPublicRead).mockImplementation(actualPlanPublicRead as any)
  vi.mocked(planRevoke).mockImplementation(actualPlanRevoke as any)
  return createAclLogic({ fetcher: { _fetch: fetch }, holds: vi.fn(() => protectedResource) } as any)
}

function accessFor(plan: PatchPlan, resource: string) {
  return buildACLContext({
    resource,
    dataset: plan.inserts,
    defaultACLResource: resource + '.acl',
    effectiveACLResource: plan.target,
    effectiveContainer: container
  }).authorizations
}

function applyAclPlan(dataset: Quad[], plan: PatchPlan): Quad[] {
  const query = new Query('ACL patch bindings', 0)
  const store = new Store()
  const toRdflib = (term: Term) => {
    switch (term.termType) {
      case 'NamedNode': return namedNode(term.value)
      case 'BlankNode': return blankNode(term.value)
      case 'Variable': return variable(term.value)
      case 'Literal': return literal(term.value, term.language || namedNode(term.datatype.value))
      default: throw new Error('Unsupported ACL fixture term')
    }
  }
  const add = (target: Store, statement: Quad) => {
    const subject = toRdflib(statement.subject)
    const predicate = toRdflib(statement.predicate)
    if (subject.termType === 'Literal' || (predicate.termType !== 'NamedNode' && predicate.termType !== 'Variable')) {
      throw new Error('Invalid ACL fixture triple')
    }
    target.add(subject, predicate, toRdflib(statement.object))
  }
  dataset.forEach(statement => add(store, statement))
  plan.where?.forEach(statement => add(query.pat, statement))
  const bindings: Array<Record<string, Term>> = plan.where?.length ? store.querySync(query) : [{}]
  expect(bindings).toHaveLength(1)
  const resolve = (term: Term): Term => term.termType === 'Variable' ? bindings[0]['?' + term.value] : term
  const substitute = (statement: Quad): Quad => {
    const subject = resolve(statement.subject)
    const predicate = resolve(statement.predicate)
    const object = resolve(statement.object)
    if ((subject.termType !== 'NamedNode' && subject.termType !== 'BlankNode') ||
        predicate.termType !== 'NamedNode' ||
        (object.termType !== 'NamedNode' && object.termType !== 'BlankNode' && object.termType !== 'Literal')) {
      throw new Error('Unbound or invalid patch term')
    }
    return quad(subject, predicate, object)
  }
  const deletes = plan.deletes.map(substitute)
  const sparql = toSparqlUpdate(plan)
  expect(sparql).not.toMatch(/\?[A-Za-z_][A-Za-z0-9_]*-/)
  expect(() => sparqlUpdateParser(sparql, new Store(), plan.target)).not.toThrow()
  expect(() => parse(toN3Patch(plan), new Store(), plan.target, 'text/n3')).not.toThrow()
  return [
    ...dataset.filter(statement => !deletes.some(deleted => deleted.equals(statement))),
    ...plan.inserts.map(substitute)
  ]
}

describe('createAclLogic', () => {
  let store: Store & {
    fetcher: Fetcher & {
      _fetch: ReturnType<typeof vi.fn>
      load: ReturnType<typeof vi.fn>
      webOperation: ReturnType<typeof vi.fn>
    }
    any: ReturnType<typeof vi.fn>
    holds: ReturnType<typeof vi.fn>
  }
  let aclLogic: ReturnType<typeof createAclLogic>

  beforeEach(() => {
    const fetcher = {
      _fetch: vi.fn(),
      load: vi.fn(),
      webOperation: vi.fn(),
      unload: vi.fn()
    } as unknown as Fetcher & {
      _fetch: ReturnType<typeof vi.fn>
      load: ReturnType<typeof vi.fn>
      webOperation: ReturnType<typeof vi.fn>
      unload: ReturnType<typeof vi.fn>
    }

    store = {
      fetcher,
      updater: new UpdateManager(new Store()),
      any: vi.fn(),
      sym
    } as unknown as Store & {
      fetcher: typeof fetcher
      any: ReturnType<typeof vi.fn>
      holds: ReturnType<typeof vi.fn>
    }

    ;(store as any).holds = vi.fn()
    aclLogic = createAclLogic(store)
  })

  describe('container scope analysis', () => {
    const resource = 'https://example.com/container/'
    const authorization = (scope: 'both' | 'folder' | 'contents') => ({
      id: scope,
      blankNode: false,
      accessTo: scope === 'contents' ? [] : [resource],
      default: scope === 'folder' ? [] : [resource],
      agent: ['https://example.com/person#me'],
      agentClass: [],
      agentGroup: [],
      origin: [],
      mode: ['Read' as const],
      condition: []
    })

    it.each([
      ['both', ['folder+contents'], 'folder+contents'],
      ['folder', ['folder'], 'folder'],
      ['contents', ['contents'], 'contents'],
      ['mixed', ['folder', 'contents'], 'contents']
    ] as const)('classifies %s authorization entries', (_label, distinctScopes, primaryScope) => {
      const authorizations = _label === 'mixed'
        ? [authorization('folder'), authorization('contents')]
        : [authorization(_label as 'both' | 'folder' | 'contents')]
      const analysis = analyzeContainerAccessScope({ resource, authorizations } as any)
      expect(analysis.distinctScopes).toEqual(distinctScopes)
      expect(analysis.primaryScope).toBe(primaryScope)
      expect(analysis.mixed).toBe(_label === 'mixed')
      expect(classifyContainerAccessScope({ resource, authorizations } as any)).toBe(primaryScope)
    })

    it('treats an inherited owner rule (accessTo + default on the parent) as folder and contents', () => {
      const analysis = analyzeContainerAccessScope({
        resource,
        inherited: true,
        authorizations: [{
          agent: ['https://example.com/owner#me'], agentClass: [], agentGroup: [], origin: [],
          mode: ['Read', 'Write', 'Control'],
          accessTo: ['https://example.com/'],
          default: ['https://example.com/'],
          condition: []
        }, {
          agent: [], agentClass: ['http://xmlns.com/foaf/0.1/Agent'], agentGroup: [], origin: [],
          mode: ['Read'],
          accessTo: ['https://example.com/'],
          default: [],
          condition: []
        }]
      } as any)
      expect(analysis.distinctScopes).toEqual(['folder+contents'])
      expect(analysis.primaryScope).toBe('folder+contents')
      expect(analysis.mixed).toBe(false)
    })
  })

  it('exports the ACL link relation constant', () => {
    expect(ACL_LINK.value).toBe('http://www.iana.org/assignments/link-relations/acl')
  })

  it('writes owner and public grants through the store-bound ACL logic', async () => {
    const docURI = 'https://pod.example/schedule/details.ttl'
    const aclURI = `${docURI}.acl`
    const me = sym('https://pod.example/profile#me')
    const aclDoc = sym(aclURI)
    store.any.mockReturnValue(aclDoc)
    store.fetcher.webOperation.mockResolvedValue({ ok: true })

    await expect(aclLogic.setACLUserPublic(docURI, me, {
      public: ['Read']
    })).resolves.toBe(aclDoc)

    const request = store.fetcher.webOperation.mock.calls[0][2]
    const aclGraph = new Store()
    parse(request.data, aclGraph, aclURI, 'text/turtle')
    const acl = (uri: string) => sym(uri)
    const ownerAuthorization = aclGraph.any(undefined, acl(`${ACL}agent`), me)
    const publicAuthorization = aclGraph.any(
      undefined,
      acl(`${ACL}agentClass`),
      sym('http://xmlns.com/foaf/0.1/Agent')
    )

    expect(ownerAuthorization).not.toBeNull()
    expect(aclGraph.holds(ownerAuthorization, acl(`${ACL}mode`), acl(`${ACL}Read`))).toBe(true)
    expect(aclGraph.holds(ownerAuthorization, acl(`${ACL}mode`), acl(`${ACL}Write`))).toBe(true)
    expect(aclGraph.holds(ownerAuthorization, acl(`${ACL}mode`), acl(`${ACL}Control`))).toBe(true)
    expect(publicAuthorization).not.toBeNull()
    expect(aclGraph.holds(publicAuthorization, acl(`${ACL}mode`), acl(`${ACL}Read`))).toBe(true)
    expect(aclGraph.holds(publicAuthorization, acl(`${ACL}mode`), acl(`${ACL}Write`))).toBe(false)
  })

  it('rejects a non-OK ACL response from the store-bound writer', async () => {
    const docURI = 'https://pod.example/schedule/results.ttl'
    store.any.mockReturnValue(sym(`${docURI}.acl`))
    store.fetcher.webOperation.mockResolvedValue({ ok: false, error: 'denied' })

    await expect(aclLogic.setACLUserPublic(docURI, sym(owner), {
      public: ['Read', 'Write']
    })).rejects.toThrow('Error writing ACL text')
  })

  it('maps roles to ACL modes and back', () => {
    expect(aclLogic.modesFromRole('Editor')).toEqual(['Read', 'Write'])
    expect(aclLogic.modesFromRole('Owner')).toEqual(['Read', 'Write', 'Control'])
    expect(aclLogic.modesFromRole('No Access')).toEqual([])
    expect(aclLogic.roleFromModes(['Read', 'Write'])).toBe('Editor')
    expect(aclLogic.roleFromModes(['Read'])).toBe('Viewer')
    expect(aclLogic.roleFromModes(['Control', 'Read'])).toBe('Admin')
    expect(aclLogic.roleFromModes(['Read', 'Write', 'Control', 'Append'])).toBe('No Access')
    expect(aclLogic.roleFromModes([])).toBe('No Access')
  })

  it('plans admin modes without write access', async () => {
    const resource = 'https://example.com/write-locked.ttl'
    const ownACL = `@prefix acl: <${ACL}>.
<#existing> a acl:Authorization;
    acl:accessTo <${resource}>;
    acl:agent <https://example.com/profile/card#existing>;
    acl:mode acl:Read.`
    const plan = await sharingLogic(resource, ownACL).planGrant(resource, {
      type: 'agent',
      iri: 'https://example.com/profile/card#owner'
    }, aclLogic.modesFromRole('Admin'))

    expect(plan.inserts
      .filter(statement => statement.predicate.value === ACL + 'mode')
      .map(statement => statement.object.value)
      .sort())
      .toEqual([
        ACL + 'Control',
        ACL + 'Read'
      ].sort())
    expect(plan.inserts.some(statement =>
      statement.predicate.value === ACL + 'mode' &&
      statement.object.value === ACL + 'Write')).toBe(false)
  })

  it('finds the ACL document URL from the discovered link', async () => {
    const resource = sym('https://example.com/resource.ttl')
    const aclDoc = sym('https://example.com/resource.ttl.acl')
    const loadResult = { ok: true }

    store.fetcher.load.mockResolvedValue(loadResult)
    store.any.mockReturnValue(aclDoc)

    await expect(aclLogic.findAclDocUrl(resource)).resolves.toBe(aclDoc.value)
    expect(store.fetcher.load).toHaveBeenCalledWith(resource)
    expect(store.any).toHaveBeenCalledWith(resource, ACL_LINK)
  })

  it('returns the authorizations from the effective ACL context', async () => {
    const resource = sym('https://example.com/resource.ttl')
    const context = { resource: resource.value, authorizations: [{ id: 'a1' }] }

    vi.mocked(findEffectiveACL).mockResolvedValue(context as any)
    store.fetcher._fetch.mockResolvedValue(new Response('', { status: 200 }))

    await expect(aclLogic.findAccessGrants(resource)).resolves.toEqual(context.authorizations)
    expect(findEffectiveACL).toHaveBeenCalledWith(resource.value, expect.objectContaining({ fetch: expect.any(Function) }))
  })

  it('delegates planGrant through the effective ACL context', async () => {
    const resource = sym('https://example.com/resource.ttl')
    const subject = { type: 'agent', value: 'https://example.com/profile/card#me' }
    const plan = { updates: [] }

    vi.mocked(findEffectiveACL).mockResolvedValue({ resource: resource.value, authorizations: [] } as any)
    vi.mocked(planGrant).mockReturnValue(plan as any)
    store.fetcher._fetch.mockResolvedValue(new Response('', { status: 200 }))

    await expect(aclLogic.planGrant(resource, subject as any, ['Read'])).resolves.toBe(plan)
    expect(planGrant).toHaveBeenCalledWith(expect.objectContaining({ authorizations: [] }), subject, ['Read'])
  })

  it('plans a container-only grant without adding defaults', async () => {
    const resource = sym('https://example.com/container/')
    const subject = { type: 'agent', iri: 'https://example.com/profile/card#me' }
    const plan = { target: resource.value + '.acl', deletes: [], inserts: [] }

    vi.mocked(findEffectiveACL).mockResolvedValue({ resource: resource.value, authorizations: [] } as any)
    vi.mocked(planGrant).mockReturnValue(plan as any)

    await expect(aclLogic.planGrantContainer(resource, subject as any, ['Read'])).resolves.toBe(plan)
    expect(planGrant).toHaveBeenCalledWith(expect.objectContaining({ resource: resource.value }), subject, ['Read'])
  })

  it.each(['grant', 'revoke'] as const)('preserves contents and other subjects when applying a folder-only %s', async action => {
    const resource = 'https://example.com/folder/'
    const alice = 'https://example.com/alice#me'
    const bob = 'https://example.com/bob#me'
    const dataset = await parseTurtle(`@prefix acl: <${ACL}>.
      <#shared> a acl:Authorization; acl:accessTo <${resource}>; acl:default <${resource}>;
        acl:agent <${alice}>, <${bob}>; acl:mode acl:Read.`, {
      baseIRI: resource + '.acl', contentType: 'text/turtle'
    })
    const context = buildACLContext({
      resource,
      dataset,
      defaultACLResource: resource + '.acl',
      effectiveACLResource: resource + '.acl',
      effectiveContainer: resource
    })
    vi.mocked(findEffectiveACL).mockResolvedValue(context)
    const subject = { type: 'agent' as const, iri: alice }
    const plan = action === 'grant'
      ? await aclLogic.planGrantContainer(resource, subject, ['Read', 'Write'])
      : await aclLogic.planRevokeContainer(resource, subject)
    const remaining = dataset.filter(statement => !plan.deletes.some(deleted => deleted.equals(statement)))
    const updated = authorizationsFromDataset([...remaining, ...plan.inserts], {})
    const rulesFor = (iri: string) => updated.filter(rule => rule.agent.includes(iri))
    expect(rulesFor(bob)).toEqual(expect.arrayContaining([expect.objectContaining({
      accessTo: [resource], default: [resource], mode: ['Read']
    })]))
    expect(rulesFor(alice)).toEqual(expect.arrayContaining([expect.objectContaining({
      accessTo: [], default: [resource], mode: ['Read']
    })]))
    const folderRules = rulesFor(alice).filter(rule => rule.accessTo.includes(resource))
    if (action === 'grant') {
      expect(folderRules).toEqual([expect.objectContaining({ default: [], mode: ['Read', 'Write'] })])
    } else {
      expect(folderRules).toEqual([])
    }
  })

  it('creates folder access without overwriting an existing contents-only grant', async () => {
    const resource = container
    const alice = 'https://example.com/alice#me'
    const acl = `@prefix acl: <${ACL}>.
      <#contents> a acl:Authorization; acl:default <${resource}>;
        acl:agent <${alice}>; acl:mode acl:Read.`
    const plan = await sharingLogic(resource, acl).planGrantContainer(resource, { type: 'agent', iri: alice }, ['Read', 'Write'])
    expect(plan.deletes).toEqual([])
    expect(accessFor(plan, resource)).toEqual([expect.objectContaining({
      agent: [alice], accessTo: [resource], default: [], mode: ['Read', 'Write']
    })])
  })

  it('does not upgrade a contents-only grant when planning a folder grant', async () => {
    const resource = container
    const alice = 'https://example.com/alice#me'
    const acl = `@prefix acl: <${ACL}>.
      <#contents> a acl:Authorization; acl:default <${resource}>;
        acl:agent <${alice}>; acl:mode acl:Read.`
    const plan = await sharingLogic(resource, acl)
      .planGrant(resource, { type: 'agent', iri: alice }, ['Read', 'Write'])
    expect(plan.inserts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        predicate: expect.objectContaining({ value: ACL + 'accessTo' }),
        object: expect.objectContaining({ value: resource })
      })
    ]))
    expect(plan.inserts.some(statement =>
      statement.predicate.value === ACL + 'default' &&
      statement.object.value === resource &&
      statement.subject.equals(plan.inserts.find(candidate =>
        candidate.predicate.value === ACL + 'accessTo' &&
        candidate.object.value === resource)?.subject)
    )).toBe(false)
  })

  it('adds contents access when combining with an existing folder-only grant', async () => {
    const resource = container
    const alice = 'https://example.com/alice#me'
    const acl = `@prefix acl: <${ACL}>.
      <#folder> a acl:Authorization; acl:accessTo <${resource}>;
        acl:agent <${alice}>; acl:mode acl:Read.`
    const plan = await sharingLogic(resource, acl)
      .planGrantContainerAndContents(resource, { type: 'agent', iri: alice }, ['Read', 'Write'])
    const contentsRule = authorizationsFromDataset([...plan.inserts], {})
      .find(rule => rule.agent.includes(alice) && rule.default.includes(resource))
    expect(contentsRule).toEqual(expect.objectContaining({
      accessTo: [resource],
      default: [resource],
      mode: ['Read', 'Write']
    }))
  })

  it('discovers contents-only authorizations alongside folder grants', async () => {
    const resource = container
    const acl = `@prefix acl: <${ACL}>.
      <#folder> a acl:Authorization; acl:accessTo <${resource}>;
        acl:agent <https://example.com/alice#me>; acl:mode acl:Read.
      <#contents> a acl:Authorization; acl:default <${resource}>;
        acl:agent <https://example.com/alice#me>; acl:mode acl:Read, acl:Write.`
    const context = await sharingLogic(resource, acl).findEffectiveAcl(resource)
    expect(context.authorizations).toHaveLength(2)
    expect(context.authorizations.map(rule => classifyAuthorizationScope(resource, rule))).toEqual(['folder', 'contents'])
  })

  describe('scope-isolated direct updates', () => {
    const alice = 'https://example.com/alice#me'
    const bob = 'https://example.com/bob#me'
    const other = 'https://example.com/other/'
    const subject = { type: 'agent' as const, iri: alice }

    it('limits folder-and-contents expansion to the selected authorization IDs', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const folderId = context.authorizations.find(rule => rule.accessTo.includes(container))!.id
      const contentsId = context.authorizations.find(rule => rule.default.includes(container))!.id
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder',
        scope: 'folder+contents',
        modes: ['Read', 'Write'],
        authorizationIds: [folderId]
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules.find(rule => rule.id === contentsId)).toMatchObject({
        accessTo: [],
        default: [container],
        mode: ['Append']
      })
      expect(rules).toHaveLength(2)
      expect(rules.find(rule => rule.mode.includes('Write'))).toMatchObject({
        accessTo: [container],
        default: [container],
        mode: ['Read', 'Write']
      })
    })

    it('updates both selected split scopes without duplicating their targets', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read, acl:Write.
        <#unselected> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const selectedIds = context.authorizations
        .filter(rule => rule.id.endsWith('#folder') || rule.id.endsWith('#contents'))
        .map(rule => rule.id)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder',
        scope: 'folder+contents',
        modes: ['Read'],
        authorizationIds: selectedIds
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))
      const updated = rules.filter(rule => rule.mode.includes('Read'))

      expect(updated.flatMap(rule => rule.accessTo)).toEqual([container])
      expect(updated.flatMap(rule => rule.default)).toEqual([container])
      expect(updated.every(rule => rule.mode.length === 1)).toBe(true)
      expect(rules.find(rule => rule.mode.includes('Append'))).toMatchObject({
        accessTo: [container], default: [], mode: ['Append']
      })
    })

    it('narrows selected equivalent split scopes without duplicating the remaining target', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#unselected> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const selectedIds = context.authorizations
        .filter(rule => rule.id.endsWith('#folder') || rule.id.endsWith('#contents'))
        .map(rule => rule.id)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder+contents',
        scope: 'folder',
        modes: ['Read'],
        authorizationIds: selectedIds
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))
      const updated = rules.filter(rule => rule.mode.includes('Read'))

      expect(updated.flatMap(rule => rule.accessTo)).toEqual([container])
      expect(updated.flatMap(rule => rule.default)).toEqual([])
      expect(rules.find(rule => rule.mode.includes('Append'))).toMatchObject({
        accessTo: [], default: [container], mode: ['Append']
      })
    })

    it.each([
      { modes: undefined, expectedModes: [['Read'], ['Append']] },
      { modes: ['Read'] as AccessMode[], expectedModes: [['Read'], ['Read']] }
    ])('transitions selected split grants with different conditions independently', async ({ modes, expectedModes }) => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read; acl:condition <#condition-a>.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append; acl:condition <#condition-b>.
        <#condition-a> acl:client <https://client-a.example/>.
        <#condition-b> acl:client <https://client-b.example/>.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder+contents',
        scope: 'folder',
        modes,
        authorizationIds: context.authorizations.map(rule => rule.id)
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules).toHaveLength(2)
      for (const [index, client] of ['https://client-a.example/', 'https://client-b.example/'].entries()) {
        expect(rules.find(rule => rule.condition.some(condition =>
          condition.properties[ACL + 'client']?.includes(client)))).toMatchObject({
          accessTo: [container], default: [], mode: expectedModes[index]
        })
      }
    })

    it('preserves different modes when narrowing selected split grants without a mode override', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder+contents', scope: 'folder',
        authorizationIds: context.authorizations.map(rule => rule.id)
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules).toHaveLength(2)
      for (const mode of ['Read', 'Append'] as const) {
        expect(rules.find(rule => rule.mode.includes(mode))).toMatchObject({
          accessTo: [container], default: [], mode: [mode]
        })
      }
    })

    it('does not coalesce separate blank-node conditions with identical descriptions', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read;
          acl:condition [ acl:client <https://client.example/> ].
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read;
          acl:condition [ acl:client <https://client.example/> ].`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder+contents', scope: 'folder', modes: ['Read'],
        authorizationIds: context.authorizations.map(rule => rule.id)
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules).toHaveLength(2)
      expect(rules.every(rule => rule.accessTo.includes(container) && !rule.default.length)).toBe(true)
      expect(new Set(rules.map(rule => rule.condition[0].id)).size).toBe(2)
    })

    it('expands selected split grants with different modes when no mode override is supplied', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'folder+contents',
        authorizationIds: context.authorizations.map(rule => rule.id)
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules).toHaveLength(2)
      for (const mode of ['Read', 'Append'] as const) {
        expect(rules.find(rule => rule.mode.includes(mode))).toMatchObject({
          accessTo: [container], default: [container], mode: [mode]
        })
      }
    })

    it('preserves unselected inherited authorizations when materializing one selected authorization', async () => {
      const inherited = `@prefix acl: <${ACL}>.
        <#selected> a acl:Authorization; acl:default <./>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#unselected> a acl:Authorization; acl:default <./>;
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(container, undefined, inherited)
      const context = await logic.findEffectiveAcl(container)
      const selectedId = context.authorizations.find(rule => rule.id.endsWith('#selected'))!.id
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder+contents',
        scope: 'folder',
        modes: ['Read', 'Write'],
        authorizationIds: [selectedId]
      })
      const rules = authorizationsFromDataset(applyAclPlan([], plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules).toHaveLength(2)
      expect(rules.find(rule => rule.mode.includes('Append'))).toMatchObject({
        accessTo: [container],
        default: [container],
        mode: ['Append']
      })
      expect(rules.find(rule => rule.mode.includes('Write'))).toMatchObject({
        accessTo: [container],
        default: [],
        mode: ['Read', 'Write']
      })
    })

    it.each([
      { scope: 'folder' as const, remainingDefaults: [container] },
      { scope: 'folder+contents' as const, remainingDefaults: [] }
    ])('revokes only the selected inherited authorization for $scope', async ({ scope, remainingDefaults }) => {
      const inherited = `@prefix acl: <${ACL}>.
        <#selected> a acl:Authorization; acl:default <./>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#unselected> a acl:Authorization; acl:default <./>;
          acl:agent <${alice}>; acl:mode acl:Append;
          acl:condition [ acl:description "unselected condition" ].`
      const logic = sharingLogic(container, undefined, inherited)
      const context = await logic.findEffectiveAcl(container)
      const selectedId = context.authorizations.find(rule => rule.id.endsWith('#selected'))!.id
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: scope,
        scope,
        revoke: true,
        authorizationIds: [selectedId]
      })
      const rules = authorizationsFromDataset(applyAclPlan([], plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules.find(rule => rule.mode.includes('Append'))).toMatchObject({
        accessTo: [container],
        default: [container],
        mode: ['Append'],
        condition: [expect.objectContaining({
          properties: expect.objectContaining({ [ACL + 'description']: ['unselected condition'] })
        })]
      })
      const selected = rules.filter(rule => rule.mode.includes('Read'))
      expect(selected.flatMap(rule => rule.accessTo)).toEqual([])
      expect(selected.flatMap(rule => rule.default)).toEqual(remainingDefaults)
      expect(rules).toHaveLength(remainingDefaults.length + 1)
    })

    it('restricts each half of a scope swap to its selected authorization IDs', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#selected-folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.
        <#unselected-folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read, acl:Write.
        <#unselected-contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const folderId = context.authorizations.find(rule => rule.id.endsWith('#selected-folder'))!.id
      const contentsId = context.authorizations.find(rule => rule.id.endsWith('#contents'))!.id
      const unselectedFolderId = context.authorizations.find(rule => rule.id.endsWith('#unselected-folder'))!.id
      const unselectedContentsId = context.authorizations.find(rule => rule.id.endsWith('#unselected-contents'))!.id
      const plan = await logic.planSwapContainerAccess(container, subject, [
        {
          previousScope: 'folder',
          scope: 'contents',
          modes: ['Read'],
          authorizationIds: [folderId]
        },
        {
          previousScope: 'contents',
          scope: 'folder',
          modes: ['Read', 'Write'],
          authorizationIds: [contentsId]
        }
      ])
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules.find(rule => rule.id === unselectedFolderId)).toMatchObject({
        accessTo: [container],
        default: [],
        mode: ['Append']
      })
      expect(rules.find(rule => rule.id === unselectedContentsId)).toMatchObject({
        accessTo: [],
        default: [container],
        mode: ['Append']
      })
      expect(rules).toHaveLength(4)
      expect(rules.find(rule => rule.mode.includes('Read') && !rule.mode.includes('Write'))).toMatchObject({
        accessTo: [], default: [container], mode: ['Read']
      })
      expect(rules.find(rule => rule.mode.includes('Write'))).toMatchObject({
        accessTo: [container], default: [], mode: ['Read', 'Write']
      })
    })

    it('swaps independent scopes in one patch while preserving each rule and its conditions', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read;
          acl:condition [ acl:description "folder condition" ].
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read, acl:Write;
          acl:condition [ acl:description "contents condition" ].`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planSwapContainerAccess(container, subject, [
        { previousScope: 'folder', scope: 'contents', modes: ['Read'] },
        { previousScope: 'contents', scope: 'folder', modes: ['Read', 'Write'] }
      ])
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      const selected = rules.filter(rule => rule.agent.includes(alice))
      expect(selected).toHaveLength(2)
      expect(selected.find(rule => rule.default.includes(container))).toMatchObject({
        accessTo: [], mode: ['Read'],
        condition: [expect.objectContaining({ properties: expect.objectContaining({ [ACL + 'description']: ['folder condition'] }) })]
      })
      expect(selected.find(rule => rule.accessTo.includes(container))).toMatchObject({
        default: [], mode: ['Read', 'Write'],
        condition: [expect.objectContaining({ properties: expect.objectContaining({ [ACL + 'description']: ['contents condition'] }) })]
      })
      expect(rules.find(rule => rule.agent.includes(bob))).toMatchObject({
        accessTo: [container], default: [], mode: ['Read']
      })
    })

    it('swaps overlapping scopes without duplicating other subjects or losing their conditions', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#both> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read; acl:condition <#condition>.
        <#condition> acl:description "shared".`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planSwapContainerAccess(container, subject, [
        { previousScope: 'folder', scope: 'contents', modes: ['Read'] },
        { previousScope: 'contents', scope: 'folder', modes: ['Read', 'Write'] }
      ])
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      const selected = rules.filter(rule => rule.agent.includes(alice))
      expect(selected).toHaveLength(2)
      expect(selected.find(rule => rule.default.includes(container))).toMatchObject({
        accessTo: [], mode: ['Read']
      })
      expect(selected.find(rule => rule.accessTo.includes(container))).toMatchObject({
        default: [], mode: ['Read', 'Write']
      })
      expect(selected.every(rule => rule.condition[0]?.properties[ACL + 'description']?.[0] === 'shared')).toBe(true)
      const otherRules = rules.filter(rule => rule.agent.includes(bob))
      expect(otherRules).toHaveLength(1)
      expect(otherRules[0]).toMatchObject({ accessTo: [container], default: [container], mode: ['Read'] })
    })

    it.each([
      ['folder', 'contents'], ['folder', 'folder+contents'],
      ['contents', 'folder'], ['contents', 'folder+contents'],
      ['folder+contents', 'folder'], ['folder+contents', 'contents']
    ] as const)('plans %s to %s as one condition-preserving patch', async (previousScope, scope) => {
      const source = `@prefix acl: <${ACL}>.
        <#first> a acl:Authorization;
          ${previousScope !== 'contents' ? `acl:accessTo <${container}>;` : ''}
          ${previousScope !== 'folder' ? `acl:default <${container}>;` : ''}
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read, acl:Write;
          acl:condition [ acl:description "first" ].
        <#second> a acl:Authorization;
          ${previousScope !== 'contents' ? `acl:accessTo <${container}>;` : ''}
          ${previousScope !== 'folder' ? `acl:default <${container}>;` : ''}
          acl:agent <${alice}>; acl:mode acl:Append;
          acl:condition <#named>.
        <#named> acl:description "second".`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      for (const modes of [undefined, ['Read'] as const]) {
        const plan = await logic.planChangeContainerAccess(container, subject, {
          previousScope, scope, ...(modes ? { modes: [...modes] } : {})
        })
        const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        const selected = rules.filter(rule => rule.agent.includes(alice))
        expect(selected).toHaveLength(2)
        expect(selected.map(rule => rule.mode).sort()).toEqual(modes ? [['Read'], ['Read']] : [['Append'], ['Read', 'Write']])
        expect(selected.every(rule => rule.accessTo.includes(container) === (scope !== 'contents'))).toBe(true)
        expect(selected.every(rule => rule.default.includes(container) === (scope !== 'folder'))).toBe(true)
        expect(selected.flatMap(rule => rule.condition.flatMap(condition => condition.properties[ACL + 'description']))).toEqual(['first', 'second'])
        expect(rules.find(rule => rule.agent.includes(bob))).toMatchObject({
          accessTo: previousScope !== 'contents' ? [container] : [],
          default: previousScope !== 'folder' ? [container] : [], mode: ['Read', 'Write']
        })
      }
    })

    it('rejects empty replacement modes and removes both scopes for a combined revocation', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#both> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read.`
      const logic = sharingLogic(container, source)
      await expect(logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'contents', modes: []
      })).rejects.toThrow(/at least one mode/)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder+contents', scope: 'folder+contents', revoke: true
      })
      expect(authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .some(rule => rule.agent.includes(alice) && (rule.accessTo.length || rule.default.length))).toBe(false)
    })

    it.each(['agent', 'public'] as const)('removes both targets on a single-subject %s revocation without deleting condition data', async kind => {
      const selected = kind === 'agent' ? subject : Public
      const source = `@prefix acl: <${ACL}>.
        <#selected> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:${selected.type} <${selected.iri}>; acl:mode acl:Read, acl:Write;
          acl:condition <#condition>.
        <#condition> acl:description "restriction".
        <#bob> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agent <${bob}>; acl:mode acl:Read.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = kind === 'agent'
        ? await logic.planChangeContainerAccess(container, selected, {
          previousScope: 'folder+contents', scope: 'folder+contents', revoke: true
        })
        : await logic.planRevoke(container, selected)
      const result = applyAclPlan(context.dataset, plan)
      const selectedId = container + '.acl#selected'
      expect(result.some(statement => statement.subject.value === selectedId &&
        statement.predicate.value === ACL + selected.type && statement.object.value === selected.iri)).toBe(false)
      expect(result.some(statement => statement.subject.value === selectedId &&
        (statement.predicate.value === ACL + 'accessTo' || statement.predicate.value === ACL + 'default') &&
        statement.object.value === container)).toBe(false)
      expect(result.some(statement => statement.predicate.value === ACL + 'description' &&
        statement.object.value === 'restriction')).toBe(true)
      expect(authorizationsFromDataset(result, {}).find(rule => rule.agent.includes(bob))).toMatchObject({
        accessTo: [container], default: [container], mode: ['Read']
      })
    })

    it.each(['unique', 'ambiguous'] as const)('safely revokes the last target with %s blank-node conditions', async kind => {
      const source = `@prefix acl: <${ACL}>.
        <#selected> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read;
          acl:condition [ acl:description "restriction" ]${kind === 'ambiguous' ? ', [ acl:description "restriction" ]' : ''}.
        <#bob> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${bob}>; acl:mode acl:Read.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'folder', revoke: true
      })

      expect(plan.deletes.every(statement =>
        statement.subject.termType !== 'BlankNode' && statement.object.termType !== 'BlankNode')).toBe(true)
      expect(plan.where).toBeUndefined()
      expect(plan.inserts).toHaveLength(0)
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      expect(rules.some(rule => rule.agent.includes(alice))).toBe(false)
      expect(rules.find(rule => rule.agent.includes(bob))).toMatchObject({
        accessTo: [container], mode: ['Read']
      })
      expect(plan.deletes.some(statement =>
        statement.subject.value === container + '.acl#selected' &&
        statement.predicate.value === 'http://www.w3.org/ns/auth/acl#mode')).toBe(true)
      expect(applyAclPlan(context.dataset, plan).some(statement =>
        statement.subject.termType === 'BlankNode' &&
        statement.predicate.value === ACL + 'description' &&
        statement.object.value === 'restriction')).toBe(true)
    })

    it('preserves a blank-node condition when revoking only one target', async () => {
      const other = container.replace('published/', 'drafts/')
      const source = `@prefix acl: <${ACL}>.
        <#selected> a acl:Authorization; acl:accessTo <${container}>, <${other}>;
          acl:agent <${alice}>; acl:mode acl:Read;
          acl:condition [ acl:description "restriction" ].`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'folder', revoke: true
      })

      expect(plan.deletes.every(statement =>
        statement.subject.termType !== 'BlankNode' && statement.object.termType !== 'BlankNode')).toBe(true)
      expect(plan.where).toBeUndefined()
      const rule = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .find(authorization => authorization.agent.includes(alice))
      expect(rule).toMatchObject({ accessTo: [other], mode: ['Read'] })
      expect(rule?.condition[0].properties[ACL + 'description']).toEqual(['restriction'])
    })

    it('avoids raw blank nodes in deletions of other authorization properties', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#selected> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read;
          acl:extension [ acl:description "extra data" ].`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'folder', revoke: true
      })

      expect(plan.deletes.every(statement =>
        statement.subject.termType !== 'BlankNode' && statement.object.termType !== 'BlankNode')).toBe(true)
      expect(plan.inserts).toHaveLength(0)
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      expect(rules.some(rule => rule.agent.includes(alice))).toBe(false)
      expect(applyAclPlan(context.dataset, plan).some(statement =>
        statement.subject.termType === 'BlankNode' &&
        statement.predicate.value === ACL + 'description' &&
        statement.object.value === 'extra data')).toBe(true)
    })

    it('adds the requested contents target to every conditioned rule in an explicit folder transition', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#client-a> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read;
          acl:condition <#condition-a>.
        <#condition-a> a acl:ClientCondition; acl:client <https://client-a.example/>.
        <#client-b> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read;
          acl:condition <#condition-b>.
        <#condition-b> a acl:ClientCondition; acl:client <https://client-b.example/>.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'folder+contents', modes: ['Read']
      })
      const selected = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))
      expect(selected).toHaveLength(2)
      expect(selected.every(rule => rule.accessTo.includes(container))).toBe(true)
      expect(selected.every(rule => rule.default.includes(container))).toBe(true)
      expect(selected.flatMap(rule => rule.condition.flatMap(condition =>
        condition.properties[ACL + 'client'])).sort()).toEqual([
        'https://client-a.example/', 'https://client-b.example/'
      ])
    })

    it('expands each selected conditioned authorization even when another already covers both scopes', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read; acl:condition <#condition-a>.
        <#both> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read; acl:condition <#condition-b>.
        <#condition-a> acl:client <https://client-a.example/>.
        <#condition-b> acl:client <https://client-b.example/>.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'folder+contents', modes: ['Read'],
        authorizationIds: context.authorizations.map(rule => rule.id)
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))

      expect(rules).toHaveLength(2)
      for (const client of ['https://client-a.example/', 'https://client-b.example/']) {
        expect(rules.find(rule => rule.condition.some(condition =>
          condition.properties[ACL + 'client']?.includes(client)))).toMatchObject({
          accessTo: [container], default: [container], mode: ['Read']
        })
      }
    })

    it('allows partial revocation from a protected shared Control authorization', async () => {
      const source = `@prefix acl: <${ACL}>.
        <#shared> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Control;
          acl:condition [ acl:description "ambiguous" ],
                         [ acl:description "ambiguous" ].`
      const logic = sharingLogic(container, source, rootACL, true)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, subject, {
        previousScope: 'folder', scope: 'folder', modes: ['Read']
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      const bobRule = rules.find(rule => rule.agent.includes(bob))
      expect(bobRule).toMatchObject({
        agent: [bob], accessTo: [container], mode: ['Control']
      })
      expect(rules.some(rule => rule.agent.includes(alice) && rule.mode.includes('Read'))).toBe(true)
    })

    it('revokes only this folder from an unconditioned multi-target contents rule', async () => {
      const other = container.replace('published/', 'drafts/')
      const source = `@prefix acl: <${ACL}>.
        <#multi> a acl:Authorization; acl:default <${container}>, <${other}>;
          acl:agent <${alice}>; acl:mode acl:Read.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planRevoke(container, subject)
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      const selected = rules.find(rule => rule.agent.includes(alice))
      expect(selected?.default).toEqual([other])
    })

    it.each([
      'http://xmlns.com/foaf/0.1/Agent',
      'http://www.w3.org/ns/auth/acl#AuthenticatedAgent'
    ])('isolates advanced container changes for the general-access class %s', async iri => {
      const source = `@prefix acl: <${ACL}>.
        <#shared> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agentClass <${iri}>; acl:agent <${bob}>; acl:mode acl:Read;
          acl:condition [ acl:description "restriction" ].`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planChangeContainerAccess(container, { type: 'agentClass', iri }, {
        previousScope: 'folder+contents', scope: 'contents', modes: ['Read', 'Write']
      })
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      expect(rules.find(rule => rule.agentClass.includes(iri))).toMatchObject({
        accessTo: [], default: [container], mode: ['Read', 'Write']
      })
      expect(rules.find(rule => rule.agent.includes(bob))).toMatchObject({
        accessTo: [container], default: [container], mode: ['Read']
      })
      expect(rules.every(rule => rule.condition.length === 1)).toBe(true)
    })

    it.each([false, true])('preserves every condition when editing multiple shared file rules (inherited: %s)', async inherited => {
      const file = `${root}note.ttl`
      const target = inherited ? `acl:default <${root}>` : `acl:accessTo <${file}>`
      const source = `${rootACL}
        <#first> a acl:Authorization; ${target};
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read;
          acl:condition [ acl:description "first" ].
        <#second> a acl:Authorization; ${target};
          acl:agent <${alice}>; acl:mode acl:Append;
          acl:condition <#condition>.
        <#condition> acl:description "second".`
      const logic = sharingLogic(file, inherited ? undefined : source, source)
      const context = await logic.findEffectiveAcl(file)
      const plan = await logic.planGrant(file, subject, ['Read', 'Write'])
      const rules = authorizationsFromDataset(applyAclPlan(inherited ? [] : context.dataset, plan), {})
      const selected = rules.filter(rule => rule.agent.includes(alice))
      expect(selected).toHaveLength(2)
      expect(selected.every(rule => rule.mode.join('|') === 'Read|Write' && rule.default.length === 0)).toBe(true)
      expect(selected.flatMap(rule => rule.condition.flatMap(condition => condition.properties[ACL + 'description']))).toEqual(['first', 'second'])
      expect(rules.find(rule => rule.agent.includes(bob))).toMatchObject({ accessTo: [file], mode: ['Read'] })
    })

    it.each([
      ['file', false], ['file', true], ['folder', false], ['folder', true]
    ] as const)('keeps conditioned and unconditioned grants distinct on a %s (inherited: %s)', async (kind, inherited) => {
      const resource = kind === 'file' ? `${root}note.ttl` : container
      const target = inherited
        ? `acl:default <${root}>`
        : `acl:accessTo <${resource}>${kind === 'folder' ? `; acl:default <${resource}>` : ''}`
      const source = `${rootACL}
        <#restricted> a acl:Authorization; ${target};
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read;
          acl:condition <#client>.
        <#client> a acl:ClientCondition; acl:client <https://client.example/>.
        <#unrestricted> a acl:Authorization; ${target};
          acl:agent <${alice}>; acl:mode acl:Append.`
      const logic = sharingLogic(resource, inherited ? undefined : source, source)
      const context = await logic.findEffectiveAcl(resource)
      const plan = kind === 'folder'
        ? await logic.planChangeContainerAccess(resource, subject, {
          previousScope: 'folder+contents', scope: 'folder+contents', modes: ['Read', 'Write']
        })
        : await logic.planGrant(resource, subject, ['Read', 'Write'])
      const rules = authorizationsFromDataset(applyAclPlan(inherited ? [] : context.dataset, plan), {})
      const selected = rules.filter(rule => rule.agent.includes(alice) &&
        (rule.accessTo.includes(resource) || rule.default.includes(resource)))
      expect(selected).toHaveLength(2)
      expect(selected.every(rule => rule.mode.join('|') === 'Read|Write')).toBe(true)
      expect(selected.map(rule => rule.condition.length).sort()).toEqual([0, 1])
      expect(selected.flatMap(rule => rule.condition.flatMap(condition =>
        condition.properties[ACL + 'client']))).toEqual(['https://client.example/'])
      const bobRule = rules.find(rule => rule.agent.includes(bob) && rule.accessTo.includes(resource))
      expect(bobRule).toMatchObject({ mode: ['Read'] })
      expect(bobRule?.condition[0].properties[ACL + 'client']).toEqual(['https://client.example/'])
    })

    it.each([
      'planGrant',
      'planGrantContainer',
      'planGrantContainerAndContents',
      'planGrantContainerContents'
    ] as const)('rejects empty modes instead of splitting a shared grant through %s', async planner => {
      const acl = `@prefix acl: <${ACL}>.
        <#shared> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read, acl:Write.`
      await expect(sharingLogic(container, acl)[planner](container, subject, []))
        .rejects.toThrow(/at least one mode.*revoke/i)
    })

    it('replaces an existing contents-only Write grant when downgrading to combined Read', async () => {
      const acl = `@prefix acl: <${ACL}>.
        <#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read, acl:Write.`
      const logic = sharingLogic(container, acl)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planGrantContainerAndContents(container, subject, ['Read'])
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))
      expect(rules).toEqual([
        expect.objectContaining({ accessTo: [container], default: [container], mode: ['Read'] })
      ])
    })

    it.each(['folder', 'combined', 'separate', 'contents'] as const)('replaces only Alice in both scopes from %s rules', async layout => {
      const acl = `@prefix acl: <${ACL}>.
        <#shared> a acl:Authorization;
          ${layout !== 'contents' ? `acl:accessTo <${container}>, <${other}>;` : ''}
          ${layout === 'combined' || layout === 'contents' ? `acl:default <${container}>, <${other}>;` : ''}
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read, acl:Write.
        ${layout === 'separate' ? `<#contents> a acl:Authorization; acl:default <${container}>;
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read, acl:Write.` : ''}`
      const logic = sharingLogic(container, acl)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planGrantContainerAndContents(container, subject, ['Read'])
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      const modesFor = (iri: string, scope: 'accessTo' | 'default', target = container) =>
        [...new Set(rules.filter(rule => rule.agent.includes(iri) && rule[scope].includes(target))
          .flatMap(rule => rule.mode))].sort()
      expect(modesFor(alice, 'accessTo')).toEqual(['Read'])
      expect(modesFor(alice, 'default')).toEqual(['Read'])
      expect(modesFor(bob, 'accessTo')).toEqual(layout === 'contents' ? [] : ['Read', 'Write'])
      expect(modesFor(bob, 'default')).toEqual(layout === 'folder' ? [] : ['Read', 'Write'])
      expect(modesFor(alice, 'accessTo', other)).toEqual(layout === 'contents' ? [] : ['Read', 'Write'])
      expect(modesFor(alice, 'default', other)).toEqual(layout === 'combined' || layout === 'contents' ? ['Read', 'Write'] : [])
    })

    it.each([
      ['planGrant', 'contents'],
      ['planGrant', 'target'],
      ['planGrant', 'both'],
      ['planGrantContainer', 'contents'],
      ['planGrantContainer', 'target'],
      ['planGrantContainer', 'both']
    ] as const)('isolates single-subject rules through %s with extra %s scope', async (planner, extra) => {
      const accessTo = extra === 'contents' ? `<${container}>` : `<${container}>, <${other}>`
      const defaults = extra === 'target' ? '' : `acl:default <${container}>, <${other}>;`
      const acl = `@prefix acl: <${ACL}>.
        <#alice> a acl:Authorization; acl:accessTo ${accessTo};
          ${defaults} acl:agent <${alice}>; acl:mode acl:Read.`
      const logic = sharingLogic(container, acl)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic[planner](container, subject, ['Read', 'Write'])
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
        .filter(rule => rule.agent.includes(alice))
      expect(rules.filter(rule => rule.accessTo.includes(container))).toEqual([
        expect.objectContaining({ accessTo: [container], default: [], mode: ['Read', 'Write'] })
      ])
      expect(rules.filter(rule => rule.default.includes(container) || rule.accessTo.includes(other))).toEqual([
        expect.objectContaining({
          accessTo: extra === 'contents' ? [] : [other],
          default: extra === 'target' ? [] : [container, other],
          mode: ['Read']
        })
      ])
    })

    it.each([
      ['named', 'planGrantContainerAndContents'],
      ['blank', 'planGrantContainerAndContents'],
      ['named', 'planGrantContainerContents'],
      ['blank', 'planGrantContainerContents']
    ] as const)('keeps %s conditions when extending a folder-only rule through %s', async (kind, planner) => {
      const condition = kind === 'named' ? '<#client>' : '_:client'
      const acl = `@prefix acl: <${ACL}>.
        <#alice> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>; acl:mode acl:Read; acl:condition ${condition}.
        ${condition} a acl:ClientCondition; acl:client <https://client.example/>.`
      const logic = sharingLogic(container, acl)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic[planner](container, subject, ['Read', 'Write'])
      const result = applyAclPlan(context.dataset, plan)
      const rules = authorizationsFromDataset(result, {}).filter(rule => rule.agent.includes(alice))
      expect(rules).toHaveLength(planner === 'planGrantContainerContents' ? 2 : 1)
      expect(rules.find(rule => rule.default.includes(container))).toMatchObject({
        accessTo: planner === 'planGrantContainerContents' ? [] : [container],
        default: [container], mode: ['Read', 'Write'],
        condition: context.authorizations[0].condition
      })
      if (planner === 'planGrantContainerContents') {
        expect(rules.find(rule => rule.accessTo.includes(container))).toMatchObject({
          default: [], mode: ['Read'], condition: context.authorizations[0].condition
        })
      }
      for (const statement of context.dataset.filter(statement => statement.predicate.value === ACL + 'client')) {
        expect(result.some(candidate => candidate.equals(statement))).toBe(true)
      }
    })

    it('updates separate scope conditions without applying either condition to the other scope', async () => {
      const acl = `@prefix acl: <${ACL}>.
        <#folder> a acl:Authorization; acl:accessTo <${container}>; acl:agent <${alice}>;
          acl:mode acl:Read, acl:Write; acl:condition <#folder-client>.
        <#contents> a acl:Authorization; acl:default <${container}>; acl:agent <${alice}>;
          acl:mode acl:Read, acl:Write; acl:condition <#contents-client>.
        <#folder-client> a acl:ClientCondition; acl:client <https://folder.example/>.
        <#contents-client> a acl:ClientCondition; acl:client <https://contents.example/>.`
      const logic = sharingLogic(container, acl)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planGrantContainerAndContents(container, subject, ['Read'])
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      expect(rules).toHaveLength(2)
      expect(rules.find(rule => rule.accessTo.includes(container))).toMatchObject({
        default: [], mode: ['Read'], condition: context.authorizations[0].condition
      })
      expect(rules.find(rule => rule.default.includes(container))).toMatchObject({
        accessTo: [], mode: ['Read'], condition: context.authorizations[1].condition
      })
    })

    it.each(['distinct', 'indistinguishable', 'nested'] as const)('serializes a uniquely applicable patch with %s condition descriptions', async kind => {
      const acl = `@prefix acl: <${ACL}>.
        <#shared> a acl:Authorization; acl:accessTo <${container}>; acl:default <${container}>;
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read, acl:Write;
          acl:condition _:client, <#named-client>, _:other.
        _:client a acl:ClientCondition; acl:client <https://client.example/>;
          acl:description "client only"@en ${kind === 'nested' ? '; <https://example.com/detail> [ <https://example.com/value> "nested" ]' : ''}.
        <#named-client> a acl:ClientCondition; acl:client <https://${kind === 'distinct' ? 'named' : 'client'}.example/>;
          acl:description "client only"@en.
        _:other a acl:IssuerCondition; acl:issuer <https://issuer.example/>.`
      const logic = sharingLogic(container, acl)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planGrantContainerAndContents(container, subject, ['Read'])
      if (kind === 'distinct') expect(plan.where?.length).toBeGreaterThan(0)
      else expect(plan.where).toBeUndefined()
      const result = applyAclPlan(context.dataset, plan)
      const rules = authorizationsFromDataset(result, {})
      const aliceRules = rules.filter(rule => rule.agent.includes(alice))
      const bobRules = rules.filter(rule => rule.agent.includes(bob))
      expect(aliceRules).toHaveLength(1)
      expect(bobRules).toHaveLength(1)
      expect(aliceRules[0].mode).toEqual(['Read'])
      expect(bobRules[0].mode).toEqual(['Read', 'Write'])
      const descriptions = (conditions: typeof aliceRules[0]['condition']) => conditions.map(condition =>
        Object.fromEntries(Object.entries(condition.properties).filter(([predicate]) =>
          predicate !== 'https://example.com/detail')))
      expect(descriptions(aliceRules[0].condition)).toEqual(descriptions(context.authorizations[0].condition))
      expect(bobRules[0].condition).toEqual(context.authorizations[0].condition)
      if (kind !== 'distinct') {
        expect(plan.deletes).toHaveLength(1)
        expect(plan.deletes[0].equals(
          quad(namedNode(context.authorizations[0].id), namedNode(ACL + 'agent'), namedNode(alice))
        )).toBe(true)
      }
      if (kind === 'nested') {
        const detail = result.find(statement =>
          statement.predicate.value === 'https://example.com/detail' && statement.subject.termType === 'NamedNode')!
        expect(detail.object.termType).toBe('NamedNode')
        expect(result.some(statement => statement.subject.equals(detail.object) &&
          statement.predicate.value === 'https://example.com/value' && statement.object.value === 'nested')).toBe(true)
      }
    })
  })

  it('adds the missing folder scope when combining access with an existing contents-only grant', async () => {
    const resource = container
    const alice = 'https://example.com/alice#me'
    const acl = `@prefix acl: <${ACL}>.
    <#contents> a acl:Authorization; acl:default <${resource}>;
      acl:agent <${alice}>; acl:mode acl:Read.`
    const plan = await sharingLogic(resource, acl)
    .planGrantContainerAndContents(resource, { type: 'agent', iri: alice }, ['Read', 'Write'])
    const aliceRules = authorizationsFromDataset([...plan.inserts], {})
    .filter(rule => rule.agent.includes(alice))
    expect(aliceRules).toEqual(expect.arrayContaining([
    expect.objectContaining({
      accessTo: [resource],
      default: [resource],
      mode: ['Read', 'Write']
    })
    ]))
  })

  it('removes inherited contents access while retaining folder access', async () => {
    const alice = 'https://example.com/alice#me'
    const inherited = `@prefix acl: <${ACL}>.
      <#alice> a acl:Authorization; acl:default <${root}>;
        acl:agent <${alice}>; acl:mode acl:Read.`
    const plan = await sharingLogic(container, undefined, inherited)
      .planRevokeContainerContents(container, { type: 'agent', iri: alice })
    expect(accessFor(plan, container)).toEqual([expect.objectContaining({
      agent: [alice], accessTo: [container], default: [], mode: ['Read']
    })])
  })

  it('rejects the container-only grant API for files', async () => {
    const resource = sym('https://example.com/file.ttl')

    vi.mocked(findEffectiveACL).mockResolvedValue({ resource: resource.value, authorizations: [] } as any)

    await expect(aclLogic.planGrantContainer(resource, { type: 'agent', iri: 'https://example.com/me' } as any, ['Read']))
      .rejects.toThrow('Expected a container URL')
  })

  it('resets a resource ACL without deleting an inherited parent ACL', async () => {
    const resource = sym('https://example.com/container/file.ttl')
    const response = new Response(null, { status: 204 })
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: 'https://example.com/container/file.ttl.acl',
      authorizations: []
    } as any)
    store.fetcher._fetch.mockResolvedValue(response)

    await expect(aclLogic.resetToDefault(resource)).resolves.toBe(response)
    expect(store.fetcher._fetch).toHaveBeenCalledWith(
      'https://example.com/container/file.ttl.acl',
      { method: 'DELETE' }
    )
  })

  it('identifies storage roots as protected resources', () => {
    const resource = sym('https://example.com/alice/')
    store.holds.mockReturnValue(true)

    expect(aclLogic.isProtectedResource(resource)).toBe(true)
    store.holds.mockReturnValue(false)
    expect(aclLogic.isProtectedResource(sym('https://example.com/alice/file.ttl'))).toBe(false)
  })

  it('rejects resetting a protected storage resource', async () => {
    const resource = sym('https://example.com/alice/')
    store.holds.mockReturnValue(true)
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      authorizations: []
    } as any)

    await expect(aclLogic.resetToDefault(resource)).rejects.toThrow('protected storage resource')
    expect(store.fetcher._fetch).not.toHaveBeenCalled()
  })

  it('rejects applying access to protected storage contents', async () => {
    const resource = sym('https://example.com/alice/')
    store.holds.mockReturnValue(true)
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      authorizations: []
    } as any)

    await expect(aclLogic.planGrantContainerContents(resource, {
      type: 'agent',
      iri: 'https://example.com/profile/card#me'
    } as any, ['Read'])).rejects.toThrow('protected storage resource')
  })

  it('removes only a direct subject acl:default authorization', async () => {
    const resource = sym('https://example.com/alice/')
    const subject = { type: 'agent', iri: 'https://example.com/person#me' }
    const authorization = namedNode('https://example.com/alice/.acl#person')
    const accessTo = quad(authorization, namedNode(ACL + 'accessTo'), resource)
    const defaultRule = quad(authorization, namedNode(ACL + 'default'), resource)
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: false,
      authorizations: [{ id: authorization.value, agent: [subject.iri], agentClass: [], agentGroup: [], origin: [], mode: ['Read'], default: [resource.value], accessTo: [resource.value], condition: [], blankNode: false }],
      dataset: [accessTo, defaultRule]
    } as any)

    const plan = await aclLogic.planRevokeContainerContents(resource, subject as any)
    console.log(plan.inserts)
    expect(plan.deletes).toEqual([defaultRule])
    expect(plan.deletes).not.toContain(accessTo)
    expect(plan.inserts).toEqual([])
  })

  it('splits a shared contents authorization when downgrading one subject', async () => {
    const resource = sym('https://example.com/alice/')
    const alice = 'https://example.com/alice#me'
    const bob = 'https://example.com/bob#me'
    const authorization = namedNode('https://example.com/alice/.acl#shared')
    const condition = namedNode('https://example.com/alice/.acl#trusted-client')
    const statements = [
      quad(authorization, namedNode(ACL + 'type'), namedNode(ACL + 'Authorization')),
      quad(authorization, namedNode(ACL + 'condition'), condition),
      quad(authorization, namedNode(ACL + 'default'), resource),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(alice)),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(bob)),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Read')),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Write')),
      quad(condition, namedNode(ACL + 'description'), literal('trusted client only', 'en'))
    ]
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: false,
      authorizations: [{
        id: authorization.value,
        agent: [alice, bob],
        agentClass: [],
        agentGroup: [],
        origin: [],
        mode: ['Read', 'Write'],
        default: [resource.value],
        accessTo: [],
        condition: [{
          id: condition.value,
          blankNode: false,
          properties: { [ACL + 'description']: ['trusted client only'] }
        }],
        blankNode: false
      }],
      dataset: statements
    } as any)

    const plan = await aclLogic.planGrantContainerContents(resource, { type: 'agent', iri: alice }, ['Read'])
    expect(plan.deletes).toEqual(statements.filter(statement => statement.subject.equals(authorization)))

    const aliceRule = plan.inserts.find(statement =>
      statement.predicate.value === ACL + 'agent' && statement.object.value === alice)?.subject
    const bobRule = plan.inserts.find(statement =>
      statement.predicate.value === ACL + 'agent' && statement.object.value === bob)?.subject
    expect(aliceRule).toBeDefined()
    expect(bobRule).toBeDefined()
    expect(plan.inserts.filter(statement => statement.subject.equals(aliceRule!))
      .some(statement => statement.predicate.value === ACL + 'mode' && statement.object.value === ACL + 'Read')).toBe(true)
    expect(plan.inserts.filter(statement => statement.subject.equals(aliceRule!))
      .some(statement => statement.predicate.value === ACL + 'mode' && statement.object.value === ACL + 'Write')).toBe(false)
    expect(plan.inserts.filter(statement => statement.subject.equals(bobRule!))
      .some(statement => statement.predicate.value === ACL + 'mode' && statement.object.value === ACL + 'Write')).toBe(true)
    expect(plan.inserts.filter(statement => statement.subject.equals(aliceRule!))
      .some(statement => statement.predicate.value === ACL + 'condition' && statement.object.equals(condition))).toBe(true)
    expect(plan.inserts.filter(statement => statement.subject.equals(bobRule!))
      .some(statement => statement.predicate.value === ACL + 'condition' && statement.object.equals(condition))).toBe(true)
  })

  it('processes every matching default authorization for a subject', async () => {
    const resource = sym('https://example.com/alice/')
    const alice = 'https://example.com/alice#me'
    const bob = 'https://example.com/bob#me'
    const carol = 'https://example.com/carol#me'
    const first = namedNode(resource.value + '.acl#alice-bob')
    const second = namedNode(resource.value + '.acl#alice-carol')
    const statements = [first, second].flatMap((authorization, index) => [
      quad(authorization, namedNode(ACL + 'type'), namedNode(ACL + 'Authorization')),
      quad(authorization, namedNode(ACL + 'default'), resource),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(alice)),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(index === 0 ? bob : carol)),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Read')),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Write'))
    ])
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: false,
      authorizations: [bob, carol].map((other, index) => ({
        id: [first, second][index].value,
        agent: [alice, other],
        agentClass: [],
        agentGroup: [],
        origin: [],
        mode: ['Read', 'Write'],
        default: [resource.value],
        accessTo: [],
        condition: [],
        blankNode: false
      })),
      dataset: statements
    } as any)

    const plan = await aclLogic.planGrantContainerContents(resource, { type: 'agent', iri: alice }, ['Read'])
    expect(plan.deletes).toEqual(statements)
    expect(plan.inserts.filter(statement =>
      statement.predicate.value === ACL + 'agent' &&
      [bob, carol].includes(statement.object.value))).toHaveLength(2)
    const aliceRules = new Set(plan.inserts
      .filter(statement => statement.predicate.value === ACL + 'agent' && statement.object.value === alice)
      .map(statement => statement.subject.value))
    expect(aliceRules).toHaveLength(2)
    for (const rule of aliceRules) {
      expect(plan.inserts.some(statement =>
        statement.subject.value === rule &&
        statement.predicate.value === ACL + 'mode' &&
        statement.object.value === ACL + 'Read')).toBe(true)
      expect(plan.inserts.some(statement =>
        statement.subject.value === rule &&
        statement.predicate.value === ACL + 'mode' &&
        statement.object.value === ACL + 'Write')).toBe(false)
    }
  })

  it('splits a single-subject folder-and-contents rule when changing contents access', async () => {
    const resource = sym('https://example.com/alice/')
    const alice = 'https://example.com/alice#me'
    const unrelatedFolder = 'https://example.com/other-folder/'
    const unrelatedContents = 'https://example.com/other/'
    const authorization = namedNode(resource.value + '.acl#alice')
    const statements = [
      quad(authorization, namedNode(ACL + 'type'), namedNode(ACL + 'Authorization')),
      quad(authorization, namedNode(ACL + 'accessTo'), resource),
      quad(authorization, namedNode(ACL + 'accessTo'), namedNode(unrelatedFolder)),
      quad(authorization, namedNode(ACL + 'default'), resource),
      quad(authorization, namedNode(ACL + 'default'), namedNode(unrelatedContents)),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(alice)),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Read')),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Write'))
    ]
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: false,
      authorizations: [{
        id: authorization.value,
        agent: [alice],
        agentClass: [],
        agentGroup: [],
        origin: [],
        mode: ['Read', 'Write'],
        accessTo: [resource.value, unrelatedFolder],
        default: [resource.value, unrelatedContents],
        condition: [],
        blankNode: false
      }],
      dataset: statements
    } as any)

    const plan = await aclLogic.planGrantContainerContents(resource, { type: 'agent', iri: alice }, ['Read'])
    expect(plan.deletes).toEqual(statements)
    const aliceRules = [...new Set(plan.inserts
      .filter(statement => statement.predicate.value === ACL + 'agent' && statement.object.value === alice)
      .map(statement => statement.subject.value))]
    expect(aliceRules).toHaveLength(2)
    const folderRule = aliceRules.find(rule => plan.inserts.some(statement =>
      statement.subject.value === rule &&
      statement.predicate.value === ACL + 'accessTo'))
    const contentsRule = aliceRules.find(rule => plan.inserts.some(statement =>
      statement.subject.value === rule &&
      statement.predicate.value === ACL + 'default' &&
      statement.object.value === resource.value))
    expect(folderRule).toBeDefined()
    expect(contentsRule).toBeDefined()
    expect(plan.inserts.some(statement =>
      statement.subject.value === folderRule &&
      statement.predicate.value === ACL + 'mode' &&
      statement.object.value === ACL + 'Write')).toBe(true)
    expect(plan.inserts.some(statement =>
      statement.subject.value === folderRule &&
      statement.predicate.value === ACL + 'accessTo' &&
      statement.object.value === unrelatedFolder)).toBe(true)
    expect(plan.inserts.some(statement =>
      statement.subject.value === folderRule &&
      statement.predicate.value === ACL + 'default' &&
      statement.object.value === unrelatedContents)).toBe(true)
    expect(plan.inserts.some(statement =>
      statement.subject.value === contentsRule &&
      statement.predicate.value === ACL + 'mode' &&
      statement.object.value === ACL + 'Write')).toBe(false)
  })

  it('allocates deterministic, collision-free IDs when splitting a shared authorization', async () => {
    const resource = sym('https://example.com/alice/')
    const alice = 'https://example.com/alice#me'
    const bob = 'https://example.com/bob#me'
    const aclResource = resource.value + '.acl'
    const authorization = namedNode(aclResource + '#shared')
    const statements = [
      quad(authorization, namedNode(ACL + 'type'), namedNode(ACL + 'Authorization')),
      quad(authorization, namedNode(ACL + 'default'), resource),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(alice)),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(bob)),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Read')),
      quad(namedNode(aclResource + '#split'), namedNode(ACL + 'type'), namedNode(ACL + 'Authorization')),
      quad(namedNode(aclResource + '#retained'), namedNode(ACL + 'type'), namedNode(ACL + 'Authorization'))
    ]
    const context = {
      resource: resource.value,
      defaultACLResource: aclResource,
      inherited: false,
      authorizations: [{
        id: authorization.value,
        agent: [alice, bob],
        agentClass: [],
        agentGroup: [],
        origin: [],
        mode: ['Read'],
        default: [resource.value],
        accessTo: [],
        condition: [],
        blankNode: false
      }],
      dataset: statements
    } as any
    vi.mocked(findEffectiveACL).mockResolvedValue(context)

    const first = await aclLogic.planGrantContainerContents(resource, { type: 'agent', iri: alice }, ['Read'])
    const second = await aclLogic.planGrantContainerContents(resource, { type: 'agent', iri: alice }, ['Read'])
    const insertedAuthorizationIds = (plan: PatchPlan) => [...new Set(plan.inserts
      .filter(statement =>
        statement.predicate.value === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' &&
        statement.object.value === ACL + 'Authorization')
      .map(statement => statement.subject.value))]

    expect(insertedAuthorizationIds(first)).toEqual([
      aclResource + '#retained-1',
      aclResource + '#split-1'
    ])
    expect(insertedAuthorizationIds(second)).toEqual(insertedAuthorizationIds(first))
  })

  it('preserves other subjects when revoking one subject from a shared contents authorization', async () => {
    const resource = sym('https://example.com/alice/')
    const alice = 'https://example.com/alice#me'
    const bob = 'https://example.com/bob#me'
    const authorization = namedNode('https://example.com/alice/.acl#shared')
    const statements = [
      quad(authorization, namedNode(ACL + 'type'), namedNode(ACL + 'Authorization')),
      quad(authorization, namedNode(ACL + 'default'), resource),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(alice)),
      quad(authorization, namedNode(ACL + 'agent'), namedNode(bob)),
      quad(authorization, namedNode(ACL + 'mode'), namedNode(ACL + 'Read'))
    ]
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: false,
      authorizations: [{
        id: authorization.value,
        agent: [alice, bob],
        agentClass: [],
        agentGroup: [],
        origin: [],
        mode: ['Read'],
        default: [resource.value],
        accessTo: [],
        condition: [],
        blankNode: false
      }],
      dataset: statements
    } as any)

    const plan = await aclLogic.planRevokeContainerContents(resource, { type: 'agent', iri: alice })
    expect(plan.deletes).toEqual(statements)
    expect(plan.inserts.some(statement =>
      statement.predicate.value === ACL + 'agent' && statement.object.value === bob
    )).toBe(true)
    expect(plan.inserts.some(statement =>
      statement.predicate.value === ACL + 'agent' && statement.object.value === alice
    )).toBe(false)
    expect(plan.inserts.some(statement =>
      statement.predicate.value === ACL + 'default' && statement.object.value === resource.value
    )).toBe(true)
  })

  it('keeps inherited folder access without an acl:default when revoking contents', async () => {
    const resource = sym('https://example.com/alice/')
    const subject = { type: 'agent', iri: 'https://example.com/person#me' }
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: true,
      authorizations: [{ id: 'https://example.com/.acl#person', agent: [subject.iri], agentClass: [], agentGroup: [], origin: [], mode: ['Read'], default: [resource.value], accessTo: [], condition: [], blankNode: false }],
      dataset: []
    } as any)

    const plan = await aclLogic.planRevokeContainerContents(resource, subject as any)
    expect(plan.deletes).toEqual([])
    // Inherited defaults cover the folder too; revoking contents keeps folder access only.
    expect(plan.inserts.some(statement => statement.predicate.value === ACL + 'accessTo')).toBe(true)
    expect(plan.inserts.some(statement => statement.predicate.value === ACL + 'default')).toBe(false)
  })

  it('rejects revoking contents when no default authorization exists', async () => {
    const resource = sym('https://example.com/alice/')
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      inherited: false,
      authorizations: [],
      dataset: []
    } as any)

    await expect(aclLogic.planRevokeContainerContents(resource, {
      type: 'agent',
      iri: 'https://example.com/person#me'
    } as any)).rejects.toThrow('No default authorization found')
  })

  it('rejects inherited contents revocation when only unrelated defaults match', async () => {
    const resource = sym('https://example.com/alice/')
    const subject = { type: 'agent', iri: 'https://example.com/person#me' }
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: true,
      authorizations: [{
        id: 'https://example.com/.acl#owner',
        agent: ['https://example.com/owner#me'],
        agentClass: [],
        agentGroup: [],
        origin: [],
        mode: ['Read'],
        default: [resource.value],
        accessTo: [],
        condition: [],
        blankNode: false
      }],
      dataset: []
    } as any)

    await expect(aclLogic.planRevokeContainerContents(resource, subject as any))
      .rejects.toThrow('No default authorization found')
  })

  it('keeps the last Control authorization on a protected resource', async () => {
    const resource = sym('https://example.com/alice/')
    const subject = { type: 'agent', iri: 'https://example.com/profile/card#me' }
    store.holds.mockReturnValue(true)
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: resource.value + '.acl',
      inherited: false,
      dataset: [],
      authorizations: [{
        id: resource.value + '.acl#owner',
        agent: [subject.iri],
        agentClass: [],
        agentGroup: [],
        origin: [],
        mode: ['Read', 'Write', 'Control'],
        accessTo: [resource.value],
        default: [],
        condition: [],
        blankNode: false
      }]
    } as any)

    const controlRule = namedNode(resource.value + '.acl#owner')
    const deletedControl = quad(controlRule, namedNode(ACL + 'mode'), namedNode(ACL + 'Control'))
    vi.mocked(planGrant).mockReturnValue({ target: resource.value + '.acl', deletes: [deletedControl], inserts: [] })
    vi.mocked(planRevoke).mockReturnValue({ target: resource.value + '.acl', deletes: [deletedControl], inserts: [] })
    await expect(aclLogic.planGrant(resource, subject as any, ['Read'])).rejects.toThrow('retain at least one Control')
    await expect(aclLogic.planRevoke(resource, subject as any)).rejects.toThrow('retain at least one Control')
  })

  it('does not count duplicate inherited Control rules as surviving control', async () => {
    const resource = sym('https://example.com/alice/')
    const subject = { type: 'agent', iri: 'https://example.com/profile/card#me' }
    store.holds.mockReturnValue(true)
    vi.mocked(findEffectiveACL).mockResolvedValue({
      resource: resource.value,
      defaultACLResource: 'https://example.com/.acl',
      inherited: true,
      dataset: [],
      authorizations: [
        {
          id: 'https://example.com/.acl#owner-folder',
          agent: [subject.iri],
          agentClass: [],
          agentGroup: [],
          origin: [],
          mode: ['Control'],
          accessTo: [resource.value],
          default: [],
          condition: [],
          blankNode: false
        },
        {
          id: 'https://example.com/.acl#owner-contents',
          agent: [subject.iri],
          agentClass: [],
          agentGroup: [],
          origin: [],
          mode: ['Control'],
          accessTo: [],
          default: [resource.value],
          condition: [],
          blankNode: false
        }
      ]
    } as any)
    vi.mocked(planRevoke).mockImplementation(actualPlanRevoke as any)

    await expect(aclLogic.planRevoke(resource, subject as any)).rejects.toThrow('retain at least one Control')
  })

  it('delegates planPublicRead through the effective ACL context', async () => {
    const resource = sym('https://example.com/resource.ttl')
    const plan = { updates: [] }

    vi.mocked(findEffectiveACL).mockResolvedValue({ resource: resource.value, authorizations: [] } as any)
    vi.mocked(planPublicRead).mockReturnValue(plan as any)
    store.fetcher._fetch.mockResolvedValue(new Response('', { status: 200 }))

    await expect(aclLogic.planPublicRead(resource, true)).resolves.toBe(plan)
    expect(planPublicRead).toHaveBeenCalledWith(expect.objectContaining({ authorizations: [] }), true)
  })

  it('delegates planRevoke through the effective ACL context', async () => {
    const resource = sym('https://example.com/resource.ttl')
    const subject = { type: 'agent', iri: 'https://example.com/profile/card#me' }
    const plan = { target: 'https://example.com/resource.ttl.acl', deletes: [], inserts: [] }

    vi.mocked(findEffectiveACL).mockResolvedValue({ resource: resource.value, authorizations: [] } as any)
    vi.mocked(planRevoke).mockReturnValue(plan as any)
    store.fetcher._fetch.mockResolvedValue(new Response('', { status: 200 }))

    await expect(aclLogic.planRevoke(resource, subject as any)).resolves.toBe(plan)
    expect(planRevoke).toHaveBeenCalledWith(expect.objectContaining({ authorizations: [] }), subject)
  })

  it('applies a patch plan with the store fetcher', async () => {
    const plan = { target: 'https://example.com/resource.ttl.acl', deletes: [], inserts: [] }
    const response = new Response('ok', { status: 200 })

    store.fetcher._fetch.mockResolvedValue(new Response('', { status: 200 }))
    vi.mocked(applyPlan).mockResolvedValue(response)

    await expect(aclLogic.applyPlan(plan as any)).resolves.toBe(response)
    expect(applyPlan).toHaveBeenCalledWith(plan, expect.objectContaining({ fetch: expect.any(Function) }))
  })

  it('throws when the store cannot supply a fetch function', async () => {
    const resource = sym('https://example.com/resource.ttl')
    store.fetcher = { _fetch: vi.fn(), load: vi.fn(), webOperation: vi.fn(), unload: vi.fn() } as any
    delete (store.fetcher as any).fetch
    delete (store.fetcher as any)._fetch

    await expect(aclLogic.findEffectiveAcl(resource)).rejects.toThrow('Cannot find effective ACL, store has no fetcher')
  })

  it('only classifies bare HTTP(S) origins as origin subjects', async () => {
    store.findTypeURIs = vi.fn(() => ({})) as any

    await expect(aclLogic.classifyAccessControlSubject('https://example.com/')).resolves.toEqual({
      kind: 'origin',
      subjectValue: 'https://example.com'
    })

    await expect(aclLogic.classifyAccessControlSubject('https://example.com/?tenant=a')).resolves.toBeUndefined()
    await expect(aclLogic.classifyAccessControlSubject('https://user:password@example.com/')).resolves.toBeUndefined()
    await expect(aclLogic.classifyAccessControlSubject('file:///')).resolves.toBeUndefined()
  })

  it('classifies vcard groups as agentGroup subjects', async () => {
    store.findTypeURIs = vi.fn(() => ({
      'http://www.w3.org/2006/vcard/ns#Group': true
    })) as any

    await expect(aclLogic.classifyAccessControlSubject('https://example.com/group.ttl')).resolves.toEqual({
      kind: 'agentGroup',
      subjectValue: 'https://example.com/group.ttl'
    })
  })

  describe('container sharing ACL inheritance', () => {
    function inheritedContext(resource: string, authorizations: any[], dataset: Quad[] = []) {
      return {
        resource,
        defaultACLResource: resource + '.acl',
        effectiveACLResource: root + '.acl',
        effectiveContainer: root,
        inherited: true,
        authorizations,
        dataset
      } as any
    }

    function quadsFor(plan: PatchPlan, subject: string, predicate: string) {
      return plan.inserts.filter(statement =>
        statement.predicate.value === predicate && statement.object.value === subject)
    }

    it('materializes an inherited folder-only grant with only acl:accessTo', async () => {
      const resource = sym('https://example.com/folder-only/')
      const subject = { type: 'agent' as const, iri: 'https://example.com/viewer#me' }
      vi.mocked(findEffectiveACL).mockResolvedValue(inheritedContext(resource.value, [{
        id: 'https://example.com/.acl#owner',
        agent: ['https://example.com/owner#me'], agentClass: [], agentGroup: [], origin: [],
        mode: ['Read', 'Write'], default: [resource.value], accessTo: [resource.value],
        condition: [], blankNode: false
      }]))

      const plan = await aclLogic.planGrantContainer(resource, subject, ['Read'])
      const subjectRule = quadsFor(plan, subject.iri, ACL + 'agent')[0].subject.value
      expect(quadsFor(plan, resource.value, ACL + 'accessTo').some(q => q.subject.value === subjectRule)).toBe(true)
      expect(quadsFor(plan, resource.value, ACL + 'default').some(q => q.subject.value === subjectRule)).toBe(false)
    })

    it('preserves supported conditions while materializing an inherited authorization', async () => {
      const resource = sym('https://example.com/conditioned/')
      const subject = { type: 'agent' as const, iri: 'https://example.com/owner#me' }
      const authorization = namedNode('https://example.com/.acl#conditioned')
      const condition = namedNode('https://example.com/.acl#condition-1')
      const conditionType = namedNode(ACL + 'ClientCondition')
      const conditionClient = namedNode(ACL + 'client')
      const conditionValue = namedNode('https://example.com/client')
      const dataset = [
        quad(authorization, namedNode(ACL + 'condition'), condition),
        quad(condition, namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), conditionType),
        quad(condition, conditionClient, conditionValue)
      ]
      vi.mocked(findEffectiveACL).mockResolvedValue(inheritedContext(resource.value, [{
        id: authorization.value,
        agent: [subject.iri], agentClass: [], agentGroup: [], origin: [],
        mode: ['Read'], default: [root], accessTo: [],
        condition: [{
          id: condition.value,
          blankNode: false,
          properties: {
            [conditionClient.value]: [conditionValue.value]
          }
        }]
      }], dataset))

      const plan = await aclLogic.planGrantContainer(resource, subject, ['Read', 'Write'])
      expect(plan.inserts.some(statement =>
        statement.predicate.value === ACL + 'condition'
      )).toBe(true)
      expect(plan.inserts.some(statement =>
        statement.predicate.value === conditionClient.value &&
        statement.object.value === conditionValue.value
      )).toBe(true)
      const replacementRules = new Set(plan.inserts
        .filter(statement =>
          statement.predicate.value === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' &&
          statement.object.value === ACL + 'Authorization')
        .map(statement => statement.subject.value))
      for (const rule of replacementRules) {
        expect(plan.inserts.some(statement =>
          statement.subject.value === rule &&
          statement.predicate.value === ACL + 'condition')).toBe(true)
      }
    })

    it('rejects unsupported condition properties instead of silently dropping them', async () => {
      const resource = sym('https://example.com/unsupported-condition/')
      const subject = { type: 'agent' as const, iri: 'https://example.com/owner#me' }
      vi.mocked(findEffectiveACL).mockResolvedValue(inheritedContext(resource.value, [{
        id: 'https://example.com/.acl#unsupported-condition',
        agent: [subject.iri], agentClass: [], agentGroup: [], origin: [],
        mode: ['Read'], default: [root], accessTo: [],
        condition: [{
          id: 'https://example.com/.acl#condition-unsupported',
          blankNode: false,
          properties: {
            'https://example.com/unsupported-condition-property': ['https://example.com/value']
          }
        }]
      }]))

      await expect(aclLogic.planGrantContainer(resource, subject, ['Read', 'Write']))
        .rejects.toThrow('Unsupported ACL condition')
    })

    it('materializes an inherited contents-only grant with only acl:default', async () => {
      const resource = sym('https://example.com/contents-only/')
      const subject = { type: 'agent' as const, iri: 'https://example.com/viewer#me' }
      vi.mocked(findEffectiveACL).mockResolvedValue(inheritedContext(resource.value, [{
        id: 'https://example.com/.acl#owner',
        agent: ['https://example.com/owner#me'], agentClass: [], agentGroup: [], origin: [],
        mode: ['Read'], default: [resource.value], accessTo: [], condition: [], blankNode: false
      }]))

      const plan = await aclLogic.planGrantContainerContents(resource, subject, ['Read'])
      const subjectRule = quadsFor(plan, subject.iri, ACL + 'agent')[0].subject.value
      expect(quadsFor(plan, resource.value, ACL + 'default').some(q => q.subject.value === subjectRule)).toBe(true)
      expect(quadsFor(plan, resource.value, ACL + 'accessTo').some(q => q.subject.value === subjectRule)).toBe(false)
    })

    it('preserves inherited folder+contents grants while adding a scoped grant', async () => {
      const resource = sym('https://example.com/folder-and-contents/')
      const subject = { type: 'agent' as const, iri: 'https://example.com/viewer#me' }
      const owner = 'https://example.com/owner#me'
      vi.mocked(findEffectiveACL).mockResolvedValue(inheritedContext(resource.value, [{
        id: 'https://example.com/.acl#owner',
        agent: [owner], agentClass: [], agentGroup: [], origin: [],
        mode: ['Read', 'Write'], default: [resource.value], accessTo: [resource.value],
        condition: [], blankNode: false
      }]))

      const plan = await aclLogic.planGrantContainer(resource, subject, ['Read'])
      const ownerRule = quadsFor(plan, owner, ACL + 'agent')[0].subject.value
      expect(quadsFor(plan, resource.value, ACL + 'accessTo').some(q => q.subject.value === ownerRule)).toBe(true)
      expect(quadsFor(plan, resource.value, ACL + 'default').some(q => q.subject.value === ownerRule)).toBe(true)
    })

    it('clones inherited acl:condition descriptions and avoids authorization ID collisions', async () => {
      const resource = sym('https://example.com/conditioned/')
      const subject = { type: 'agent' as const, iri: 'https://example.com/viewer#me' }
      const collidingId = resource.value + '.acl#inherited-1'
      const conditionId = 'https://example.com/.acl#client-condition'
      const conditionNode = namedNode(conditionId)
      const description = literal('only from the trusted client', 'en')
      vi.mocked(findEffectiveACL).mockResolvedValue(inheritedContext(resource.value, [{
        id: collidingId,
        agent: ['https://example.com/owner#me'], agentClass: [], agentGroup: [], origin: [],
        mode: ['Read'], default: [resource.value], accessTo: [resource.value],
        condition: [{
          id: conditionId, blankNode: false,
          properties: {
            [ACL + 'ClientCondition']: ['https://example.com/client'],
            [ACL + 'description']: ['only from the trusted client']
          }
        }],
        blankNode: false
      }], [
        quad(namedNode(collidingId), namedNode(ACL + 'Authorization'), namedNode(ACL + 'Authorization')),
        quad(conditionNode, namedNode(ACL + 'ClientCondition'), namedNode('https://example.com/client')),
        quad(conditionNode, namedNode(ACL + 'description'), description)
      ]))

      const plan = await aclLogic.planGrantContainer(resource, subject, ['Read'])
      const ruleIds = new Set(plan.inserts
        .filter(statement => statement.predicate.value === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' &&
          statement.object.value === ACL + 'Authorization')
        .map(statement => statement.subject.value))
      expect(ruleIds.has(collidingId)).toBe(false)
      expect(ruleIds.size).toBe(2)
      expect(plan.inserts.some(statement =>
        statement.predicate.value === ACL + 'condition' &&
        statement.object.value !== conditionId)).toBe(true)
      const descriptionStatement = plan.inserts.find(statement =>
        statement.predicate.value === ACL + 'description')
      if (!descriptionStatement || descriptionStatement.object.termType !== 'Literal') {
        throw new Error('Expected the cloned description to remain an RDF literal')
      }
      expect(descriptionStatement.object.value).toBe(description.value)
      expect(descriptionStatement.object.language).toBe('en')
    })

    it('preserves inherited default access when materializing a contents-only grant', async () => {
      const resource = sym('https://example.com/parent/')
      const ownerSubject = 'https://example.com/owner#me'
      const subject = { type: 'agent' as const, iri: 'https://example.com/viewer#me' }
      vi.mocked(findEffectiveACL).mockResolvedValue({
        resource: resource.value,
        defaultACLResource: resource.value + '.acl',
        inherited: true,
        authorizations: [
          { id: 'https://example.com/.acl#owner', agent: [ownerSubject], agentClass: [], agentGroup: [], origin: [], mode: ['Read', 'Write', 'Control'], default: [resource.value], accessTo: [], condition: [], blankNode: false }
        ],
        dataset: []
      } as any)

      const plan = await aclLogic.planGrantContainerContents(resource, subject, ['Read'])
      const ownerRule = plan.inserts.find(statement =>
        statement.predicate.value === ACL + 'agent' &&
        statement.object.value === ownerSubject)?.subject.value
      expect(ownerRule).toBeDefined()
      expect(plan.inserts.filter(statement => statement.subject.value === ownerRule && statement.predicate.value === ACL + 'default')).toHaveLength(1)
      expect(plan.inserts.filter(statement => statement.subject.value === ownerRule && statement.predicate.value === ACL + 'mode')).toHaveLength(3)
      expect(plan.inserts.some(statement =>
        statement.predicate.value === ACL + 'accessTo' &&
        statement.object.value === resource.value &&
        statement.object.value === resource.value &&
        statement.subject.value.includes('inherited-new'))).toBe(false)
      expect(plan.inserts.some(statement =>
        statement.predicate.value === ACL + 'default' &&
        statement.object.value === resource.value &&
        statement.object.value === resource.value)).toBe(true)
    })

    it('supports an explicit container-only grant without adding a default', async () => {
      const plan = await sharingLogic(container).planGrantContainer(container, Public, ['Read'])
      const publicRule = plan.inserts.find(statement =>
        statement.predicate.value === ACL + 'agentClass' &&
        statement.object.value === Public.iri)?.subject.value
      expect(publicRule).toBeDefined()
      expect(plan.inserts.some(statement =>
        statement.predicate.value === ACL + 'default' &&
        statement.object.value === container &&
        statement.subject.value === publicRule
      )).toBe(false)
    })

    it('supports an explicit contents-only grant without adding accessTo', async () => {
      const plan = await sharingLogic(container).planGrantContainerContents(container, Public, ['Read'])
      const publicRule = plan.inserts.find(statement =>
        statement.predicate.value === ACL + 'agentClass' &&
        statement.object.value === Public.iri)?.subject.value
      expect(publicRule).toBeDefined()
      expect(plan.inserts.some(statement =>
        statement.subject.value === publicRule &&
        statement.predicate.value === ACL + 'default' &&
        statement.object.value === container
      )).toBe(true)
      expect(plan.inserts.some(statement =>
        statement.subject.value === publicRule &&
        statement.predicate.value === ACL + 'accessTo' &&
        statement.object.value === container
      )).toBe(false)
    })

    it('allocates a deterministic ID for a new direct contents authorization', async () => {
      const resource = sym('https://example.com/alice/')
      const aclResource = resource.value + '.acl'
      vi.mocked(findEffectiveACL).mockResolvedValue({
        resource: resource.value,
        defaultACLResource: aclResource,
        inherited: false,
        authorizations: [],
        dataset: [
          quad(namedNode(aclResource + '#contents'), namedNode(ACL + 'type'), namedNode(ACL + 'Authorization'))
        ]
      } as any)

      const subject = { type: 'agent' as const, iri: 'https://example.com/person#me' }
      const first = await aclLogic.planGrantContainerContents(resource, subject, ['Read'])
      const second = await aclLogic.planGrantContainerContents(resource, subject, ['Read'])

      expect(first.inserts[0]?.subject.value).toBe(aclResource + '#contents-1')
      expect(second.inserts.map(statement => statement.subject.value))
        .toEqual(first.inserts.map(statement => statement.subject.value))
    })

    it('keeps the inherited owner on the folder itself when materializing a first ACL', async () => {
      const sharonRootACL = rootACL + `
<#public> a acl:Authorization;
    acl:accessTo <./>;
    acl:agentClass <http://xmlns.com/foaf/0.1/Agent>; acl:mode acl:Read.`
      for (const planner of ['planGrantContainer', 'planGrantContainerContents', 'planGrantContainerAndContents'] as const) {
        const plan = await sharingLogic(container, undefined, sharonRootACL)[planner](container, { type: 'agent', iri: 'https://example.com/friend#me' }, ['Read'])
        const ownerRule = plan.inserts.find(statement =>
          statement.predicate.value === ACL + 'agent' &&
          statement.object.value === owner)?.subject.value
        expect(ownerRule, planner).toBeDefined()
        const ownerQuads = plan.inserts.filter(statement => statement.subject.value === ownerRule)
        expect(ownerQuads.some(q => q.predicate.value === ACL + 'accessTo' && q.object.value === container), planner).toBe(true)
        expect(ownerQuads.some(q => q.predicate.value === ACL + 'default' && q.object.value === container), planner).toBe(true)
        expect(ownerQuads.some(q => q.predicate.value === ACL + 'mode' && q.object.value === ACL + 'Control'), planner).toBe(true)
        // The root public rule is accessTo-only on the parent, so it is not inherited.
        expect(plan.inserts.some(q => q.predicate.value === ACL + 'agentClass' && q.object.value === Public.iri), planner).toBe(false)
      }
    })

    it('writes accessTo and default for an inherited folder+contents grant', async () => {
      const friend = 'https://example.com/friend#me'
      const plan = await sharingLogic(container).planGrantContainerAndContents(container, { type: 'agent', iri: friend }, ['Read'])
      const friendRule = plan.inserts.find(statement =>
        statement.predicate.value === ACL + 'agent' &&
        statement.object.value === friend)?.subject.value
      const friendQuads = plan.inserts.filter(statement => statement.subject.value === friendRule)
      expect(friendQuads.some(q => q.predicate.value === ACL + 'accessTo' && q.object.value === container)).toBe(true)
      expect(friendQuads.some(q => q.predicate.value === ACL + 'default' && q.object.value === container)).toBe(true)
    })

    it('replaces an inherited subject rule instead of dropping it on a folder+contents grant', async () => {
      const resource = sym('https://example.com/shared/')
      const viewer = 'https://example.com/viewer#me'
      vi.mocked(findEffectiveACL).mockResolvedValue(inheritedContext(resource.value, [{
        id: 'https://example.com/.acl#viewer',
        agent: [viewer], agentClass: [], agentGroup: [], origin: [],
        mode: ['Read'], default: ['https://example.com/'], accessTo: ['https://example.com/'],
        condition: [], blankNode: false
      }]))

      const plan = await aclLogic.planGrantContainerAndContents(resource, { type: 'agent', iri: viewer }, ['Read', 'Write'])
      const viewerRules = plan.inserts.filter(q => q.predicate.value === ACL + 'agent' && q.object.value === viewer)
      expect(viewerRules).toHaveLength(1)
      const ruleQuads = plan.inserts.filter(q => q.subject.equals(viewerRules[0].subject))
      expect(ruleQuads.filter(q => q.predicate.value === ACL + 'mode').map(q => q.object.value).sort())
        .toEqual([ACL + 'Read', ACL + 'Write'])
      expect(ruleQuads.some(q => q.predicate.value === ACL + 'accessTo')).toBe(true)
      expect(ruleQuads.some(q => q.predicate.value === ACL + 'default')).toBe(true)
    })

    it('writes accessTo and default for a direct folder+contents grant', async () => {
      const plan = await sharingLogic(container, rootACL).planGrantContainerAndContents(container, Public, ['Read'])
      const publicRule = plan.inserts.find(statement =>
        statement.predicate.value === ACL + 'agentClass' &&
        statement.object.value === Public.iri)?.subject.value
      expect(publicRule).toBeDefined()
      const ruleQuads = plan.inserts.filter(q => q.subject.value === publicRule)
      expect(ruleQuads.some(q => q.predicate.value === ACL + 'accessTo' && q.object.value === container)).toBe(true)
      expect(ruleQuads.some(q => q.predicate.value === ACL + 'default' && q.object.value === container)).toBe(true)
    })

    it('preserves blank-node conditions when splitting a shared folder grant', async () => {
      const alice = 'https://example.com/alice#me'
      const bob = 'https://example.com/bob#me'
      const acl = `@prefix acl: <${ACL}>.
        <#shared> a acl:Authorization; acl:accessTo <${container}>;
          acl:agent <${alice}>, <${bob}>; acl:mode acl:Read;
          acl:condition [
            a acl:ClientCondition;
            acl:clientClass <http://xmlns.com/foaf/0.1/Agent>
          ].`
      const plan = await sharingLogic(container, acl)
        .planGrantContainer(container, { type: 'agent', iri: alice }, ['Read', 'Write'])
      const conditionDeletes = plan.deletes.filter(statement => statement.predicate.value === ACL + 'condition')
      const conditionInserts = plan.inserts.filter(statement => statement.predicate.value === ACL + 'condition')
      expect(plan.where).toEqual(expect.arrayContaining([
        expect.objectContaining({ predicate: expect.objectContaining({ value: ACL + 'condition' }) })
      ]))
      expect(conditionDeletes.every(statement => statement.object.termType === 'Variable')).toBe(true)
      expect(conditionInserts.length).toBeGreaterThan(0)
      expect(conditionInserts.every(statement => statement.object.termType === 'Variable')).toBe(true)
      expect(conditionInserts.map(statement => statement.object.value))
        .toEqual(expect.arrayContaining(conditionDeletes.map(statement => statement.object.value)))
    })

    it('writes only acl:default for a direct contents-only grant', async () => {
      const acl = rootACL.replace(`<${owner}>`, `<${owner}>`)
      const plan = await sharingLogic(container, acl).planGrantContainerContents(container, Public, ['Read'])
      expect(plan.inserts.some(statement => statement.predicate.value === ACL + 'accessTo')).toBe(false)
      expect(plan.inserts.some(statement =>
        statement.predicate.value === ACL + 'default' &&
        statement.object.value === container &&
        statement.subject.value.includes('#contents-'))).toBe(true)
    })

    it('grants public Read to the container without opting into its contents', async () => {
      const plan = await sharingLogic(container).planGrant(container, Public, ['Read'])
      expect(plan.target).toBe(container + '.acl')
      expect(plan.deletes).toEqual([])
      expect(plan.inserts.some(statement =>
        statement.predicate.value === ACL + 'accessTo' &&
        statement.object.value === container &&
        statement.subject.value.includes('new'))).toBe(true)
      expect(accessFor(plan, container + 'index.ttl').some(grant =>
        grant.agent.includes(owner))).toBe(true)
    })

    it('does not opt into contents through the public-read convenience API', async () => {
      const plan = await sharingLogic(container).planPublicRead(container, true)
      expect(accessFor(plan, container + 'index.ttl')).toHaveLength(0)
    })

    it('disables public access only for this folder in a multi-target rule', async () => {
      const other = container.replace('published/', 'drafts/')
      const source = `@prefix acl: <${ACL}>.
        <#public> a acl:Authorization; acl:default <${container}>, <${other}>;
          acl:agentClass <${Public.iri}>; acl:mode acl:Read.`
      const logic = sharingLogic(container, source)
      const context = await logic.findEffectiveAcl(container)
      const plan = await logic.planPublicRead(container, false)
      const rules = authorizationsFromDataset(applyAclPlan(context.dataset, plan), {})
      const selected = rules.find(rule => rule.agentClass.includes(Public.iri))
      expect(selected?.default).toEqual([other])
    })

    it('preserves the inherited owner default when revoking an inherited public grant', async () => {
      const inheritedACL = rootACL + `
  <#public> a acl:Authorization; acl:default <./>;
      acl:agentClass <${Public.iri}>; acl:mode acl:Read.`
      const plan = await sharingLogic(container, undefined, inheritedACL).planRevoke(container, Public)
      const ownerRule = plan.inserts.find(statement =>
        statement.predicate.value === ACL + 'agent' &&
        statement.object.value === owner)
      expect(ownerRule).toBeDefined()
      expect(plan.inserts.some(statement =>
        statement.subject.value === ownerRule?.subject.value &&
        statement.predicate.value === ACL + 'default'
      )).toBe(true)
      for (const resource of [container, container + 'index.ttl', container + 'questions/q1.ttl']) {
        const grants = accessFor(plan, resource)
        expect(grants.some(grant => grant.agentClass.includes(Public.iri))).toBe(false)
      }
    })

    it('does not add a default when granting to a container that already has an ACL', async () => {
      const acl = rootACL.split('<./>').join(`<${container}>`)
      const plan = await sharingLogic(container, acl).planGrant(container, Public, ['Read'])
      expect(accessFor(plan, container + 'index.ttl')).toHaveLength(0)
      expect(plan.deletes).toEqual([])
    })

    it('revokes a previously materialized public grant without removing owner defaults', async () => {
      const granted = await sharingLogic(container).planGrantContainerContents(container, Public, ['Read'])
      const directACL = rootACL + `
  <#public> a acl:Authorization; acl:default <${container}>;
      acl:agentClass <${Public.iri}>; acl:mode acl:Read.`
      const dataset: Quad[] = await parseTurtle(directACL, { baseIRI: container + '.acl', contentType: 'text/turtle' })
      const directContext = buildACLContext({
        resource: container,
        dataset,
        defaultACLResource: container + '.acl',
        effectiveACLResource: container + '.acl',
        effectiveContainer: container
      })
      const publicRule = namedNode(container + '.acl#public')
      directContext.authorizations.push({
        id: publicRule.value,
        blankNode: false,
        accessTo: [],
        default: [container],
        agent: [],
        agentClass: [Public.iri],
        agentGroup: [],
        mode: ['Read'],
        origin: [],
        condition: []
      })
      directContext.dataset = [
        ...directContext.dataset,
        quad(publicRule, namedNode(ACL + 'default'), namedNode(container)),
        quad(publicRule, namedNode(ACL + 'agentClass'), namedNode(Public.iri))
      ]
      vi.mocked(findEffectiveACL).mockResolvedValue(directContext as any)
      const revoked = await aclLogic.planRevokeContainerContents(container, Public)
      expect(revoked.deletes.some(statement =>
        statement.predicate.value === ACL + 'default' &&
        statement.object.value === container
      )).toBe(true)
      expect(revoked.deletes.some(statement =>
        statement.predicate.value === ACL + 'accessTo'
      )).toBe(false)
      expect(granted.inserts.some(statement =>
        statement.predicate.value === ACL + 'default' &&
        statement.object.value === container
      )).toBe(true)
    })

    it('does not add defaults when sharing an individual resource', async () => {
      const resource = container + 'index.ttl'
      const plan = await sharingLogic(resource).planGrant(resource, Public, ['Read'])
      expect(plan.inserts.some(statement => statement.predicate.value === ACL + 'default')).toBe(false)
      const grants = accessFor(plan, resource)
      expect(grants.find(grant => grant.agent.includes(owner))?.mode).toEqual(['Read', 'Write', 'Control'])
      expect(grants.find(grant => grant.agentClass.includes(Public.iri))?.mode).toEqual(['Read'])
    })

    it('parses the stored relative owner WebID without changing its identity', () => {
      const dataset = parseTurtle(`@prefix acl: <${ACL}>. @prefix card: <../../../../profile/card#>. <#owner> acl:agent card:me.`, {
        baseIRI: container + '.acl', contentType: 'text/turtle'
      })
      expect(dataset[0].object.value).toBe(owner)
    })
  })

  describe('container scope classification', () => {
    const scopeContext = (predicates: string[]) => ({
      resource: container,
      dataset: predicates.map(predicate =>
        quad(namedNode(container + '.acl#a1'), namedNode(ACL + predicate), namedNode(container))),
    } as any)

    it('classifies accessTo-only ACLs as folder only', () => {
      expect(classifyContainerAccessScope(scopeContext(['accessTo']))).toBe('folder')
    })

    it('classifies default-only ACLs as contents defaults', () => {
      expect(classifyContainerAccessScope(scopeContext(['default']))).toBe('contents')
    })

    it('classifies ACLs with both predicates as folder and contents', () => {
      expect(classifyContainerAccessScope(scopeContext(['accessTo', 'default']))).toBe('folder+contents')
    })

    it('classifies mixed grants conservatively as folder and contents', () => {
      const context = {
        resource: container,
        dataset: [
          quad(namedNode(container + '.acl#a1'), namedNode(ACL + 'accessTo'), namedNode(container)),
          quad(namedNode(container + '.acl#a2'), namedNode(ACL + 'default'), namedNode(container))
        ]
      } as any
      expect(classifyContainerAccessScope(context)).toBe('contents')
    })

    it('defaults an ACL with neither direct predicate to folder and contents', () => {
      expect(classifyContainerAccessScope(scopeContext([]))).toBe('folder+contents')
    })

    it('filters mixed authorizations by their complete predicate scope without mutation', () => {
      const grants = [
        { agent: [owner], agentGroup: [], agentClass: [], origin: [], mode: ['Read'], accessTo: [container], default: [] },
        { agent: ['https://example.com/contents#me'], agentGroup: [], agentClass: [], origin: [], mode: ['Read'], accessTo: [], default: [container] },
        { agent: ['https://example.com/both#me'], agentGroup: [], agentClass: [], origin: [], mode: ['Read'], accessTo: [container], default: [container] },
        { agent: ['https://example.com/other#me'], agentGroup: [], agentClass: [], origin: [], mode: ['Read'], accessTo: [container, 'https://example.com/other'], default: [container] }
      ] as any

      expect(classifyAuthorizationScope(container, grants[0])).toBe('folder')
      expect(classifyAuthorizationScope(container, grants[1])).toBe('contents')
      expect(classifyAuthorizationScope(container, grants[2])).toBe('folder+contents')
      expect(filterAuthorizationsByContainerScope(container, grants, 'folder')).toEqual([grants[0]])
      expect(filterAuthorizationsByContainerScope(container, grants, 'contents')).toEqual([grants[1]])
      expect(filterAuthorizationsByContainerScope(container, grants, 'folder+contents')).toEqual([grants[2], grants[3]])
      expect(grants).toHaveLength(4)
    })

    it('includes inherited parent defaults when filtering a container scope', () => {
      const inheritedGrant = {
        agent: ['https://example.com/inherited#me'],
        agentGroup: [],
        agentClass: [],
        origin: [],
        mode: ['Read'],
        accessTo: [],
        default: ['https://example.com/parent/']
      } as any

      expect(classifyAuthorizationScope(container, inheritedGrant)).toBeUndefined()
      expect(classifyAuthorizationScope(container, inheritedGrant, true)).toBe('folder+contents')
      expect(filterAuthorizationsByContainerScope(container, [inheritedGrant], 'folder+contents', true))
        .toEqual([inheritedGrant])
    })
  })
})
