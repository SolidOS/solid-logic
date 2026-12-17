import { describe, expect, it } from 'vitest'
import { BlankNode, literal, st, sym } from 'rdflib'
import { reconcileBlankNodes } from '../../src/resource/blankNodeReconciliation'

const document = sym('https://example.com/doc.ttl')
const childPredicate = sym('https://example.com/child')
const namePredicate = sym('https://example.com/name')
const nextPredicate = sym('https://example.com/next')
const remotePredicate = sym('https://example.com/remote')

describe('reconcileBlankNodes', () => {
  it('maps a blank node when its literal value changes', () => {
    const previousChild = new BlankNode()
    const refreshedChild = new BlankNode()
    const previous = [
      st(document, childPredicate, previousChild, document),
      st(previousChild, namePredicate, literal('old'), document)
    ]
    const refreshed = [
      st(document, childPredicate, refreshedChild, document),
      st(refreshedChild, namePredicate, literal('new'), document)
    ]

    expect(reconcileBlankNodes(previous, refreshed, previous).get(refreshedChild.value))
      .toBe(previousChild)
  })

  it('rejects ambiguous shape matches instead of guessing', () => {
    const firstPreviousChild = new BlankNode()
    const secondPreviousChild = new BlankNode()
    const refreshedChild = new BlankNode()
    const previous = [
      st(document, childPredicate, firstPreviousChild, document),
      st(document, childPredicate, secondPreviousChild, document),
      st(firstPreviousChild, namePredicate, literal('same'), document),
      st(secondPreviousChild, namePredicate, literal('same'), document)
    ]
    const refreshed = [
      st(document, childPredicate, refreshedChild, document),
      st(refreshedChild, namePredicate, literal('changed'), document)
    ]

    expect(() => reconcileBlankNodes(previous, refreshed, previous))
      .toThrow('could not safely reconcile blank nodes')
  })

  it('uses a unique named-subject anchor when the blank-node shape changes', () => {
    const previousChild = new BlankNode()
    const refreshedChild = new BlankNode()
    const previous = [
      st(document, childPredicate, previousChild, document),
      st(previousChild, namePredicate, literal('local edit'), document)
    ]
    const refreshed = [
      st(document, childPredicate, refreshedChild, document),
      st(refreshedChild, namePredicate, literal('remote value'), document),
      st(refreshedChild, remotePredicate, literal('new property'), document)
    ]

    expect(reconcileBlankNodes(previous, refreshed, previous).get(refreshedChild.value))
      .toBe(previousChild)
  })

  it('resolves exact matches before ambiguous shape matches', () => {
    const previousAlice = new BlankNode()
    const previousBob = new BlankNode()
    const refreshedAlice = new BlankNode()
    const refreshedBob = new BlankNode()
    const previous = [
      st(document, childPredicate, previousAlice, document),
      st(document, childPredicate, previousBob, document),
      st(previousAlice, namePredicate, literal('Alice'), document),
      st(previousBob, namePredicate, literal('Bob'), document)
    ]
    const refreshed = [
      st(document, childPredicate, refreshedAlice, document),
      st(refreshedAlice, namePredicate, literal('Alicia'), document),
      st(document, childPredicate, refreshedBob, document),
      st(refreshedBob, namePredicate, literal('Bob'), document)
    ]

    const mappings = reconcileBlankNodes(previous, refreshed, previous)

    expect(mappings.get(refreshedBob.value)).toBe(previousBob)
    expect(mappings.get(refreshedAlice.value)).toBe(previousAlice)
  })

  it('documents the heuristic for a structurally identical replacement', () => {
    const previousChild = new BlankNode()
    const refreshedChild = new BlankNode()
    const previous = [
      st(document, childPredicate, previousChild, document),
      st(previousChild, namePredicate, literal('same'), document)
    ]
    const refreshed = [
      st(document, childPredicate, refreshedChild, document),
      st(refreshedChild, namePredicate, literal('same'), document)
    ]

    expect(reconcileBlankNodes(previous, refreshed, previous).get(refreshedChild.value))
      .toBe(previousChild)
  })

  it('handles circular blank-node relationships', () => {
    const previousRoot = new BlankNode()
    const previousNext = new BlankNode()
    const refreshedRoot = new BlankNode()
    const refreshedNext = new BlankNode()
    const previous = [
      st(document, childPredicate, previousRoot, document),
      st(previousRoot, nextPredicate, previousNext, document),
      st(previousNext, nextPredicate, previousRoot, document)
    ]
    const refreshed = [
      st(document, childPredicate, refreshedRoot, document),
      st(refreshedRoot, nextPredicate, refreshedNext, document),
      st(refreshedNext, nextPredicate, refreshedRoot, document)
    ]

    const mappings = reconcileBlankNodes(previous, refreshed, previous)

    expect(mappings.get(refreshedRoot.value)).toBe(previousRoot)
    expect(mappings.get(refreshedNext.value)).toBe(previousNext)
  })

  it('rejects densely connected blank-node graphs within a bounded budget', () => {
    const createDenseGraph = (prefix: string) => {
      const nodes = Array.from({ length: 10 }, (_, index) =>
        new BlankNode(`${prefix}-${index}`)
      )
      const statements = nodes.map(node =>
        st(document, childPredicate, node, document)
      )
      nodes.forEach(node => {
        nodes.forEach(other => {
          if (node !== other) {
            statements.push(st(node, nextPredicate, other, document))
          }
        })
      })
      return statements
    }

    expect(() => reconcileBlankNodes(
      createDenseGraph('previous'),
      createDenseGraph('refreshed'),
      createDenseGraph('live')
    )).toThrow('could not safely reconcile blank nodes')
  })
})
