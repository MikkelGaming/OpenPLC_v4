/** Editor pin geometry only. Compiler declarations must still retain VAR_IN_OUT. */
export const blockOutputVariables = <T extends { class: string }>(variables: T[], legacyInOut = false): T[] =>
  variables.filter((variable) => variable.class === 'output' || (legacyInOut && variable.class === 'inOut'))

/** Persisted two-sided blocks keep their geometry when opened, duplicated or updated. */
export function hasLegacyInOutPins(data: Record<string, unknown>): boolean {
  const variant = data.variant as { variables?: { name: string; class: string }[] } | undefined
  const names = new Set((variant?.variables ?? []).filter((v) => v.class === 'inOut').map((v) => v.name))
  const outputs = data.outputHandles as { id?: string }[] | undefined
  const handles = data.handles as { id?: string; type?: string }[] | undefined
  return (
    (outputs ?? []).some((h) => h.id && names.has(h.id)) ||
    (handles ?? []).some((h) => h.type === 'source' && h.id && names.has(h.id))
  )
}

type PinNode = { id: string; type?: string; data: Record<string, unknown> }
type PinEdge = { source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }

/** A reference pin needs one writable variable, never a literal or a computed block result. */
export function inOutConnectionError(
  connection: PinEdge,
  graph: { nodes: PinNode[]; edges: PinEdge[] },
): string | undefined {
  const target = graph.nodes.find((node) => node.id === connection.target && node.type === 'block')
  const variables = (target?.data.variant as { variables?: { name: string; class: string }[] } | undefined)?.variables
  if (!variables?.some((v) => v.class === 'inOut' && v.name === connection.targetHandle)) return
  if (graph.edges.some((e) => e.target === connection.target && e.targetHandle === connection.targetHandle))
    return `VAR_IN_OUT ${connection.targetHandle} already has a variable connected.`
  const source = graph.nodes.find((node) => node.id === connection.source)
  const name = (source?.data.variable as { name?: string } | undefined)?.name ?? ''
  if (!['input-variable', 'inout-variable'].includes(source?.type ?? '') || !isWritableVariableName(name))
    return `Connect a writable variable to VAR_IN_OUT ${connection.targetHandle}; literals and block outputs cannot be used.`
}

export function isWritableVariableName(name: string): boolean {
  return (
    !/^(TRUE|FALSE)$/i.test(name) &&
    /^[A-Za-z_][A-Za-z0-9_]*(?:(?:\.[A-Za-z_][A-Za-z0-9_]*)|(?:\[\s*-?\d+(?:\s*,\s*-?\d+)*\s*\]))*$/.test(name)
  )
}
