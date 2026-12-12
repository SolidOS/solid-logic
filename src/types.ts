import type { SessionWithLegacyEvents } from './authSession/authSession'
import type { ACLContext, AccessMode, AccessSubject, Authorization, PatchPlan } from '@dokieli/web-access-control'
import { LiveStore, NamedNode, Statement } from 'rdflib'
import type { AccessControlSubject } from './acl/accessControlSubjects'
import type { AccessRole, ContainerAccessScope, PublicAccessRole } from './acl/aclLogic'
import type { HeadingMutationPlan } from './profile/sections/heading/types'
import type { BioMutationPlan } from './profile/sections/bio/types'
import type { EducationMutationPlan } from './profile/sections/education/types'
import type { LanguageMutationPlan } from './profile/sections/languages/mutations'
import type { LanguageRow } from './profile/sections/languages/types'
import type { ProjectMutationPlan } from './profile/sections/projects/types'
import type { ResumeMutationPlan } from './profile/sections/resume/mutations'
import type { SkillMutationPlan } from './profile/sections/skills/mutations'
import type { SocialMutationPlan, SocialRow } from './profile/sections/social/types'
import type { ContactMutationPlan } from './profile/sections/contactInfo/types'
import type { BioDetails } from './profile/sections/bio/types'
import type { ContactInfo } from './profile/sections/contactInfo/types'
import type { EducationDetails } from './profile/sections/education/types'
import type { LanguageDetails } from './profile/sections/languages/types'
import type { SkillDetails } from './profile/sections/skills/types'
import type { ProfileDetails } from './profile/sections/heading/types'
import type { ProjectDetails } from './profile/sections/projects/types'
import type { RoleDetails } from './profile/sections/resume/types'
import type { SocialPresentation } from './profile/sections/social/types'

export type AppDetails = {
    noun: string
    appPathSegment: string
}

export type AuthenticationContext = {
    containers?: Array<NamedNode>
    div?: HTMLElement
    dom?: HTMLDocument
    index?: { [key: string]: Array<NamedNode> }
    instances?: Array<NamedNode>
    me?: NamedNode | null
    noun?: string
    preferencesFile?: NamedNode
    preferencesFileError?: string
    publicProfile?: NamedNode
    statusArea?: HTMLElement
}

export interface AuthnLogic {
    authSession: SessionWithLegacyEvents //this needs to be deprecated in the future. Is only here to allow imports like panes.UI.authn.authSession prior to moving authn from ui to logic
    currentUser: () => NamedNode | null
    checkUser: <T>(setUserCallback?: (me: NamedNode | null) => T) => Promise<NamedNode | T | null>
    saveUser: (webId: NamedNode | string | null,
        context?: AuthenticationContext) => NamedNode | null
    /**
     * Releases what the implementation registered elsewhere (document and
     * session listeners). Optional so other implementations stay valid, but a
     * caller that replaces a logic instance should dispose the old one.
     */
    dispose?: () => void
}

export interface SolidNamespace {
    [key: string]: (term: string) => NamedNode
}

export type TypeIndexScope = { label: string, index: NamedNode, agent: NamedNode }
export type ScopedApp = { instance: NamedNode, type: NamedNode, scope: TypeIndexScope }

export interface NewPaneOptions {
    me?: NamedNode;
    newInstance?: NamedNode;
    newBase: string;
}

export interface CreatedPaneOptions {
newInstance: NamedNode;
}

export interface ChatLogic {
    setAcl: (chatContainer: NamedNode, me: NamedNode, invitee: NamedNode) => Promise<void>,
    addToPrivateTypeIndex: (chatThing, me) => void | Promise<void>,
    findChat: (invitee: NamedNode) => Promise<Chat>,
    createChatThing: (chatContainer: NamedNode, me: NamedNode) => Promise<NamedNode>,
    mintNew: (newPaneOptions: NewPaneOptions) => Promise<CreatedPaneOptions>,
    getChat: (invitee: NamedNode, boolean) => Promise<NamedNode | null>,
    sendInvite: (invitee: NamedNode, chatThing: NamedNode) => void
}

export interface Chat {
    me: NamedNode,
    chatContainer: NamedNode,
    exists: boolean
}

export interface ProfileLogic {
    silencedLoadPreferences: (user: NamedNode) => Promise<NamedNode | undefined>,
    loadPreferences: (user: NamedNode) => Promise<NamedNode>,
    loadProfile: (user: NamedNode) => Promise<NamedNode>,
    loadMe: () => Promise<NamedNode>,
    getPodRoot: (user: NamedNode) => NamedNode,
    getMainInbox: (user: NamedNode) => Promise<NamedNode>,
    findStorage: (me: NamedNode) => Node | null,
    processHeadingMutations: (subject: NamedNode, mutationPlan: HeadingMutationPlan) => Promise<void>,
    processContactInfoMutations: (subject: NamedNode, mutationPlan: ContactMutationPlan) => Promise<void>,
    processBioMutations: (subject: NamedNode, mutationPlan: BioMutationPlan) => Promise<void>,
    processEducationMutations: (subject: NamedNode, mutationPlan: EducationMutationPlan) => Promise<void>,
    processLanguageMutations: (subject: NamedNode, mutationPlan: LanguageMutationPlan, orderedRows?: LanguageRow[]) => Promise<void>,
    processProjectsMutations: (subject: NamedNode, mutationPlan: ProjectMutationPlan) => Promise<void>,
    processResumeMutations: (subject: NamedNode, mutationPlan: ResumeMutationPlan) => Promise<void>,
    processSkillsMutations: (subject: NamedNode, mutationPlan: SkillMutationPlan) => Promise<void>,
    processSocialMutations: (subject: NamedNode, mutationPlan: SocialMutationPlan, orderedRows?: SocialRow[]) => Promise<void>,
    getBio: (subject: NamedNode) => BioDetails,
    getContactInfo: (subject: NamedNode) => ContactInfo,
    getEducation: (subject: NamedNode) => EducationDetails[],
    getLanguages: (subject: NamedNode) => LanguageDetails[],
    getSkillDetails: (subject: NamedNode) => SkillDetails[],
    getSkills: (subject: NamedNode) => string[],
    getHeading: (subject: NamedNode) => ProfileDetails,
    getResume: (subject: NamedNode) => RoleDetails[],
    getProjects: (subject: NamedNode) => Promise<ProjectDetails[]>,
    getSocial: (subject: NamedNode) => SocialPresentation
}

export interface ProfileMutationService {
    processHeadingMutations: (subject: NamedNode, mutationPlan: HeadingMutationPlan) => Promise<void>
    processContactInfoMutations: (subject: NamedNode, mutationPlan: ContactMutationPlan) => Promise<void>
    processBioMutations: (subject: NamedNode, mutationPlan: BioMutationPlan) => Promise<void>
    processEducationMutations: (subject: NamedNode, mutationPlan: EducationMutationPlan) => Promise<void>
    processLanguageMutations: (subject: NamedNode, mutationPlan: LanguageMutationPlan, orderedRows?: LanguageRow[]) => Promise<void>
    processProjectsMutations: (subject: NamedNode, mutationPlan: ProjectMutationPlan) => Promise<void>
    processResumeMutations: (subject: NamedNode, mutationPlan: ResumeMutationPlan) => Promise<void>
    processSkillsMutations: (subject: NamedNode, mutationPlan: SkillMutationPlan) => Promise<void>
    processSocialMutations: (subject: NamedNode, mutationPlan: SocialMutationPlan, orderedRows?: SocialRow[]) => Promise<void>
}


export interface AclLogic {
    findAclDocUrl: (url: NamedNode) => Promise<string | undefined>,
    findEffectiveAcl: (resourceURL: string | NamedNode) => Promise<ACLContext>,
    findAccessGrants: (resourceURL: string | NamedNode) => Promise<Authorization[]>,
    classifyContainerScope: (context: ACLContext) => ContainerAccessScope,
    isProtectedResource: (resourceURL: string | NamedNode) => boolean,
    classifyAccessControlSubject: (principle: string) => Promise<AccessControlSubject | undefined>,
    roleFromModes: (modes: Iterable<AccessMode>) => AccessRole,
    modesFromRole: (role: AccessRole) => AccessMode[],
    publicRoleFromModes: (modes: Iterable<AccessMode>) => PublicAccessRole,
    modesFromPublicRole: (role: PublicAccessRole) => AccessMode[],
    planGrant: (resourceURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]) => Promise<PatchPlan>,
    planGrantContainer: (containerURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]) => Promise<PatchPlan>,
    planGrantContainerAndContents: (containerURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]) => Promise<PatchPlan>,
    planGrantContainerContents: (containerURL: string | NamedNode, subject: AccessSubject, modes: AccessMode[]) => Promise<PatchPlan>,
    planChangeContainerAccess: (containerURL: string | NamedNode, subject: AccessSubject, change: ContainerAccessChange) => Promise<PatchPlan>,
    planSwapContainerAccess: (containerURL: string | NamedNode, subject: AccessSubject, changes: [ContainerAccessChange, ContainerAccessChange]) => Promise<PatchPlan>,
    planRevokeContainer: (containerURL: string | NamedNode, subject: AccessSubject) => Promise<PatchPlan>,
    planRevokeContainerContents: (containerURL: string | NamedNode, subject: AccessSubject) => Promise<PatchPlan>,
    planRevoke: (resourceURL: string | NamedNode, subject: AccessSubject) => Promise<PatchPlan>,
    planPublicRead: (resourceURL: string | NamedNode, enabled: boolean) => Promise<PatchPlan>,
    resetToDefault: (resourceURL: string | NamedNode) => Promise<Response>,
    applyPlan: (plan: PatchPlan) => Promise<Response>,
    setACLUserPublic: (docURI: string, me: NamedNode,
        options: {
            defaultForNew?: boolean,
            public?: []
        }
    ) => Promise<NamedNode>,
    genACLText: (docURI: string, me: NamedNode, aclURI: string,
        options: {
            defaultForNew?: boolean,
            public?: []
        }
    ) => string | undefined
    Authenticated: AccessSubject
    Public: AccessSubject
    PUBLIC_ACCESS_ROLES: readonly PublicAccessRole[]
}

export type ContainerAccessChange = {
    previousScope: ContainerAccessScope
    scope: ContainerAccessScope
    modes?: AccessMode[]
    revoke?: boolean
    authorizationIds?: string[]
}

export type { ACLContext, AccessMode, AccessSubject, Authorization, PatchPlan }

export interface InboxLogic {
    createInboxFor: (peerWebId: string, nick: string) => Promise<string>,
    getNewMessages: (user?: NamedNode) => Promise<NamedNode[]>,
    markAsRead: (url: string, date: Date) => void
}

export type ResourceDeleteOptions = {
    deleteTypeIndexes?: boolean,
    user?: NamedNode | null
}

export type ResourceAccess = {
    canEdit: boolean
    canManageAccess: boolean
    isPublic: boolean
    /** False when the server did not provide WAC-Allow metadata. */
    isPublicKnown?: boolean
}

export type ResourceAccessWithDelete = ResourceAccess & {
    canDelete: boolean
}

export type ResourceMetadata = {
    contentType: string | undefined
    access: ResourceAccess
    aclUri: string | undefined
    eTag: string | undefined
    modified: string | undefined
}

export type ResourceMetadataWithDelete = ResourceMetadata & {
    access: ResourceAccessWithDelete
}

export class ResourceUploadError extends Error {
    constructor(
        message: string,
        public readonly destinationUri?: string,
        public readonly status?: number
    ) {
        super(message)
        this.name = 'ResourceUploadError'
    }
}

export type ResourceUploadResult =
    | { success: true, file: File, uploadedUri: string }
    | { success: false, file: File, error: ResourceUploadError }

export type ResourceContent = {
    content: string
    metadata: ResourceMetadata
}

export interface ResourceLogic {
    uploadFiles: (
        files: File[],
        destination: string
    ) => Promise<ResourceUploadResult[]>,
    recursiveDelete: (resource: NamedNode, options?: ResourceDeleteOptions) => Promise<any>,
    deleteResourceAndTypeIndexIfExists: (resource: NamedNode, user?: NamedNode | null) => Promise<void>,
    fetchMetadata: (subject: NamedNode) => Promise<ResourceMetadata>,
    fetchMetadataWithDelete: (subject: NamedNode) => Promise<ResourceMetadataWithDelete>,
    fetchContentAndMetadata: (subject: NamedNode) => Promise<ResourceContent>,
    createContainer: (url: string) => Promise<void>,
    isContainer: (resource: NamedNode) => boolean,
    getContainerMembers: (resource: NamedNode) => NamedNode[],
    getContainerMemberCount: (resource: NamedNode) => number,
    getContainerIndexThing: (container: NamedNode) => NamedNode,
    containerHasIndexDocument: (container: NamedNode) => boolean,
    isProtectedResource: (resource: string | NamedNode) => Promise<boolean>,
    isStorageRoot: (resource: NamedNode) => boolean,
    isHiddenFile: (resource: NamedNode) => boolean,
    isMediaType: (resource: NamedNode, mediaType: string) => boolean,
    isImage: (resource: NamedNode) => boolean,
    isAudio: (resource: NamedNode) => boolean,
    isVideo: (resource: NamedNode) => boolean,
    isWebId: (resource: string | NamedNode) => boolean
}

export interface TypeIndexLogic {
    getRegistrations: (instance, theClass) => Node[],
    loadTypeIndexesFor: (user: NamedNode) => Promise<Array<TypeIndexScope>>,
    loadCommunityTypeIndexes: (user: NamedNode) => Promise<Array<TypeIndexScope>>,
    loadAllTypeIndexes: (user: NamedNode) => Promise<Array<TypeIndexScope>>,
    getScopedAppInstances: (klass: NamedNode, user: NamedNode) => Promise<ScopedApp[]>,
    getAppInstances: (klass: NamedNode) => Promise<NamedNode[]>,
    suggestPublicTypeIndex: (me: NamedNode) => NamedNode,
    suggestPrivateTypeIndex: (preferencesFile: NamedNode) => NamedNode,
    registerInTypeIndex: (instance: NamedNode, index: NamedNode, theClass: NamedNode) => Promise<NamedNode | null>,
    deleteTypeIndexRegistration: (item: any) => Promise<void>,
    deleteTypeIndexRegistrationForResource: (resource: NamedNode, user: NamedNode) => Promise<boolean>,
    getScopedAppsFromIndex: (scope: TypeIndexScope, theClass: NamedNode | null) => Promise<ScopedApp[]>,
}

export type DirectorySource = 'contacts' | 'friends' | 'catalog' | 'groups'

export type DirectoryRelationshipLabel = 'Friend' | 'People' | 'Contact' | 'Group'

export type DirectoryEntry = {
    kind: 'person' | 'group'
    uri: string
    label: string
    searchableLabels?: string[]
    subjectType: 'agent' | 'agentGroup'
    relationshipLabel: DirectoryRelationshipLabel
    sources: DirectorySource[]
}

export type DirectorySearchOptions = {
    query?: string
    sources?: DirectorySource[]
    catalogUrl?: string
    user?: NamedNode | null
    maxFoafDistance?: number
}

export interface DirectoryLogic {
    search: (options?: DirectorySearchOptions) => Promise<DirectoryEntry[]>
}

export interface SolidLogic {
    store: LiveStore,
    authn: AuthnLogic,
    acl: AclLogic,
    resource: ResourceLogic,
    profile: ProfileLogic,
    inbox: InboxLogic,
    typeIndex: TypeIndexLogic,
    chat: ChatLogic,
    directory: DirectoryLogic,
    load: (doc: NamedNode | NamedNode[] | string) => void,
    updatePromise: (del: Array<Statement>, ins: Array<Statement>) => Promise<void>,
    clearStore: () => void
}
