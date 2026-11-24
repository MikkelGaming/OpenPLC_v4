// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
// Adapted from v4.3.0 data-type-references for the Eurosonic project model.
import type { PLCProject, PLCStructureVariable } from '@root/types/PLC/open-plc'

import type { EditorModel } from '../store/slices/editor'

export function variableTypeReferencesDataType(type: PLCStructureVariable['type'], name: string): boolean {
  if (type.definition === 'user-data-type' || type.definition === 'derived')
    return type.value.toLowerCase() === name.toLowerCase()
  return type.definition === 'array' && variableTypeReferencesDataType(type.data.baseType, name)
}

/** Structured references plus conservative mentions in native/ST and uncommitted declaration buffers. */
export function dataTypeReferences(name: string, project: PLCProject, editors: EditorModel[] = []): string[] {
  const found = new Set<string>()
  const mentions = (text: string) =>
    new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(
      text.replace(/\(\*[\s\S]*?\*\)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, ''),
    )
  const variables = (items: { name: string; type: PLCStructureVariable['type'] }[], container: string) => {
    for (const variable of items)
      if (variableTypeReferencesDataType(variable.type, name)) found.add(`${container}.${variable.name}`)
  }
  for (const pou of project.data.pous) {
    variables(pou.data.variables, pou.data.name)
    if (pou.type === 'function' && pou.data.returnType.toLowerCase() === name.toLowerCase())
      found.add(`${pou.data.name}: return type`)
    if (pou.data.variablesText && mentions(pou.data.variablesText)) found.add(`${pou.data.name}: declarations`)
    if (typeof pou.data.body.value === 'string' && mentions(pou.data.body.value))
      found.add(`${pou.data.name}: possible code reference`)
  }
  variables(project.data.configuration.resource.globalVariables, 'Resource')
  for (const list of project.data.globalVariableLists ?? []) {
    variables(list.variables, `GVL ${list.name}`)
    if (list.variablesText && mentions(list.variablesText)) found.add(`GVL ${list.name}: declarations`)
  }
  for (const type of project.data.dataTypes) {
    if (type.name.toLowerCase() === name.toLowerCase()) continue
    if (type.derivation === 'structure') variables(type.variable, type.name)
    if (type.derivation === 'array' && variableTypeReferencesDataType(type.baseType, name))
      found.add(`${type.name}: array base type`)
  }
  for (const model of new Map(editors.map((editor) => [editor.meta.name, editor])).values()) {
    if (model.type === 'plc-datatype') {
      if (
        model.meta.name !== name &&
        model.structure.display === 'code' &&
        model.structure.code &&
        mentions(model.structure.code)
      )
        found.add(`${model.meta.name}: data type code`)
    } else if (
      'variable' in model &&
      model.variable.display === 'code' &&
      model.variable.code &&
      mentions(model.variable.code)
    ) {
      found.add(`${model.meta.name}: open declarations`)
    }
  }
  return [...found].sort()
}
