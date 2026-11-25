import { ViewModeToggle } from '@root/renderer/components/_atoms/view-mode-toggle'
import { ArrayDataType } from '@root/renderer/components/_molecules/data-types/array'
import { EnumeratorDataType } from '@root/renderer/components/_molecules/data-types/enumerated'
import { StructureDataType } from '@root/renderer/components/_molecules/data-types/structure'
import { VariablesCodeEditor } from '@root/renderer/components/_organisms/variables-code-editor'
import { useOpenPLCStore } from '@root/renderer/store'
import { parseDataTypeEditorCode } from '@root/renderer/utils/data-type-code'
import { serializeDataTypeToText } from '@root/utils/PLC/data-type-serializer'
import { ComponentPropsWithoutRef } from 'react'

type DatatypeEditorProps = ComponentPropsWithoutRef<'div'> & {
  dataTypeName: string
}

const DataTypeEditor = ({ dataTypeName, ...rest }: DatatypeEditorProps) => {
  const store = useOpenPLCStore()
  const editorContent = store.project.data.dataTypes.find((dataType) => dataType.name === dataTypeName)
  const model =
    store.editor.meta.name === dataTypeName
      ? store.editor
      : store.editors.find((editor) => editor.meta.name === dataTypeName)
  const structure = model?.type === 'plc-datatype' ? model.structure : undefined
  const display = structure?.display ?? 'table'
  if (!editorContent) return null
  let canonical = '',
    serializationError = ''
  try {
    canonical = serializeDataTypeToText(editorContent)
  } catch (error) {
    serializationError = String(error)
  }
  const code = display === 'code' ? structure?.code ?? canonical : canonical
  const parsed = parseDataTypeEditorCode(code, editorContent)
  const workspace = store.workspace
  const readOnly =
    workspace.isDebuggerVisible ||
    workspace.plcOperationsDebuggerActive ||
    !!workspace.debuggerTargetIp ||
    workspace.editingState === 'save-request'
  const changeCode = (value: string) => {
    // Monaco can emit an old callback while applying a controlled value or unmounting.
    // Consult current state, not the render which created that callback.
    const current = useOpenPLCStore.getState()
    const currentModel =
      current.editor.meta.name === dataTypeName
        ? current.editor
        : current.editors.find((editor) => editor.meta.name === dataTypeName)
    const currentType = current.project.data.dataTypes.find((type) => type.name === dataTypeName)
    if (!currentType || currentModel?.type !== 'plc-datatype' || currentModel.structure.display !== 'code') return
    if (
      current.workspace.isDebuggerVisible ||
      current.workspace.plcOperationsDebuggerActive ||
      current.workspace.debuggerTargetIp ||
      current.workspace.editingState === 'save-request'
    )
      return
    const currentCanonical = serializeDataTypeToText(currentType)
    const currentCode = currentModel.structure.code ?? currentCanonical
    if (value.replace(/\r\n?/g, '\n') === currentCode.replace(/\r\n?/g, '\n')) return
    const result = parseDataTypeEditorCode(value, currentType)
    const changedType = result.dataType && serializeDataTypeToText(result.dataType) !== currentCanonical
    if (changedType) current.snapshotActions.addSnapshot(dataTypeName)
    current.editorActions.updateModelStructure({ name: dataTypeName, display: 'code', code: value })
    if (changedType && result.dataType) current.projectActions.updateDatatype(dataTypeName, result.dataType)
    current.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(dataTypeName)
  }

  return (
    <div
      aria-label='Data type editor container'
      className='flex h-full w-full flex-col gap-4 overflow-hidden'
      {...rest}
    >
      <div className='flex shrink-0 items-center gap-4 rounded-md bg-neutral-50 p-2 dark:bg-neutral-1000'>
        <span className='text-xs text-neutral-950 dark:text-white'>Name: {dataTypeName}</span>
        <ViewModeToggle
          display={display}
          onDisplayChange={(next) => {
            if (next === display || serializationError || (next === 'table' && parsed.error)) return
            store.editorActions.updateModelStructure({ name: dataTypeName, display: next, code: canonical })
          }}
          containerLabel='Data type visualization switch container'
          tableLabel='Data type table visualization'
          codeLabel='Data type code visualization'
          className='ml-auto'
        />
      </div>
      {serializationError && (
        <p role='alert' className='text-xs text-red-500'>
          {serializationError}
        </p>
      )}
      {display === 'code' ? (
        <>
          <div className='min-h-0 flex-1 overflow-hidden'>
            <VariablesCodeEditor
              symbolScope={dataTypeName}
              code={code}
              onCodeChange={changeCode}
              shouldUseDarkMode={workspace.systemConfigs.shouldUseDarkMode}
              readOnly={readOnly}
            />
          </div>
          {parsed.error && (
            <p role='alert' className='shrink-0 text-xs text-red-500'>
              {parsed.error} The last valid definition is retained. Correct the code before switching to the table or
              saving.
            </p>
          )}
        </>
      ) : (
        <div className='h-full w-full overflow-hidden'>
          {editorContent?.derivation === 'array' && <ArrayDataType data={editorContent} />}
          {editorContent?.derivation === 'enumerated' && <EnumeratorDataType data={editorContent} />}
          {editorContent?.derivation === 'structure' && <StructureDataType />}
        </div>
      )}
    </div>
  )
}

export { DataTypeEditor }
