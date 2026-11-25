import { parseIecStringToVariables } from '@root/utils/generate-iec-string-to-variables'
import { parseGvlDeclarations } from '@root/utils/PLC/global-variable-lists'

import type { RootState } from '../store'

/** Read current unsaved declarations without saving, lowering, or mutating the store. */
export function projectSymbolContext(state: Pick<RootState, 'project' | 'editor' | 'editors' | 'libraries'>) {
  const data = state.project.data
  const models = new Map([...state.editors, state.editor].map((model) => [model.meta.name, model]))
  const parse = (text: string) => {
    try {
      return parseIecStringToVariables(text, data.pous, data.dataTypes, state.libraries)
    } catch {
      return []
    }
  }
  const resource = models.get('Resource')
  return {
    ...data,
    pous: data.pous.map((pou) => {
      const model = models.get(pou.data.name)
      const text =
        model && 'variable' in model && model.variable.display === 'code'
          ? model.variable.code ?? pou.data.variablesText
          : pou.data.variablesText
      if (text === undefined) return pou
      const copy = structuredClone(pou)
      copy.data.variables = parse(text)
      return copy
    }),
    configuration: {
      ...data.configuration,
      resource: {
        ...data.configuration.resource,
        globalVariables:
          resource?.type === 'plc-resource' &&
          resource.variable.display === 'code' &&
          resource.variable.code !== undefined
            ? parse(resource.variable.code)
            : data.configuration.resource.globalVariables,
      },
    },
    globalVariableLists: data.globalVariableLists?.map((list) => {
      if (list.variablesText === undefined) return list
      try {
        return { ...list, variables: parseGvlDeclarations(list.variablesText, data) }
      } catch {
        return { ...list, variables: [] }
      }
    }),
  }
}
