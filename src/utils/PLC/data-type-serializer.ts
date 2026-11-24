// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2025 Autonomy / OpenPLC Project
// Adapted from v4.3.0: one readable TYPE declaration per persisted .dt file.
import type { PLCDataType, PLCStructureVariable } from '@root/types/PLC/open-plc'
type PLCVariableType = PLCStructureVariable['type']

function renderVariableType(type: PLCVariableType): string {
  // Rebuild array types from their structured shape — `value` is a
  // display string that legacy records may hold in a lossy form.
  if (type.definition === 'array' && type.data) {
    const dims = type.data.dimensions.map((d) => d.dimension).join(', ')
    return `ARRAY [${dims}] OF ${type.data.baseType.value}`
  }
  return type.value
}

function renderEnumeratedLines(dt: Extract<PLCDataType, { derivation: 'enumerated' }>): string[] {
  const values = dt.values.map((v) => v.description).join(', ')
  const initial = dt.initialValue ? ` := ${dt.initialValue}` : ''
  return [`  ${dt.name} : (${values})${initial};`]
}

function renderStructureLines(dt: Extract<PLCDataType, { derivation: 'structure' }>): string[] {
  const fieldLines = dt.variable.map((v) => {
    const init = v.initialValue?.simpleValue?.value ? ` := ${v.initialValue.simpleValue.value}` : ''
    if (v.documentation?.includes('*)'))
      throw new Error(`Comment in ${dt.name}.${v.name} contains a comment terminator`)
    const doc = v.documentation ? ` (* ${v.documentation} *)` : ''
    return `    ${v.name} : ${renderVariableType(v.type)}${init};${doc}`
  })
  return [`  ${dt.name} : STRUCT`, ...fieldLines, `  END_STRUCT;`]
}

function renderArrayLines(dt: Extract<PLCDataType, { derivation: 'array' }>): string[] {
  // IEC 61131-3 multi-dimension syntax: one bracket, comma-separated.
  const dims = dt.dimensions.map((d) => d.dimension).join(', ')
  const initial = dt.initialValue ? ` := ${dt.initialValue}` : ''
  return [`  ${dt.name} : ARRAY [${dims}] OF ${renderVariableType(dt.baseType)}${initial};`]
}

function renderDataTypeLines(dt: PLCDataType): string[] {
  if (dt.derivation === 'enumerated') return renderEnumeratedLines(dt)
  if (dt.derivation === 'structure') return renderStructureLines(dt)
  if (dt.derivation === 'array') return renderArrayLines(dt)
  throw new Error('Unsupported data type definition')
}

export function serializeDataTypeToText(dt: PLCDataType): string {
  const lines = renderDataTypeLines(dt)
  if (lines.length === 0) return ''
  return `TYPE\n${lines.join('\n')}\nEND_TYPE\n`
}
