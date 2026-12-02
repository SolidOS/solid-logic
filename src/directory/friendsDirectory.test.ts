import { graph, literal, st, sym } from 'rdflib'
import { describe, expect, it, vi } from 'vitest'
import { createDirectoryLogic } from './directoryLogic'
import { createFriendsDirectoryDiscovery } from './friendsDirectory'
import { ns } from '../util/ns'

describe('friends directory discovery', () => {
  it('finds a friend by the WebID account name when no stored name is available', async () => {
    const store = graph() as any
    const user = sym('https://pod.example/profile/card#me')
    const friend = sym('https://sharonsolidosplayground.com/timmy/profile/card#me')
    store.add(st(user, ns.foaf('knows'), friend, user.doc()))
    store.fetcher = { load: vi.fn().mockResolvedValue(undefined) }
    const directory = createDirectoryLogic(store, {} as any, {} as any)
    const entries = await directory.search({
      user,
      sources: ['friends'],
      maxFoafDistance: 1,
      query: 'ti'
    })

    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'person',
      uri: friend.value,
      label: 'timmy'
    }))
  })

  it('finds a friend of a friend by the WebID account name', async () => {
    const store = graph() as any
    const user = sym('https://pod.example/profile/card#me')
    const friend = sym('https://dimitri.example/profile/card#me')
    const friendOfFriend = sym('https://pod.example/marcus/profile/card#me')
    store.add(st(user, ns.foaf('knows'), friend, user.doc()))
    store.add(st(friend, ns.foaf('knows'), friendOfFriend, friend.doc()))
    store.fetcher = { load: vi.fn().mockResolvedValue(undefined) }
    const directory = createDirectoryLogic(store, {} as any, {} as any)

    const entries = await directory.search({
      user,
      sources: ['friends'],
      maxFoafDistance: 3,
      query: 'marcus'
    })

    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'person',
      uri: friendOfFriend.value,
      label: 'marcus',
      relationshipLabel: 'People'
    }))
  })

  it('finds a friend by a profile nickname', async () => {
    const store = graph() as any
    const user = sym('https://pod.example/user/profile/card#me')
    const friend = sym('https://pod.example/friend/profile/card#me')
    store.add(st(user, ns.foaf('knows'), friend, user.doc()))
    store.add(st(friend, ns.foaf('nick'), literal('Sunny'), friend.doc()))
    store.fetcher = { load: vi.fn().mockResolvedValue(undefined) }
    const directory = createDirectoryLogic(store, {} as any, {} as any)

    const entries = await directory.search({ user, sources: ['friends'], query: 'sunny' })

    expect(entries).toContainEqual(expect.objectContaining({ uri: friend.value, label: 'Sunny' }))
  })

  it('emits each person once when paths converge or form a cycle', async () => {
    const store = graph() as any
    const user = sym('https://pod.example/user/profile/card#me')
    const first = sym('https://pod.example/first/profile/card#me')
    const second = sym('https://pod.example/second/profile/card#me')
    const mutual = sym('https://pod.example/mutual/profile/card#me')
    store.add(st(user, ns.foaf('knows'), first, user.doc()))
    store.add(st(user, ns.foaf('knows'), second, user.doc()))
    store.add(st(first, ns.foaf('knows'), mutual, first.doc()))
    store.add(st(second, ns.foaf('knows'), mutual, second.doc()))
    store.add(st(mutual, ns.foaf('knows'), user, mutual.doc()))
    store.fetcher = { load: vi.fn().mockResolvedValue(undefined) }
    const onEntry = vi.fn()

    await createFriendsDirectoryDiscovery(store).discoverFoafPeople(user, 3, onEntry)

    expect(onEntry.mock.calls.map(([entry]) => entry.uri).sort()).toEqual(
      [first.value, second.value, mutual.value].sort()
    )
    expect(onEntry.mock.calls.find(([entry]) => entry.uri === mutual.value)?.[0].relationshipLabel).toBe('People')
  })
})
