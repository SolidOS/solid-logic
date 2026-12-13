import { ACL, namedNode, quad, applyPlan as applyAuthorizationPlan, Authenticated, authorizationsFromDataset, findEffectiveACL, planGrant as planAuthorizationGrant, planPublicRead as planAuthorizationPublicRead, planRevoke as planAuthorizationRevoke, Public, type AccessMode, type AccessSubject, type ACLContext, type Authorization, type PatchPlan } from '@dokieli/web-access-control'
import { graph, NamedNode, Namespace, serialize, sym, Variable, variable } from 'rdflib'
import type { AclLogic, ContainerAccessChange } from '../types'
import { ns as namespace } from '../util/ns'
import * as accessControlSubjects from './accessControlSubjects'

export const ACCESS_ROLES = ['Owner', 'Admin', 'Editor', 'No Access', 'Viewer', 'Commenter', 'Appender'] as const
export const PUBLIC_ACCESS_ROLES = ['No Access', 'Viewer', 'Commenter', 'Appender', 'Editor'] as const

export { Authenticated, Public } from '@dokieli/web-access-control'

export type AccessRole = typeof ACCESS_ROLES[number]
export type PublicAccessRole = typeof PUBLIC_ACCESS_ROLES[number]
export type ContainerAccessScope = 'folder+contents' | 'folder' | 'contents'
export interface ContainerAccessScopeResult {
    distinctScopes: ContainerAccessScope[]
    primaryScope: ContainerAccessScope
    mixed: boolean
}
export function classifyAuthorizationScope (
    resource: string,
    authorization: Authorization,
    inherited = false
): ContainerAccessScope | undefined {
    // Effective ACL discovery keeps inherited `acl:default` targets on the
    // parent container. They govern both this container and its contents
    // (legacy adoptACLDefault copies them as accessTo + default).
    const inheritedDefault = inherited && (authorization.default?.length ?? 0) > 0
    const hasAccessTo = inheritedDefault || (authorization.accessTo?.includes(resource) ?? false)
    const hasDefault = inheritedDefault || (authorization.default?.includes(resource) ?? false)
    if (hasAccessTo && hasDefault) return 'folder+contents'
    if (hasAccessTo) return 'folder'
    if (hasDefault) return 'contents'
    return undefined
}

export function filterAuthorizationsByContainerScope (
    resource: string,
    authorizations: Authorization[],
    scope: ContainerAccessScope,
    inherited = false
): Authorization[] {
    return authorizations.filter(authorization =>
        classifyAuthorizationScope(resource, authorization, inherited) === scope
    )
}

/**
 * Classify the direct ACL predicates for a container. Mixed grants are
 * conservatively treated as covering both scopes.
 */
export function classifyContainerAccessScope (context: ACLContext): ContainerAccessScope {
    return analyzeContainerAccessScope(context).primaryScope
}

export function analyzeContainerAccessScope (context: ACLContext): ContainerAccessScopeResult {
    const scopes = new Set<ContainerAccessScope>()
    for (const authorization of context.authorizations ?? []) {
        const scope = classifyAuthorizationScope(context.resource, authorization, context.inherited)
        if (scope) scopes.add(scope)
    }
    // Older callers may provide only the graph. Preserve their classification
    // while keeping the authorization-entry semantics for parsed contexts.
    if (!scopes.size) {
        const entries = new Map<string, { accessTo: boolean, default: boolean }>()
        for (const statement of context.dataset ?? []) {
            if (statement.object.value !== context.resource) continue
            if (statement.predicate.value !== ACL + 'accessTo' && statement.predicate.value !== ACL + 'default') continue
            const entry = entries.get(statement.subject.value) ?? { accessTo: false, default: false }
            entry.accessTo ||= statement.predicate.value === ACL + 'accessTo'
            entry.default ||= statement.predicate.value === ACL + 'default'
            entries.set(statement.subject.value, entry)
        }
        for (const entry of entries.values()) {
            if (entry.accessTo && entry.default) scopes.add('folder+contents')
            else if (entry.accessTo) scopes.add('folder')
            else if (entry.default) scopes.add('contents')
        }
    }
    const distinctScopes = [...scopes]
    const primaryScope = distinctScopes.includes('folder+contents')
        ? 'folder+contents'
        : distinctScopes.includes('contents')
          ? 'contents'
          : distinctScopes.includes('folder')
            ? 'folder'
            : 'folder+contents'
    return { distinctScopes, primaryScope, mixed: distinctScopes.length > 1 }
}

export const ACL_LINK = sym(
    'http://www.iana.org/assignments/link-relations/acl'
)

export function createAclLogic(store): AclLogic {

    const ns = namespace
    const ACCESS_ROLE_RULES: Array<{ label: AccessRole, modes: AccessMode[] }> = [
        { label: 'Owner', modes: ['Read', 'Write', 'Control'] },
        { label: 'Admin', modes: ['Read', 'Control'] },
        { label: 'Editor', modes: ['Read', 'Write'] },
        { label: 'Commenter', modes: ['Append', 'Read'] },
        { label: 'Appender', modes: ['Append'] },
        { label: 'Viewer', modes: ['Read'] },
        { label: 'No Access', modes: [] }
    ]
    const PUBLIC_ROLE_RULES = ACCESS_ROLE_RULES.filter(
        (rule): rule is { label: PublicAccessRole, modes: AccessMode[] } =>
            PUBLIC_ACCESS_ROLES.some(role => role === rule.label))

    function roleFromModes (modes: Iterable<AccessMode>): AccessRole {
        const modeSet = new Set(modes)
        const matchingRule = ACCESS_ROLE_RULES.find(rule =>
            rule.modes.length === modeSet.size &&
            rule.modes.every(mode => modeSet.has(mode)))

        return matchingRule?.label ?? 'No Access'
    }

    function modesFromRole (role: AccessRole): AccessMode[] {
        return [...(ACCESS_ROLE_RULES.find(rule => rule.label === role)?.modes ?? [])]
    }

    function publicRoleFromModes (modes: Iterable<AccessMode>): PublicAccessRole {
        const modeSet = new Set(modes)
        const matchingRule = PUBLIC_ROLE_RULES.find(rule => rule.label !== 'No Access' && rule.modes.every(mode => modeSet.has(mode)))

        return matchingRule?.label ?? 'No Access'
    }

    function modesFromPublicRole (role: PublicAccessRole): AccessMode[] {
        return [...(PUBLIC_ROLE_RULES.find(rule => rule.label === role)?.modes ?? [])]
    }

    function getFetch() {
        const fetcher = store.fetcher as {
            _fetch?: (url: string, init?: RequestInit) => Promise<Response>
            fetch?: (url: string, init?: RequestInit) => Promise<Response>
        } | undefined
        const fetch = fetcher?._fetch ?? fetcher?.fetch
        if (!fetch) {
            throw new Error('Cannot find effective ACL, store has no fetcher')
        }
        return fetch.bind(fetcher)
    }
    
    async function findAclDocUrl(url: NamedNode) {
        await store.fetcher.load(url)
        const docNode = store.any(url, ACL_LINK)
        if (!docNode) {
            throw new Error(`No ACL link discovered for ${url}`)
        }
        return docNode.value
    }

    // Keep the server ACL dataset intact, while including folder default rules
    // in authorizations so SolidOS can display the container's effective scope.
    async function findEffectiveAcl(resourceURL: string | NamedNode): Promise<ACLContext> {
        const url = typeof resourceURL === 'string' ? resourceURL : resourceURL.value
        const context = await findEffectiveACL(url, { fetch: getFetch() })
        if (!context.inherited && new URL(context.resource).pathname.endsWith('/') && context.dataset) {
            const ids = new Set(context.authorizations.map(authorization => `${authorization.blankNode}:${authorization.id}`))
            const defaults = authorizationsFromDataset(context.dataset, { default: context.resource })
                .filter(authorization => !ids.has(`${authorization.blankNode}:${authorization.id}`))
            return { ...context, authorizations: [...context.authorizations, ...defaults] }
        }
        return context
    }

    async function findAccessGrants(resourceURL: string | NamedNode): Promise<Authorization[]> {
        const context = await findEffectiveAcl(resourceURL)
        return context.authorizations
    }

    function classifyContainerScope(context: ACLContext): ContainerAccessScope {
        return classifyContainerAccessScope(context)
    }

    function isProtectedResource(resourceURL: string | NamedNode): boolean {
        const resource = sym(typeof resourceURL === 'string' ? resourceURL : resourceURL.value)
        return resource.value === resource.site().value ||
            (typeof store.holds === 'function' &&
                store.holds(resource, ns.rdf('type'), ns.space('Storage'), resource.doc()))
    }

    function subjectMatchesAuthorization(subject: AccessSubject, authorization: Authorization): boolean {
        const predicateByType = {
            agent: 'agent',
            agentGroup: 'agentGroup',
            agentClass: 'agentClass',
            origin: 'origin'
        } as const
        return authorization[predicateByType[subject.type]]?.includes(subject.iri) ?? false
    }

    function assertProtectedControlPreserved(context: ACLContext, plan: PatchPlan): void {
        if (!isProtectedResource(context.resource)) {
            return
        }

        const isDeleted = (authorization: Authorization, predicate: string, object: string): boolean =>
            plan.deletes.some(statement =>
                statement.subject.value === authorization.id &&
                statement.predicate.value === predicate &&
                statement.object.termType !== 'Variable' &&
                statement.object.value === object)
        const insertedAuthorizations = new Map<string, { modes: string[], accessTo: string[] }>()
        for (const statement of plan.inserts) {
            const authorization = insertedAuthorizations.get(statement.subject.value) ?? { modes: [], accessTo: [] }
            if (statement.predicate.value === ACL + 'mode') {
                authorization.modes.push(statement.object.value)
            } else if (statement.predicate.value === ACL + 'accessTo') {
                authorization.accessTo.push(statement.object.value)
            }
            insertedAuthorizations.set(statement.subject.value, authorization)
        }

        const survivingControl = !context.inherited && context.authorizations.some(authorization => {
            const hasSubject = subjectKeys.some(key =>
                authorization[key].some(iri => !isDeleted(authorization, ACL + key, iri)))
            const hasControlMode = authorization.mode.some(mode =>
                mode === 'Control' &&
                !isDeleted(authorization, ACL + 'mode', ACL + mode))
            const hasResourceTarget = authorization.accessTo.some(target =>
                target === context.resource &&
                !isDeleted(authorization, ACL + 'accessTo', target))
            return hasSubject && hasControlMode && hasResourceTarget
        }) || [...insertedAuthorizations.values()].some(authorization =>
            authorization.modes.includes(ACL + 'Control') &&
            authorization.accessTo.includes(context.resource)
        )

        if (!survivingControl) {
            throw new Error('The protected storage resource must retain at least one Control authorization.')
        }
    }

    function withContainerDefaults(context: ACLContext, plan: PatchPlan): PatchPlan {
        if (!new URL(context.resource).pathname.endsWith('/')) {
            return plan
        }

        // Materializing an inherited container ACL must not cut off its contents.
        // The upstream resource planner emits accessTo only, even for containers.
        const defaults = plan.inserts
            .filter(statement => statement.predicate.value === ACL + 'accessTo' && statement.object.value === context.resource)
            .filter(statement => !plan.inserts.some(existing => existing.subject.equals(statement.subject) && existing.predicate.value === ACL + 'default' && existing.object.value === context.resource))
            .map(statement => quad(statement.subject, namedNode(ACL + 'default'), statement.object))

        return { ...plan, inserts: [...plan.inserts, ...defaults] }
    }

    function assertGrantModes(modes: AccessMode[]): void {
        if (!modes.length) throw new Error('A grant requires at least one mode; use revoke to remove access.')
    }

    async function planGrant(resourceURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]): Promise<PatchPlan> {
        assertGrantModes(modes)
        const context = await findEffectiveAcl(resourceURL)
        if (context.inherited && (new URL(context.resource).pathname.endsWith('/') ||
            context.authorizations.some(authorization => authorization.condition.length > 0))) {
            const plan = materializeInheritedContainer(context, subject, modes, 'folder')
            assertProtectedControlPreserved(context, plan)
            return plan
        }
        const plan = context.inherited
            ? planAuthorizationGrant(context, subject, modes)
            : planDirectFolderGrant(context, subject, modes)
        assertProtectedControlPreserved(context, plan)
        return plan
    }

    function assertContainer(context: ACLContext): void {
        if (!new URL(context.resource).pathname.endsWith('/')) {
            throw new Error(`Expected a container URL ending in "/": ${context.resource}`)
        }
    }

    async function findContainerContext(containerURL: string | NamedNode, modes?: AccessMode[]): Promise<ACLContext> {
        if (modes) assertGrantModes(modes)
        const context = await findEffectiveAcl(containerURL)
        assertContainer(context)
        return context
    }

    const subjectKeys = ['agent', 'agentClass', 'agentGroup', 'origin'] as const
    const rdfType = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
    const supportedConditionPredicates = new Set([
        rdfType,
        ACL + 'client',
        ACL + 'clientClass',
        ACL + 'clientGroup',
        ACL + 'issuer',
        ACL + 'issuerClass',
        ACL + 'issuerGroup',
        ACL + 'description',
        // Some older ACL contexts expose the condition type as a property key
        // rather than retaining it under rdf:type.
        ACL + 'ClientCondition',
        ACL + 'IssuerCondition'
    ])
    const supportedConditionTypes = new Set([
        ACL + 'ClientCondition',
        ACL + 'IssuerCondition'
    ])

    function createAuthorizationIdAllocator(context: ACLContext): (base: string) => string {
        const takenIds = new Set<string>([
            ...(context.dataset ?? []).map(statement => statement.subject.value),
            ...context.authorizations.flatMap(authorization => [
                authorization.id,
                ...(authorization.condition ?? []).map(condition => condition.id)
            ])
        ])

        return (base: string): string => {
            let id = base
            let suffix = 1
            while (takenIds.has(id)) {
                id = `${base}-${suffix++}`
            }
            takenIds.add(id)
            return id
        }
    }

    function assertSupportedConditions(context: ACLContext): void {
        for (const authorization of context.authorizations) {
            for (const condition of authorization.condition ?? []) {
                const conditionTypes = condition.properties[rdfType] ?? []
                if (conditionTypes.length > 1 ||
                    (conditionTypes.length === 1 && !supportedConditionTypes.has(conditionTypes[0]))) {
                    throw new Error(`Unsupported ACL condition type on ${condition.id}`)
                }
                for (const predicate of Object.keys(condition.properties)) {
                    if (!supportedConditionPredicates.has(predicate)) {
                        throw new Error(`Unsupported ACL condition property: ${predicate}`)
                    }
                }
            }
        }
    }

    function materializeInheritedContainer (
            context: ACLContext,
            subject: AccessSubject,
            modes: AccessMode[] | undefined,
            scope: ContainerAccessScope,
            revoke = false,
            replacementScope = scope,
            authorizationIds?: string[]
        ): PatchPlan {
            const inserts: PatchPlan['inserts'] = []
            const subjectKey = subject.type
            const freshId = createAuthorizationIdAllocator(context)
            assertSupportedConditions(context)
            const addRule = (
                authorization: Authorization,
                baseId: string,
                targets: { accessTo: boolean, default: boolean },
                modeOverride?: AccessMode[]
            ) => {
                const subjects = subjectKeys.flatMap(key => authorization[key].map(iri => ({ key, iri })))
                if (!subjects.length || (!targets.accessTo && !targets.default)) return
                const id = freshId(baseId)
                const rule = namedNode(id)
                inserts.push(
                    quad(rule, namedNode(rdfType), namedNode(ACL + 'Authorization')),
                    ...(targets.accessTo ? [quad(rule, namedNode(ACL + 'accessTo'), namedNode(context.resource))] : []),
                    ...(targets.default ? [quad(rule, namedNode(ACL + 'default'), namedNode(context.resource))] : []),
                    ...(modeOverride ?? authorization.mode).map(mode => quad(rule, namedNode(ACL + 'mode'), namedNode(`http://www.w3.org/ns/auth/acl#${mode}`))),
                    ...subjects.map(({ key, iri }) => quad(rule, namedNode(ACL + key), namedNode(iri))),
                    ...(authorization.condition ?? []).flatMap(condition => {
                        const conditionId = freshId(`${id}-condition`)
                        const conditionNode = namedNode(conditionId)
                        const conditionStatements = context.dataset
                            .filter(statement => statement.subject.value === condition.id)
                            .map(statement => quad(
                                conditionNode,
                                statement.predicate,
                                statement.object
                            ))
                        return [
                            quad(rule, namedNode(ACL + 'condition'), conditionNode),
                            ...conditionStatements
                        ]
                    })
                )
            }
            const withoutSubject = (authorization: Authorization): Authorization => ({
                ...authorization,
                [subjectKey]: authorization[subjectKey].filter(iri => iri !== subject.iri)
            })
            const onlySubject = (authorization: Authorization): Authorization => ({
                ...authorization,
                agent: [], agentClass: [], agentGroup: [], origin: [],
                [subjectKey]: [subject.iri]
            })
            let matched = false
            context.authorizations.forEach((authorization, index) => {
                const baseId = `${context.defaultACLResource}#inherited-${index + 1}`
                // Legacy adoptACLDefault parity: an inherited acl:default governs
                // this container itself and its contents, so it is copied as
                // accessTo + default. Parent accessTo-only rules do not apply here.
                const inheritedDefault = (authorization.default?.length ?? 0) > 0
                const targets = {
                    accessTo: inheritedDefault || authorization.accessTo.includes(context.resource),
                    default: inheritedDefault && new URL(context.resource).pathname.endsWith('/')
                }
                const selected = (authorization[subjectKey]?.includes(subject.iri) ?? false) &&
                    (!authorizationIds?.length || authorizationIds.includes(authorization.id))
                if (!selected) {
                    addRule(authorization, baseId, targets)
                    return
                }
                matched = true
                addRule(withoutSubject(authorization), baseId, targets)
                // Keep the subject's inherited access for the scope not being changed.
                addRule(onlySubject(authorization), `${baseId}-retained`, {
                    accessTo: targets.accessTo && scope === 'contents',
                    default: targets.default && scope === 'folder'
                })
                if (!revoke) {
                    addRule(onlySubject(authorization), `${baseId}-updated`, {
                        accessTo: replacementScope !== 'contents',
                        default: replacementScope !== 'folder'
                    }, modes)
                }
            })
            if (!revoke && !matched) {
                const newAuthorization: Authorization = {
                    id: `${context.defaultACLResource}#inherited-new-source`,
                    blankNode: false,
                    accessTo: [], default: [], agent: [], agentClass: [], agentGroup: [], origin: [], mode: [],
                    condition: []
                }
                addRule(onlySubject(newAuthorization), `${context.defaultACLResource}#inherited-new`, {
                    accessTo: replacementScope !== 'contents',
                    default: replacementScope !== 'folder'
                }, modes ?? [])
            }
            return { target: context.defaultACLResource, deletes: [], inserts }
    }

    async function planGrantContainer(containerURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]): Promise<PatchPlan> {
        const context = await findContainerContext(containerURL, modes)
        const plan = context.inherited
            ? materializeInheritedContainer(context, subject, modes, 'folder')
            : planDirectFolderGrant(context, subject, modes)
        assertProtectedControlPreserved(context, plan)
        return plan
    }

    async function planRevokeContainer(containerURL: string | NamedNode, subject: AccessSubject): Promise<PatchPlan> {
        const context = await findContainerContext(containerURL)
        const matching = context.authorizations.filter(authorization =>
            (context.inherited ? authorization.default.length > 0 : authorization.accessTo.includes(context.resource)) &&
            subjectMatchesAuthorization(subject, authorization))
        if (!matching.length) throw new Error(`No folder authorization found for ${subject.iri}`)
        const plan = context.inherited
            ? materializeInheritedContainer(context, subject, undefined, 'folder', true)
            : splitDirectContainerAuthorizations(context, matching, subject, 'folder')
        assertProtectedControlPreserved(context, plan)
        return plan
    }

    async function planGrantContainerAndContents(containerURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]): Promise<PatchPlan> {
        const context = await findContainerContext(containerURL, modes)
        const matching = context.authorizations.filter(authorization =>
            (authorization.accessTo.includes(context.resource) || authorization.default.includes(context.resource)) &&
            subjectMatchesAuthorization(subject, authorization))
        const plan = context.inherited
            ? materializeInheritedContainer(context, subject, modes, 'folder+contents')
            : matching.length
              ? splitDirectContainerAuthorizations(context, matching, subject, 'folder+contents', modes)
              : newContainerScopeGrant(context, subject, 'folder+contents', modes)
        assertProtectedControlPreserved(context, plan)
        return plan
    }

    async function planGrantContainerContents(containerURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]): Promise<PatchPlan> {
        const context = await findContainerContext(containerURL, modes)
        if (isProtectedResource(context.resource)) {
            throw new Error('Applying access to the contents of a protected storage resource is not allowed.')
        }
        if (context.inherited) return materializeInheritedContainer(context, subject, modes, 'contents')
        const matchingAuthorizations = context.authorizations.filter(authorization =>
            authorization.default?.includes(context.resource) &&
            subjectMatchesAuthorization(subject, authorization))

        if (matchingAuthorizations.length) {
            return splitDirectContainerAuthorizations(context, matchingAuthorizations, subject, 'contents', modes)
        }

        const folderAuthorizations = context.authorizations.filter(authorization =>
            authorization.accessTo.includes(context.resource) &&
            subjectMatchesAuthorization(subject, authorization))
        if (folderAuthorizations.length) {
            return splitDirectContainerAuthorizations(context, folderAuthorizations, subject, 'contents', modes)
        }

        return newContainerScopeGrant(context, subject, 'contents', modes)
    }

    function newContainerScopeGrant(context: ACLContext, subject: AccessSubject, scope: ContainerAccessScope, modes: AccessMode[]): PatchPlan {
        const subjectKey = subject.type
        const id = createAuthorizationIdAllocator(context)(`${context.defaultACLResource}#${scope}-1`)
        const rule = namedNode(id)
        const subjectQuad = quad(rule, namedNode(ACL + subjectKey), namedNode(subject.iri))
        const fresh = [
            quad(rule, namedNode(rdfType), namedNode(ACL + 'Authorization')),
            ...(scope !== 'contents' ? [quad(rule, namedNode(ACL + 'accessTo'), namedNode(context.resource))] : []),
            ...(scope !== 'folder' ? [quad(rule, namedNode(ACL + 'default'), namedNode(context.resource))] : []),
            ...modes.map(mode => quad(rule, namedNode(ACL + 'mode'), namedNode(`http://www.w3.org/ns/auth/acl#${mode}`))),
            subjectQuad
        ]

        // A folder-only authorization is unrelated and must remain untouched.
        return { target: context.defaultACLResource, deletes: [], inserts: fresh }
    }

    function planDirectFolderGrant (
        context: ACLContext,
        subject: AccessSubject,
        modes: AccessMode[]
    ): PatchPlan {
        const folderAuthorizations = context.authorizations.filter(authorization =>
            authorization.accessTo.includes(context.resource))
        const matching = folderAuthorizations.filter(authorization =>
            subjectMatchesAuthorization(subject, authorization))
        const folderContext = { ...context, authorizations: folderAuthorizations }

        if (!matching.length) {
            return planAuthorizationGrant(folderContext, subject, modes)
        }

        const requiresSplit = matching.some(authorization =>
            subjectKeys.reduce((count, key) => count + authorization[key].length, 0) > 1 ||
            authorization.default.length > 0 ||
            authorization.accessTo.some(target => target !== context.resource))
        return requiresSplit
            ? splitDirectContainerAuthorizations(context, matching, subject, 'folder', modes)
            : planAuthorizationGrant(folderContext, subject, modes)
    }

    async function planRevokeContainerContents(containerURL: string | NamedNode, subject: AccessSubject): Promise<PatchPlan> {
        const context = await findContainerContext(containerURL)
        if (isProtectedResource(context.resource)) {
            throw new Error('Removing access from the contents of a protected storage resource is not allowed.')
        }

        const defaultPredicate = ACL + 'default'
        if (!context.inherited) {
            const matchingAuthorizations = context.authorizations.filter(authorization =>
                authorization.default?.includes(context.resource) &&
                subjectMatchesAuthorization(subject, authorization))

            if (matchingAuthorizations.length) {
                return splitDirectContainerAuthorizations(context, matchingAuthorizations, subject, 'contents')
            }

            const deletes = context.dataset.filter(statement =>
                statement.predicate.value === defaultPredicate &&
                statement.object.value === context.resource &&
                context.authorizations.some(authorization =>
                    authorization.id === statement.subject.value &&
                    authorization[subject.type].includes(subject.iri)))
            if (!deletes.length) {
                throw new Error(`No default authorization found for ${subject.iri}`)
            }
            return { target: context.defaultACLResource, deletes, inserts: [] }
        }

        const hasInheritedDefault = context.authorizations.some(authorization =>
            (authorization.default?.length ?? 0) > 0 &&
            subjectMatchesAuthorization(subject, authorization))
        if (!hasInheritedDefault) {
            throw new Error(`No default authorization found for ${subject.iri}`)
        }
        const plan = materializeInheritedContainer(context, subject, undefined, 'contents', true)
        return plan
    }

    async function planChangeContainerAccess (
        containerURL: string | NamedNode,
        subject: AccessSubject,
        change: ContainerAccessChange
    ): Promise<PatchPlan> {
        const context = await findContainerContext(containerURL, change.modes)
        if (isProtectedResource(context.resource) &&
            (change.previousScope !== 'folder' || change.scope !== 'folder')) {
            throw new Error('Changing access to the contents of a protected storage resource is not allowed.')
        }
        const matching = context.authorizations.filter(authorization =>
            subjectMatchesAuthorization(subject, authorization) &&
            (!change.authorizationIds?.length || change.authorizationIds.includes(authorization.id)) &&
            (context.inherited
                ? authorization.default.length > 0
                : (change.previousScope !== 'contents' && authorization.accessTo.includes(context.resource)) ||
                  (change.previousScope !== 'folder' && authorization.default.includes(context.resource))))
        if (!matching.length) throw new Error(`No ${change.previousScope} authorization found for ${subject.iri}`)
        if (!context.inherited && !change.revoke && (change.modes || change.authorizationIds?.length) &&
            change.scope === 'folder+contents') {
            for (const authorization of context.authorizations) {
                if (!matching.includes(authorization) &&
                    (!change.authorizationIds?.length || change.authorizationIds.includes(authorization.id)) &&
                    subjectMatchesAuthorization(subject, authorization) &&
                    (authorization.accessTo.includes(context.resource) || authorization.default.includes(context.resource))) {
                    matching.push(authorization)
                }
            }
        }
        const affectedScope = change.revoke || change.previousScope === change.scope
            ? change.previousScope
            : 'folder+contents'
        const [first, second] = matching
        // Distinct condition nodes must not be assumed interchangeable.
        const selectedSplitScopes = !context.inherited && !change.revoke &&
            (change.authorizationIds?.length ?? 0) > 1 && matching.length === 2 &&
            new Set(matching.map(authorization => classifyAuthorizationScope(context.resource, authorization))).size === 2 &&
            matching.every(authorization => classifyAuthorizationScope(context.resource, authorization) !== 'folder+contents') &&
            (change.modes || (first.mode.length === second.mode.length &&
                first.mode.every(mode => second.mode.includes(mode)))) &&
            first.condition.length === second.condition.length &&
            first.condition.every(condition => second.condition.some(other =>
                condition.id === other.id && condition.blankNode === other.blankNode))
        if (selectedSplitScopes && change.previousScope === 'folder+contents' && change.scope !== 'folder+contents') {
            const retained = matching.filter(authorization => change.scope === 'folder'
                ? authorization.accessTo.includes(context.resource)
                : authorization.default.includes(context.resource))
            const removed = matching.filter(authorization => !retained.includes(authorization))
            if (retained.length && removed.length) {
                const freshId = createAuthorizationIdAllocator(context)
                const update = splitDirectContainerAuthorizations(
                    context, retained, subject, affectedScope, change.modes, change.scope, true, true, freshId
                )
                const revoke = splitDirectContainerAuthorizations(
                    context, removed, subject, affectedScope, undefined, change.scope, false, false, freshId, retained.length
                )
                const plan: PatchPlan = {
                    target: context.defaultACLResource,
                    deletes: [...update.deletes, ...revoke.deletes],
                    inserts: [...update.inserts, ...revoke.inserts],
                    where: [...(update.where ?? []), ...(revoke.where ?? [])]
                }
                assertProtectedControlPreserved(context, plan)
                return plan
            }
        }
        const plan = context.inherited
            ? materializeInheritedContainer(
                context, subject, change.modes, affectedScope, change.revoke, change.scope, change.authorizationIds
            )
            : splitDirectContainerAuthorizations(
                context, matching, subject, affectedScope,
                change.revoke ? undefined : change.modes, change.scope, !change.revoke,
                !change.revoke && change.previousScope !== change.scope &&
                    !(selectedSplitScopes && change.scope === 'folder+contents'))
        assertProtectedControlPreserved(context, plan)
        return plan
    }

    async function planSwapContainerAccess (
        containerURL: string | NamedNode,
        subject: AccessSubject,
        changes: [ContainerAccessChange, ContainerAccessChange]
    ): Promise<PatchPlan> {
        const [first, second] = changes
        if (first.revoke || second.revoke ||
            !first.modes || !second.modes ||
            !((first.previousScope === 'folder' && first.scope === 'contents' &&
                second.previousScope === 'contents' && second.scope === 'folder') ||
              (first.previousScope === 'contents' && first.scope === 'folder' &&
                second.previousScope === 'folder' && second.scope === 'contents'))) {
            throw new Error('Expected two opposite folder and contents scope changes.')
        }
        assertGrantModes(first.modes)
        assertGrantModes(second.modes)
        const context = await findContainerContext(containerURL)
        if (isProtectedResource(context.resource)) {
            throw new Error('Changing access to the contents of a protected storage resource is not allowed.')
        }
        if (context.inherited) {
            throw new Error('Cannot swap inherited folder and contents access in one operation.')
        }

        const matching = changes.map(change => context.authorizations.filter(authorization =>
            subjectMatchesAuthorization(subject, authorization) &&
            (!change.authorizationIds?.length || change.authorizationIds.includes(authorization.id)) &&
            (change.previousScope === 'folder'
                ? authorization.accessTo.includes(context.resource)
                : authorization.default.includes(context.resource))))
        if (matching.some(authorizations => !authorizations.length)) {
            throw new Error(`Both folder and contents authorizations are required to swap access for ${subject.iri}.`)
        }
        const freshId = createAuthorizationIdAllocator(context)
        let conditionOffset = 0
        const shared = matching[0].filter(authorization => matching[1].includes(authorization))
        const groups = [
            { authorizations: matching[0].filter(authorization => !shared.includes(authorization)), change: first },
            { authorizations: matching[1].filter(authorization => !shared.includes(authorization)), change: second },
            { authorizations: shared, change: first, additional: { scope: second.scope, modes: second.modes } }
        ]
        const plans = groups.filter(group => group.authorizations.length).map(group => {
            const plan = splitDirectContainerAuthorizations(
                context, group.authorizations, subject, 'folder+contents',
                group.change.modes, group.change.scope, true, true, freshId, conditionOffset, group.additional)
            conditionOffset += group.authorizations.length
            return plan
        })
        const plan: PatchPlan = {
            target: context.defaultACLResource,
            deletes: plans.flatMap(item => item.deletes),
            inserts: plans.flatMap(item => item.inserts),
            where: plans.flatMap(item => item.where ?? [])
        }
        assertProtectedControlPreserved(context, plan)
        return plan
    }

    function prepareConditionReferences (
        context: ACLContext,
        authorization: Authorization,
        index: number,
        freshId: (base: string) => string
    ) {
        const where: NonNullable<PatchPlan['where']> = []
        const inserts: PatchPlan['inserts'] = []
        let ambiguous = false
        let refs = (authorization.condition ?? []).map((condition, conditionIndex) => {
            if (!condition.blankNode) return namedNode(condition.id)
            const ref = variable(`condition_${index + 1}_${conditionIndex + 1}`)
            const descriptions = context.dataset.filter(statement =>
                statement.subject.termType === 'BlankNode' &&
                statement.subject.value === condition.id &&
                statement.object.termType !== 'BlankNode')
            const candidates = context.dataset.filter(statement =>
                statement.subject.value === authorization.id &&
                statement.predicate.value === ACL + 'condition' &&
                descriptions.every(description => context.dataset.some(candidate =>
                    candidate.subject.equals(statement.object) &&
                    candidate.predicate.equals(description.predicate) &&
                    candidate.object.equals(description.object))))
            if (candidates.length !== 1 || candidates[0].object.termType !== 'BlankNode' ||
                candidates[0].object.value !== condition.id) ambiguous = true
            where.push(
                quad(namedNode(authorization.id), namedNode(ACL + 'condition'), ref),
                ...descriptions.map(statement => quad(ref, statement.predicate, statement.object))
            )
            return ref
        })
        if (ambiguous) {
            const copies = new Map<string, ReturnType<typeof namedNode>>()
            const copyCondition = (id: string): ReturnType<typeof namedNode> => {
                const existing = copies.get(id)
                if (existing) return existing
                const node = namedNode(freshId(`${context.defaultACLResource}#split-${index + 1}-condition`))
                copies.set(id, node)
                for (const statement of context.dataset.filter(statement =>
                    statement.subject.termType === 'BlankNode' && statement.subject.value === id)) {
                    inserts.push(quad(node, statement.predicate, statement.object.termType === 'BlankNode'
                        ? copyCondition(statement.object.value)
                        : statement.object))
                }
                return node
            }
            refs = (authorization.condition ?? []).map(condition =>
                condition.blankNode ? copyCondition(condition.id) : namedNode(condition.id))
        }
        return { refs, inserts, where: ambiguous ? [] : where, ambiguous }
    }

    function splitDirectContainerAuthorizations (
        context: ACLContext,
        authorizations: Authorization[],
        subject: AccessSubject,
        scope: ContainerAccessScope,
        modes?: AccessMode[],
        replacementScope = scope,
        preserveModes = false,
        explicitScopeTransition = false,
        freshId = createAuthorizationIdAllocator(context),
        conditionOffset = 0,
        additionalReplacement?: { scope: ContainerAccessScope, modes: AccessMode[] }
    ): PatchPlan {
        const inserts: PatchPlan['inserts'] = []
        const where: PatchPlan['where'] = []
        const hasFolder = authorizations.some(authorization => authorization.accessTo.includes(context.resource))
        const hasContents = authorizations.some(authorization => authorization.default.includes(context.resource))
        const addRule = (
            rule: ReturnType<typeof namedNode>,
            ruleSubjects: Array<{ key: typeof subjectKeys[number], iri: string }>,
            ruleModes: AccessMode[],
            accessTo: string[],
            defaults: string[],
            conditions: Array<ReturnType<typeof namedNode> | Variable>
        ) => {
            if (!ruleSubjects.length || (!accessTo.length && !defaults.length)) return
            inserts.push(
                quad(rule, namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), namedNode(ACL + 'Authorization')),
                ...accessTo.map(target => quad(rule, namedNode(ACL + 'accessTo'), namedNode(target))),
                ...defaults.map(target => quad(rule, namedNode(ACL + 'default'), namedNode(target))),
                ...ruleModes.map(mode => quad(rule, namedNode(ACL + 'mode'), namedNode(`http://www.w3.org/ns/auth/acl#${mode}`))),
                ...conditions.map(condition => quad(rule, namedNode(ACL + 'condition'), condition)),
                ...ruleSubjects.map(({ key, iri }) => quad(rule, namedNode(ACL + key), namedNode(iri)))
            )
        }

        const deletes: PatchPlan['deletes'] = []
        authorizations.forEach((authorization, index) => {
            if (authorization.blankNode) {
                throw new Error('Cannot update a blank-node container authorization.')
            }
            const subjects = subjectKeys.flatMap(key =>
                authorization[key].map(iri => ({ key, iri }))
            )
            const remainingSubjects = subjects.filter(({ key, iri }) =>
                !(key === subject.type && iri === subject.iri))
            const baseId = `${context.defaultACLResource}#split-${index + 1}`

            if (!modes && !preserveModes && subjects.length === 1 && remainingSubjects.length === 0) {
                const remainingAccessTo = authorization.accessTo.filter(target =>
                    !(scope !== 'contents' && target === context.resource))
                const remainingDefaults = authorization.default.filter(target =>
                    !(scope !== 'folder' && target === context.resource))
                const hasRemainingTargets = remainingAccessTo.length || remainingDefaults.length
                deletes.push(...context.dataset.filter(statement =>
                    statement.subject.value === authorization.id &&
                    (hasRemainingTargets
                        ? ((scope !== 'contents' && statement.predicate.value === ACL + 'accessTo') ||
                           (scope !== 'folder' && statement.predicate.value === ACL + 'default')) &&
                          statement.object.value === context.resource
                        : statement.object.termType !== 'BlankNode')))
                return
            }

            const conditions = prepareConditionReferences(context, authorization, index + conditionOffset, freshId)
            const conditionRefs = conditions.refs
            inserts.push(...conditions.inserts)
            where.push(...conditions.where)
            if (conditions.ambiguous || context.dataset.some(statement =>
                statement.subject.value === authorization.id &&
                statement.predicate.value !== ACL + 'condition' &&
                statement.object.termType === 'BlankNode')) {
                deletes.push(quad(namedNode(authorization.id), namedNode(ACL + subject.type), namedNode(subject.iri)))
            } else {
                deletes.push(...context.dataset
                    .filter(statement => statement.subject.value === authorization.id)
                    .map(statement => {
                        if (statement.predicate.value !== ACL + 'condition' || statement.object.termType !== 'BlankNode') {
                            return statement
                        }
                        const conditionIndex = (authorization.condition ?? []).findIndex(condition =>
                            condition.blankNode && condition.id === statement.object.value)
                        return conditionIndex >= 0
                            ? quad(
                                namedNode(authorization.id),
                                statement.predicate,
                                conditionRefs[conditionIndex]
                            )
                            : statement
                    }))
                addRule(namedNode(freshId(`${context.defaultACLResource}#retained-${index + 1}`)), remainingSubjects, authorization.mode, authorization.accessTo, authorization.default, conditionRefs)
            }
            const retainedAccessTo = scope !== 'contents' ? authorization.accessTo.filter(target => target !== context.resource) : authorization.accessTo
            const retainedDefaults = scope !== 'folder' ? authorization.default.filter(target => target !== context.resource) : authorization.default
            if (retainedAccessTo.length || retainedDefaults.length) {
                addRule(
                    namedNode(freshId(`${baseId}-retained`)),
                    [{ key: subject.type, iri: subject.iri }],
                    authorization.mode,
                    retainedAccessTo,
                    retainedDefaults,
                    conditionRefs
                )
            }
            if (modes || preserveModes) {
                addRule(
                    namedNode(freshId(`${baseId}`)),
                    [{ key: subject.type, iri: subject.iri }],
                    modes ?? authorization.mode,
                    replacementScope === 'folder' ||
                    (replacementScope === 'folder+contents' &&
                        (explicitScopeTransition || !hasFolder || authorization.accessTo.includes(context.resource)))
                        ? [context.resource]
                        : [],
                    replacementScope === 'contents' ||
                    (replacementScope === 'folder+contents' &&
                        (explicitScopeTransition || !hasContents || authorization.default.includes(context.resource)))
                        ? [context.resource]
                        : [],
                    conditionRefs
                )
            }
            if (additionalReplacement) {
                addRule(
                    namedNode(freshId(`${baseId}-additional`)),
                    [{ key: subject.type, iri: subject.iri }],
                    additionalReplacement.modes,
                    additionalReplacement.scope !== 'contents' ? [context.resource] : [],
                    additionalReplacement.scope !== 'folder' ? [context.resource] : [],
                    conditionRefs
                )
            }
        })

        return {
            target: context.defaultACLResource,
            deletes,
            inserts,
            ...(where.length ? { where } : {})
        }
    }

    async function planRevoke(resourceURL: string | NamedNode, subject: AccessSubject): Promise<PatchPlan> {
        const context = await findEffectiveAcl(resourceURL)
        const container = new URL(context.resource).pathname.endsWith('/')
        const conditioned = context.authorizations.some(authorization => authorization.condition.length > 0)
        if (context.inherited && (container || conditioned)) {
            const plan = materializeInheritedContainer(context, subject, undefined, container ? 'folder+contents' : 'folder', true)
            assertProtectedControlPreserved(context, plan)
            return plan
        }
        if (!context.inherited && container) {
            const matching = context.authorizations.filter(authorization =>
                subjectMatchesAuthorization(subject, authorization) &&
                (authorization.accessTo.includes(context.resource) || authorization.default.includes(context.resource)))
            const hasMultipleTargets = matching.some(authorization =>
                authorization.accessTo.length + authorization.default.length > 1)
            if (matching.length && (conditioned || hasMultipleTargets)) {
                const plan = splitDirectContainerAuthorizations(context, matching, subject, 'folder+contents')
                assertProtectedControlPreserved(context, plan)
                return plan
            }
        }
        if (!context.inherited && conditioned) {
            const matching = context.authorizations.filter(authorization => subjectMatchesAuthorization(subject, authorization))
            if (!matching.length) throw new Error(`No authorization found granting access to ${subject.iri}`)
            const plan = splitDirectContainerAuthorizations(context, matching, subject, container ? 'folder+contents' : 'folder')
            assertProtectedControlPreserved(context, plan)
            return plan
        }
        const plan = withContainerDefaults(context, planAuthorizationRevoke(context, subject))
        assertProtectedControlPreserved(context, plan)
        return plan
    }

    async function planPublicRead(resourceURL: string | NamedNode, enabled: boolean): Promise<PatchPlan> {
        const context = await findEffectiveAcl(resourceURL)
        const container = new URL(context.resource).pathname.endsWith('/')
        if (!enabled && !context.inherited && container) {
            const matching = context.authorizations.filter(authorization =>
                subjectMatchesAuthorization(Public, authorization) &&
                (authorization.accessTo.includes(context.resource) || authorization.default.includes(context.resource)))
            const hasMultipleTargets = matching.some(authorization =>
                authorization.accessTo.length + authorization.default.length > 1)
            if (matching.length && hasMultipleTargets) {
                const plan = splitDirectContainerAuthorizations(context, matching, Public, 'folder+contents')
                assertProtectedControlPreserved(context, plan)
                return plan
            }
        }
        if (!container || context.inherited || !enabled) {
            return planAuthorizationPublicRead(context, enabled)
        }
        return planDirectFolderGrant(context, Public, ['Read'])
    }

    async function resetToDefault(resourceURL: string | NamedNode): Promise<Response> {
        const context = await findEffectiveAcl(resourceURL)
        if (isProtectedResource(context.resource)) {
            throw new Error('The protected storage resource cannot be reset to a default ACL.')
        }
        const response = await getFetch()(context.defaultACLResource, { method: 'DELETE' })

        if (!response.ok && response.status !== 404) {
            throw new Error(`Unable to remove ACL ${context.defaultACLResource}: HTTP ${response.status}`)
        }

        return response
    }

    async function applyPlan(plan: PatchPlan): Promise<Response> {
        return applyAuthorizationPlan(plan, { fetch: getFetch() })
    }

    async function classifyAccessControlSubject(principle: string) {
        return accessControlSubjects.classifyAccessControlSubject(store, principle)
    }
    /**
     * Simple Access Control
     *
     * This function sets up a simple default ACL for a resource, with
     * RWC for the owner, and a specified access (default none) for the public.
     * In all cases owner has read write control.
     * Parameter lists modes allowed to public
     *
     * @param options
     * @param options.public eg ['Read', 'Write']
     *
     * @returns Resolves with aclDoc uri on successful write
     */
    function setACLUserPublic ( 
    docURI: string,
    me: NamedNode,
    options: {
        defaultForNew?: boolean,
        public?: AccessMode[]
    }
    ): Promise<NamedNode> {
    const aclDoc = store.any(
        store.sym(docURI),
        ACL_LINK
    )

    return Promise.resolve()
        .then(() => {
        if (aclDoc) {
            return aclDoc as NamedNode
        }

        return fetchACLRel(docURI).catch(err => {
            throw new Error(`Error fetching rel=ACL header for ${docURI}: ${err}`)
        })
        })
        .then(aclDoc => {
        const aclText = genACLText(docURI, me, aclDoc.uri, options)
        if (!store.fetcher) {
            throw new Error('Cannot PUT this, store has no fetcher')
        }
        return store.fetcher
            .webOperation('PUT', aclDoc.uri, {
            data: aclText,
            contentType: 'text/turtle'
            })
            .then(result => {
            if (!result.ok) {
                throw new Error('Error writing ACL text: ' + result.error)
            }

            return aclDoc
            })
        })
    }

    /**
     * @param docURI
     * @returns
     */
    function fetchACLRel (docURI: string): Promise<NamedNode> {
        const fetcher = store.fetcher
        if (!fetcher) {
            throw new Error('Cannot fetch ACL rel, store has no fetcher')
        }

        return fetcher.load(docURI).then(result => {
            if (!result.ok) {
                throw new Error('fetchACLRel: While loading:' + (result as any).error)
            }

            const aclDoc = store.any(
            store.sym(docURI),
            ACL_LINK
            )

            if (!aclDoc) {
            throw new Error('fetchACLRel: No Link rel=ACL header for ' + docURI)
            }

            return aclDoc as NamedNode
        })
    }

    /**
     * @param docURI
     * @param me
     * @param aclURI
     * @param options
     *
     * @returns Serialized ACL
     */
    function genACLText (
    docURI: string,
    me: NamedNode,
    aclURI: string,
    options: {
            defaultForNew?: boolean,
            public?: AccessMode[]
        } = {}
    ): string | undefined {
        const optPublic = options.public || []
        const g = graph()
        const auth = Namespace('http://www.w3.org/ns/auth/acl#')
        let a = g.sym(`${aclURI}#a1`)
        const acl = g.sym(aclURI)
        const doc = g.sym(docURI)
        g.add(a, ns.rdf('type'), auth('Authorization'), acl)
        g.add(a, auth('accessTo'), doc, acl)
        if (options.defaultForNew) {
            g.add(a, auth('default'), doc, acl)
        }
        g.add(a, auth('agent'), me, acl)
        g.add(a, auth('mode'), auth('Read'), acl)
        g.add(a, auth('mode'), auth('Write'), acl)
        g.add(a, auth('mode'), auth('Control'), acl)

        if (optPublic.length) {
            a = g.sym(`${aclURI}#a2`)
            g.add(a, ns.rdf('type'), auth('Authorization'), acl)
            g.add(a, auth('accessTo'), doc, acl)
            g.add(a, auth('agentClass'), ns.foaf('Agent'), acl)
            for (let p = 0; p < optPublic.length; p++) {
            g.add(a, auth('mode'), auth(optPublic[p]), acl) // Like 'Read' etc
            }
        }
        return serialize(acl, g, aclURI)
    }
    return {
        findAclDocUrl,
        findEffectiveAcl,
        findAccessGrants,
        classifyContainerScope,
        isProtectedResource,
        roleFromModes,
        modesFromRole,
        publicRoleFromModes,
        modesFromPublicRole,
        planGrant,
        planGrantContainer,
        planGrantContainerAndContents,
        planGrantContainerContents,
        planChangeContainerAccess,
        planSwapContainerAccess,
        planRevokeContainer,
        planRevokeContainerContents,
        planRevoke,
        planPublicRead,
        resetToDefault,
        applyPlan,
        classifyAccessControlSubject,
        setACLUserPublic,
        genACLText,
        Authenticated,
        Public,
        PUBLIC_ACCESS_ROLES
    }
}