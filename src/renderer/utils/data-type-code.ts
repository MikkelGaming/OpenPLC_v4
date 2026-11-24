import type { PLCDataType } from '@root/types/PLC/open-plc'
import { parseDataTypeFromText } from '@root/utils/PLC/data-type-text-parser'

import type { EditorModel } from '../store/slices/editor'

export function parseDataTypeEditorCode(code: string, current: PLCDataType) {
  const parsed = parseDataTypeFromText(code, current.name)
  if (!parsed.dataType) return { error: parsed.error ?? 'Invalid TYPE declaration.' }
  if (parsed.dataType.derivation !== current.derivation)
    return { error: 'Keep the existing type kind. Create a new data type to change its kind.' }
  return { dataType: { ...parsed.dataType, name: current.name } }
}

/** Fail before any save/build side effect; invalid drafts remain in their editor models. */
export function dataTypeDraftError(state: {
  editor: EditorModel
  editors: EditorModel[]
  project: { data: { dataTypes: PLCDataType[] } }
}): string | undefined {
  const models = new Map([...state.editors, state.editor].map((model) => [model.meta.name, model]))
  for (const model of models.values()) {
    if (model.type !== 'plc-datatype' || model.structure.display !== 'code' || model.structure.code === undefined)
      continue
    const current = state.project.data.dataTypes.find((type) => type.name === model.meta.name)
    if (!current) continue
    const parsed = parseDataTypeEditorCode(model.structure.code, current)
    if (parsed.error) return `${current.name}: ${parsed.error} Correct the data type code before saving or compiling.`
  }
}
