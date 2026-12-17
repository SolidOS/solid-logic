import { BlankNode, type Literal, type Statement as StatementType } from 'rdflib'

type Term = { termType: string, value: string }

const termKey = (term: Term) => {
  if (term.termType === 'Literal') {
    const literal = term as Literal
    return [
      literal.termType,
      literal.value,
      literal.language,
      literal.datatype.value
    ]
  }
  return [term.termType, term.value]
}

const statementsByBlankNode = (statements: StatementType[]) => {
  const index = new Map<string, StatementType[]>()
  statements.forEach(statement => {
    const blankNodeValues = new Set(
      [statement.subject, statement.object, statement.graph]
        .filter((term): term is BlankNode => term.termType === 'BlankNode')
        .map(term => term.value)
    )
    blankNodeValues.forEach(value => {
      const indexedStatements = index.get(value) ?? []
      indexedStatements.push(statement)
      index.set(value, indexedStatements)
    })
  })
  return index
}

const reconciliationError = () =>
  new Error('Resource refresh could not safely reconcile blank nodes')
const MAX_SIGNATURE_WORK = 20000
const MAX_SIGNATURE_LENGTH = 64000

export function reconcileBlankNodes (
  previousStatements: StatementType[],
  refreshedStatements: StatementType[],
  liveStatements: StatementType[]
): Map<string, BlankNode> {
  const previousStatementIndex = statementsByBlankNode(previousStatements)
  const refreshedStatementIndex = statementsByBlankNode(refreshedStatements)
  const signatureCaches = new WeakMap<
    Map<string, StatementType[]>,
    Map<string, string>
  >()
  let signatureWork = 0
  const chargeSignatureWork = () => {
    signatureWork += 1
    if (signatureWork > MAX_SIGNATURE_WORK) throw reconciliationError()
  }
  const blankNodeSignature = (
    statementIndex: Map<string, StatementType[]>,
    target: BlankNode,
    includeLiteralValue: boolean
  ): string => {
    const signatureCache = signatureCaches.get(statementIndex) ?? new Map<string, string>()
    signatureCaches.set(statementIndex, signatureCache)
    const signatureFor = (
      node: BlankNode,
      ancestors: Set<string>,
      depth: number
    ): string => {
      const cacheKey = JSON.stringify([
        node.value,
        includeLiteralValue,
        depth,
        [...ancestors].sort()
      ])
      const cachedSignature = signatureCache.get(cacheKey)
      if (cachedSignature !== undefined) return cachedSignature
      chargeSignatureWork()
      if (depth > 20) {
        signatureCache.set(cacheKey, 'blank:depth-limit')
        return 'blank:depth-limit'
      }
      if (ancestors.has(node.value)) {
        signatureCache.set(cacheKey, 'blank:cycle')
        return 'blank:cycle'
      }
      const nextAncestors = new Set(ancestors)
      nextAncestors.add(node.value)
      const isTarget = (term: Term) =>
        term.termType === 'BlankNode' && term.value === node.value
      const describe = (term: Term): string => {
        if (isTarget(term)) return 'self'
        if (term.termType === 'BlankNode') {
          if (!includeLiteralValue) return 'blank'
          return `blank:${signatureFor(term as BlankNode, nextAncestors, depth + 1)}`
        }
        if (term.termType === 'Literal') {
          const literal = term as Literal
          const key = includeLiteralValue
            ? termKey(literal)
            : [literal.termType, literal.language, literal.datatype.value]
          return `literal:${JSON.stringify(key)}`
        }
        return JSON.stringify(termKey(term))
      }
      const signature = (statementIndex.get(node.value) ?? [])
        .map(statement => [
          describe(statement.subject),
          describe(statement.predicate),
          describe(statement.object),
          describe(statement.graph)
        ].join('|'))
        .sort()
        .join('||')
      if (signature.length > MAX_SIGNATURE_LENGTH) throw reconciliationError()
      signatureCache.set(cacheKey, signature)
      return signature
    }
    return signatureFor(target, new Set(), 0)
  }

  const previousBlankNodes = new Map<string, BlankNode>()
  previousStatements.forEach(statement => {
    ;[statement.subject, statement.object, statement.graph]
      .filter((term): term is BlankNode => term.termType === 'BlankNode')
      .forEach(term => previousBlankNodes.set(term.value, term))
  })
  const previousBySignature = new Map<string, BlankNode[]>()
  const previousByShape = new Map<string, BlankNode[]>()
  previousBlankNodes.forEach(blankNode => {
    const signature = blankNodeSignature(previousStatementIndex, blankNode, true)
    const matches = previousBySignature.get(signature) ?? []
    matches.push(blankNode)
    previousBySignature.set(signature, matches)
    const shape = blankNodeSignature(previousStatementIndex, blankNode, false)
    const shapeMatches = previousByShape.get(shape) ?? []
    shapeMatches.push(blankNode)
    previousByShape.set(shape, shapeMatches)
  })

  const blankNodeMappings = new Map<string, BlankNode>()
  const mappedPreviousBlankNodes = new Set<string>()
  const refreshedBlankNodes = new Map<string, BlankNode>()
  refreshedStatements.forEach(statement => {
    ;[statement.subject, statement.object, statement.graph]
      .filter((term): term is BlankNode => term.termType === 'BlankNode')
      .forEach(term => refreshedBlankNodes.set(term.value, term))
  })
  let mappingsAdded = true
  while (mappingsAdded) {
    mappingsAdded = false
    const ambiguousNodes = new Set<string>()
    const mapExactMatches = () => {
      let exactMappingsAdded = true
      while (exactMappingsAdded) {
        exactMappingsAdded = false
        refreshedBlankNodes.forEach(blankNode => {
          if (blankNodeMappings.has(blankNode.value)) return
          const signatureMatches = previousBySignature
            .get(blankNodeSignature(refreshedStatementIndex, blankNode, true)) ?? []
          const matches = signatureMatches.filter(match => !mappedPreviousBlankNodes.has(match.value))
          if (matches.length > 1) {
            ambiguousNodes.add(blankNode.value)
          } else if (matches.length === 1) {
            blankNodeMappings.set(blankNode.value, matches[0])
            mappedPreviousBlankNodes.add(matches[0].value)
            exactMappingsAdded = true
            mappingsAdded = true
          }
        })
      }
    }
    mapExactMatches()

    const findAnchoredMatches = (blankNode: BlankNode) => {
      const anchoredMatches = new Map<string, BlankNode>()
      refreshedStatements.forEach(statement => {
        const subjectMapping = statement.subject.termType === 'BlankNode'
          ? blankNodeMappings.get(statement.subject.value)
          : undefined
        const objectIsTarget = statement.object.termType === 'BlankNode' &&
          statement.object.value === blankNode.value
        if (subjectMapping && objectIsTarget) {
          liveStatements
            .filter(previous =>
              previous.subject.termType === 'BlankNode' &&
              previous.subject.value === subjectMapping.value &&
              JSON.stringify(termKey(previous.predicate)) === JSON.stringify(termKey(statement.predicate)) &&
              previous.object.termType === 'BlankNode'
            )
            .forEach(previous => {
              const candidate = previous.object as BlankNode
              if (!mappedPreviousBlankNodes.has(candidate.value)) {
                anchoredMatches.set(candidate.value, candidate)
              }
            })
        }
        if (statement.subject.termType === 'NamedNode' && objectIsTarget) {
          liveStatements
            .filter(previous =>
              previous.subject.termType === 'NamedNode' &&
              JSON.stringify(termKey(previous.subject)) === JSON.stringify(termKey(statement.subject)) &&
              JSON.stringify(termKey(previous.predicate)) === JSON.stringify(termKey(statement.predicate)) &&
              previous.object.termType === 'BlankNode'
            )
            .forEach(previous => {
              const candidate = previous.object as BlankNode
              if (!mappedPreviousBlankNodes.has(candidate.value)) {
                anchoredMatches.set(candidate.value, candidate)
              }
            })
        }
        const objectMapping = statement.object.termType === 'BlankNode'
          ? blankNodeMappings.get(statement.object.value)
          : undefined
        const subjectIsTarget = statement.subject.termType === 'BlankNode' &&
          statement.subject.value === blankNode.value
        if (objectMapping && subjectIsTarget) {
          liveStatements
            .filter(previous =>
              previous.object.termType === 'BlankNode' &&
              previous.object.value === objectMapping.value &&
              JSON.stringify(termKey(previous.predicate)) === JSON.stringify(termKey(statement.predicate)) &&
              previous.subject.termType === 'BlankNode'
            )
            .forEach(previous => {
              const candidate = previous.subject as BlankNode
              if (!mappedPreviousBlankNodes.has(candidate.value)) {
                anchoredMatches.set(candidate.value, candidate)
              }
            })
        }
        if (statement.object.termType === 'NamedNode' && subjectIsTarget) {
          liveStatements
            .filter(previous =>
              previous.object.termType === 'NamedNode' &&
              JSON.stringify(termKey(previous.object)) === JSON.stringify(termKey(statement.object)) &&
              JSON.stringify(termKey(previous.predicate)) === JSON.stringify(termKey(statement.predicate)) &&
              previous.subject.termType === 'BlankNode'
            )
            .forEach(previous => {
              const candidate = previous.subject as BlankNode
              if (!mappedPreviousBlankNodes.has(candidate.value)) {
                anchoredMatches.set(candidate.value, candidate)
              }
            })
        }
      })
      return [...anchoredMatches.values()]
        .filter(candidate => previousBlankNodes.has(candidate.value))
    }

    let anchoredMappingsAdded = true
    while (anchoredMappingsAdded) {
      anchoredMappingsAdded = false
      refreshedBlankNodes.forEach(blankNode => {
        if (blankNodeMappings.has(blankNode.value)) return
        const anchoredMatches = findAnchoredMatches(blankNode)
        if (anchoredMatches.length > 1) {
            ambiguousNodes.add(blankNode.value)
        } else if (anchoredMatches.length === 1) {
            const match = anchoredMatches[0]
            blankNodeMappings.set(blankNode.value, match)
            mappedPreviousBlankNodes.add(match.value)
            anchoredMappingsAdded = true
            mappingsAdded = true
        }
      })
    }

    refreshedBlankNodes.forEach(blankNode => {
      if (blankNodeMappings.has(blankNode.value)) return
      const shapeMatches = (previousByShape
        .get(blankNodeSignature(refreshedStatementIndex, blankNode, false)) ?? [])
        .filter(match => !mappedPreviousBlankNodes.has(match.value))
      if (shapeMatches.length > 1) {
        ambiguousNodes.add(blankNode.value)
      } else if (shapeMatches.length === 1) {
        blankNodeMappings.set(blankNode.value, shapeMatches[0])
        mappedPreviousBlankNodes.add(shapeMatches[0].value)
        mappingsAdded = true
      }
    })
    if (!mappingsAdded && ambiguousNodes.size > 0) throw reconciliationError()
  }
  return blankNodeMappings
}
