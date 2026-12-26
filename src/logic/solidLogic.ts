import * as rdf from 'rdflib'
import { LiveStore, NamedNode, Statement } from 'rdflib'
import { createAclLogic } from '../acl/aclLogic'
import { SolidAuthnLogic } from '../authn/SolidAuthnLogic'
import type { SessionWithLegacyEvents } from '../authSession/authSession'
import { flagAuthorizationOnSessionTransitions } from '../authSession/flagAuthorizationOnTransitions'
import { createChatLogic } from '../chat/chatLogic'
import { createInboxLogic } from '../inbox/inboxLogic'
import { createNotificationLogic } from '../notification/notificationLogic'
import { createResourceLogic } from '../resource/resourceLogic'
import { createProfileLogic } from '../profile/profileLogic'
import { createTypeIndexLogic } from '../typeIndex/typeIndexLogic'
import { createDirectoryLogic } from '../directory/directoryLogic'
import { createContainerLogic } from '../util/containerLogic'
import { createUtilityLogic } from '../util/utilityLogic'
import type { AuthnLogic, SolidLogic } from '../types'
import * as debug from '../util/debug'
import { invalidateStoreGeneration } from './storeGeneration'
/*
** It is important to distinquish `fetch`, a function provided by the browser
** and `Fetcher`, a helper object for the rdflib Store which turns it
** into a `ConnectedStore` or a `LiveStore`.  A Fetcher object is
** available at store.fetcher, and `fetch` function at `store.fetcher._fetch`,
*/
export function createSolidLogic(specialFetch: { fetch: (url: any, requestInit: any) => any }, session: SessionWithLegacyEvents): SolidLogic {

    debug.log('SolidLogic: Unique instance created.  There should only be one of these.')
    const store: LiveStore = rdf.graph() as LiveStore
    rdf.fetcher(store, {fetch: specialFetch.fetch}) // Attach a web I/O module, store.fetcher
    store.updater = new rdf.UpdateManager(store) // Add real-time live updates store.updater
    store.features = [] // disable automatic node merging on store load
    // Whose credentials a request would carry changed: mark every recorded
    // response out-of-date so editability answers "unknown" instead of the
    // previous identity's access. Decision points repair with
    // ensureDocumentAuthorization() (see flagAuthorizationOnTransitions.ts).
    const authn: AuthnLogic = new SolidAuthnLogic(session)

    // The subscription is released with the auth logic: both belong to this
    // instance's lifetime, so replacing a SolidLogic instance does not leave
    // the old store subscribed to the session.
    const disposeAuthn = authn.dispose?.bind(authn)
    authn.dispose = (): void => {
      unsubscribeAuthorization()
      disposeAuthn?.()
    }
    
    const acl = createAclLogic(store)
    const containerLogic = createContainerLogic(store)
    const utilityLogic = createUtilityLogic(store, acl, containerLogic)
    const profile = createProfileLogic(store, authn, utilityLogic)
    const chat = createChatLogic(store, profile)
    const inbox = createInboxLogic(store, profile, utilityLogic, containerLogic, acl)
    const notification = createNotificationLogic(store)
    const typeIndex = createTypeIndexLogic(store, authn, profile, utilityLogic)
    const directory = createDirectoryLogic(store, authn, typeIndex)
    const resource = createResourceLogic(store, acl, containerLogic, typeIndex, notification)
    const unsubscribeAuthorization = flagAuthorizationOnSessionTransitions(store, session)
    debug.log('SolidAuthnLogic initialized')

    function load(doc: NamedNode | NamedNode[] | string) {
        return store.fetcher.load(doc)
    }

    // @@@@ use the one in rdflib.js when it is available and delete this
    function updatePromise(
        del: Array<Statement>,
        ins: Array<Statement> = []
    ): Promise<void> {
        return new Promise((resolve, reject) => {
        store.updater.update(del, ins, function (_uri, ok, errorBody) {
            if (!ok) {
            reject(new Error(errorBody))
            } else {
            resolve()
            }
        }) // callback
        }) // promise
    }

    function clearStore() {
        invalidateStoreGeneration(store)
        store.statements.slice().forEach(store.remove.bind(store))
    }

    return {
        store,
        authn,
        acl,
        resource,
        inbox,
        chat,
        profile,
        typeIndex,
        notification,
        directory,
        load,
        updatePromise,
        clearStore
    }
}
