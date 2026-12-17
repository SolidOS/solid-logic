const storeGenerations = new WeakMap<object, number>()

export function getStoreGeneration(store: object): number {
  return storeGenerations.get(store) ?? 0
}

export function invalidateStoreGeneration(store: object): void {
  storeGenerations.set(store, getStoreGeneration(store) + 1)
}
