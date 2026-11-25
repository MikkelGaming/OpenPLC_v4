import type { PLCDataType, PLCProjectData, PLCStructureVariable, PLCVariable } from '@root/types/PLC/open-plc'

import { StandardFunctionBlocks } from '../data/library/standard-function-blocks'

export type SymbolTarget = { kind: 'pou' | 'gvl' | 'resource' | 'datatype'; name: string; member?: string }
export type ProjectSymbol = {
  name: string
  type?: PLCStructureVariable['type']
  detail: string
  documentation?: string
  target: SymbolTarget
  kind: 'variable' | 'module' | 'type' | 'function'
}

/** Editor-only lexical mask. Never rewrites the project or generated source. */
export function symbolCodeMask(source: string, cpp = false): string {
  const chars = source.split('')
  for (let i = 0; i < source.length; ) {
    const start = i
    if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i)
      i = end < 0 ? source.length : end
    } else if (source.startsWith(cpp ? '/*' : '(*', i)) {
      const open = cpp ? '/*' : '(*',
        close = cpp ? '*/' : '*)'
      let depth = 1
      i += 2
      while (i < source.length && depth) {
        if (!cpp && source.startsWith(open, i)) {
          depth++
          i += 2
        } else if (source.startsWith(close, i)) {
          depth--
          i += 2
        } else i++
      }
    } else if (cpp && source.startsWith('R"', i)) {
      const opening = source.indexOf('(', i + 2)
      const terminator = `)${source.slice(i + 2, opening)}"`
      const end = opening < 0 ? -1 : source.indexOf(terminator, opening + 1)
      i = end < 0 ? source.length : end + terminator.length
    } else if (source[i] === '"' || source[i] === "'") {
      const quote = source[i++]
      while (i < source.length) {
        if (source[i] === (cpp ? '\\' : '$')) i += 2
        else if (source[i++] === quote) break
      }
    } else {
      i++
      continue
    }
    for (let j = start; j < Math.min(i, source.length); j++) if (chars[j] !== '\n' && chars[j] !== '\r') chars[j] = '\0'
  }
  return chars.join('')
}
/** A complete access chain, with an optional unfinished last name for completion. */
export function symbolAccess(source: string, offset: number, cpp = false, definition = false): string | undefined {
  const mask = symbolCodeMask(source, cpp)
  if (offset > 0 && mask[offset - 1] !== source[offset - 1]) return undefined
  let end = offset
  if (definition) while (/\w/.test(mask[end] ?? '') && end < mask.length) end++
  const match = mask
    .slice(0, end)
    .match(/[A-Za-z_]\w*(?:\s*\[[^\]\r\n]*\])*(?:\s*\.\s*[A-Za-z_]\w*(?:\s*\[[^\]\r\n]*\])*)*(?:\s*\.\s*)?$/)
  // An empty root is valid while Ctrl+Space starts a new expression.
  if (!match) return definition ? undefined : ''
  const start = end - match[0].length
  if (/[\w.]/.test(mask[start - 1] ?? '') || mask.slice(Math.max(0, start - 2), start) === '->') return undefined
  return match[0].replace(/\s*\.\s*/g, '.').trim()
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const cppSupported = (type: PLCStructureVariable['type']) =>
  type.definition === 'base-type' || (type.definition === 'array' && type.data.baseType.definition === 'base-type')

function variableSymbol(
  v: Pick<PLCVariable, 'name' | 'type'> & Partial<PLCVariable>,
  target: SymbolTarget,
): ProjectSymbol {
  return {
    name: v.name,
    type: v.type,
    detail: `${v.type.value}${v.location ? ` AT ${v.location}` : ''}${v.retain ? ' RETAIN' : ''}`,
    documentation: v.documentation,
    target: { ...target, member: v.name },
    kind: 'variable',
  }
}

/** The native bridge exports authored scalar/array aliases, not STruC++ STRUCT members. */
export function projectRootSymbols(project: PLCProjectData, pouName: string, cpp = false): ProjectSymbol[] {
  const pou = project.pous.find((p) => same(p.data.name, pouName))
  const locals = (pou?.data.variables ?? [])
    .filter((v) => !cpp || cppSupported(v.type))
    .map((v) => variableSymbol(v, { kind: 'pou', name: pou?.data.name ?? pouName }))
  if (!pou && !cpp) {
    const list = project.globalVariableLists?.find((l) => l.name === pouName)
    const type = project.dataTypes.find((t) => t.name === pouName)
    if (list) locals.push(...list.variables.map((v) => variableSymbol(v, { kind: 'gvl', name: list.name })))
    else if (pouName === 'Resource')
      locals.push(
        ...project.configuration.resource.globalVariables.map((v) =>
          variableSymbol(v, { kind: 'resource', name: 'Resource' }),
        ),
      )
    else if (type?.derivation === 'structure')
      locals.push(
        ...type.variable.map((v) =>
          variableSymbol(
            { name: v.name, type: v.type, documentation: v.documentation },
            { kind: 'datatype', name: type.name },
          ),
        ),
      )
  }
  const lists: ProjectSymbol[] = (project.globalVariableLists ?? []).map((list) => ({
    name: list.name,
    detail: 'Global variable list',
    documentation: list.documentation,
    target: { kind: 'gvl', name: list.name },
    kind: 'module',
  }))
  const types: ProjectSymbol[] = cpp
    ? []
    : project.dataTypes.map((type) => ({
        name: type.name,
        detail: type.derivation,
        target: { kind: 'datatype', name: type.name },
        kind: 'type',
      }))
  const functions: ProjectSymbol[] = cpp
    ? []
    : project.pous
        .filter((p) => p.type !== 'program')
        .map((p) => ({
          name: p.data.name,
          detail: p.type,
          documentation: p.data.documentation,
          target: { kind: 'pou', name: p.data.name },
          kind: 'function',
        }))
  // Resource globals need a VAR_EXTERNAL in a POU. Navigation follows that declaration.
  for (const local of locals) {
    const declaration = pou?.data.variables.find((v) => v.name === local.name)
    if (declaration?.class === 'external') {
      const global = project.configuration.resource.globalVariables.find((v) => same(v.name, local.name))
      if (global) local.target = { kind: 'resource', name: 'Resource', member: global.name }
    }
  }
  return [...new Map([...functions, ...types, ...lists, ...locals].map((s) => [s.name.toLowerCase(), s])).values()]
}

function members(project: PLCProjectData, symbol: ProjectSymbol, cpp: boolean): ProjectSymbol[] {
  if (symbol.kind === 'module') {
    const list = project.globalVariableLists?.find((l) => l.name === symbol.target.name)
    return (list?.variables ?? [])
      .filter((v) => !cpp || cppSupported(v.type))
      .map((v) => variableSymbol(v, symbol.target))
  }
  if (cpp) return []
  const typeName = symbol.type?.value ?? (symbol.kind === 'type' ? symbol.name : '')
  const type = project.dataTypes.find((t) => same(t.name, typeName))
  if (type?.derivation === 'structure')
    return type.variable.map((v) =>
      variableSymbol(
        { name: v.name, type: v.type, documentation: v.documentation },
        { kind: 'datatype', name: type.name },
      ),
    )
  const block = project.pous.find((p) => p.type === 'function-block' && same(p.data.name, typeName))
  if (!block) {
    const standard = StandardFunctionBlocks.pous.find((p) => same(p.name, typeName))
    // Preserve standard FB member completion; the declaration belongs to the
    // instance in this project (there is no editable library POU tab).
    return (standard?.variables ?? [])
      .filter((v) => ['input', 'output', 'inOut'].includes(v.class))
      .map((v) => ({
        name: v.name,
        detail: v.type.value,
        target: symbol.target,
        kind: 'variable' as const,
      }))
  }
  return (block?.data.variables ?? [])
    .filter((v) => ['input', 'output', 'inOut'].includes(v.class ?? ''))
    .map((v) => variableSymbol(v, { kind: 'pou', name: block?.data.name ?? '' }))
}

function indexed(project: PLCProjectData, symbol: ProjectSymbol, segment: string): ProjectSymbol | undefined {
  const indices = segment.match(/\[[^\]]*\]/g) ?? []
  if (!indices.length) return symbol
  const type = symbol.type
  const named = project.dataTypes.find(
    (t): t is Extract<PLCDataType, { derivation: 'array' }> =>
      t.derivation === 'array' && same(t.name, type?.value ?? ''),
  )
  const array = type?.definition === 'array' ? type.data : named
  if (!array) return undefined
  const count = indices.reduce((n, index) => n + index.slice(1, -1).split(',').length, 0)
  if (count !== array.dimensions.length) return undefined
  return { ...symbol, type: array.baseType }
}

export function resolveProjectSymbol(
  project: PLCProjectData,
  pou: string,
  access: string,
  cpp = false,
): ProjectSymbol | undefined {
  const segments = access.split('.')
  let choices = projectRootSymbols(project, pou, cpp)
  let symbol: ProjectSymbol | undefined
  for (const segment of segments) {
    const name = segment.split('[')[0].trim()
    symbol = choices.find((s) => (cpp && s.target.kind !== 'gvl' ? s.name === name : same(s.name, name)))
    if (!symbol) return undefined
    symbol = indexed(project, symbol, segment)
    if (!symbol) return undefined
    choices = members(project, symbol, cpp)
  }
  return symbol
}

export function completeProjectSymbols(
  project: PLCProjectData,
  pou: string,
  access: string,
  cpp = false,
): ProjectSymbol[] {
  const dot = access.lastIndexOf('.')
  if (dot < 0) return projectRootSymbols(project, pou, cpp)
  const parent = resolveProjectSymbol(project, pou, access.slice(0, dot), cpp)
  return parent ? members(project, parent, cpp) : []
}
