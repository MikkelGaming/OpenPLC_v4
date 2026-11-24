/** @jest-environment jsdom */
import type { PLCDataType } from '@root/types/PLC/open-plc'
import { fireEvent, render, screen } from '@testing-library/react'

import type { EditorModel } from '../../store/slices/editor'
import { DataTypeEditor } from '../_features/[workspace]/editor/data-type'
import { ConfirmDeleteElementModal } from './modals/delete-confirmation-modal'

const initial: PLCDataType = {
  name: 'StatusData',
  derivation: 'structure',
  variable: [{ name: 'Count', type: { definition: 'base-type', value: 'dint' } }],
}
let mockCodeChange: (code: string) => void
const mockState = {
  project: {
    meta: { name: 'Test', type: 'plc-project' },
    data: {
      dataTypes: [initial] as PLCDataType[],
      pous: [],
      configuration: { resource: { tasks: [], instances: [], globalVariables: [] } },
      globalVariableLists: [
        { name: 'GVL', variables: [{ name: 'State', type: { definition: 'user-data-type', value: 'StatusData' } }] },
      ],
    },
  },
  editor: {
    type: 'plc-datatype',
    meta: { name: 'StatusData', derivation: 'structure' },
    structure: { description: '', selectedRow: '-1' },
  } as EditorModel,
  editors: [] as EditorModel[],
  workspace: {
    isDebuggerVisible: false,
    plcOperationsDebuggerActive: false,
    debuggerTargetIp: '',
    editingState: 'saved',
    systemConfigs: { shouldUseDarkMode: true },
  },
  snapshotActions: { addSnapshot: jest.fn() },
  sharedWorkspaceActions: { handleFileAndWorkspaceSavedState: jest.fn(), closeFile: jest.fn() },
  editorActions: {
    updateModelVariables: jest.fn(),
    updateModelStructure: jest.fn((update: object) => {
      if (mockState.editor.type === 'plc-datatype') Object.assign(mockState.editor.structure, update)
    }),
  },
  projectActions: {
    deleteVariable: jest.fn(),
    updateDatatype: jest.fn((_name: string, data: PLCDataType) => {
      mockState.project.data.dataTypes = [data]
    }),
  },
  modalActions: { onOpenChange: jest.fn(), closeModal: jest.fn() },
  ladderFlowActions: { removeRung: jest.fn() },
  datatypeActions: { delete: jest.fn().mockResolvedValue({ success: true }) },
  pouActions: { delete: jest.fn() },
}
jest.mock('../../store', () => ({ useOpenPLCStore: Object.assign(() => mockState, { getState: () => mockState }) }))
jest.mock('../_molecules/data-types/structure', () => ({ StructureDataType: () => <div>Structure table</div> }))
jest.mock('../_molecules/data-types/array', () => ({ ArrayDataType: () => <div>Array table</div> }))
jest.mock('../_molecules/data-types/enumerated', () => ({ EnumeratorDataType: () => <div>Enum table</div> }))
jest.mock('./variables-code-editor', () => ({
  VariablesCodeEditor: ({
    code,
    onCodeChange,
    readOnly,
  }: {
    code: string
    onCodeChange: (code: string) => void
    readOnly: boolean
  }) => {
    mockCodeChange = onCodeChange
    return (
      <textarea
        aria-label='Type code'
        value={code}
        readOnly={readOnly}
        onChange={(e) => onCodeChange(e.target.value)}
      />
    )
  },
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockState.project.data.dataTypes = [initial]
  mockState.editor = {
    type: 'plc-datatype',
    meta: { name: 'StatusData', derivation: 'structure' },
    structure: { description: '', selectedRow: '-1' },
  }
  mockState.workspace.isDebuggerVisible = false
})
test('toggle is non-mutating; valid edits reach the model, invalid text stays and blocks table switch', () => {
  const view = render(<DataTypeEditor dataTypeName='StatusData' />)
  fireEvent.click(screen.getByRole('button', { name: 'Data type code visualization' }))
  view.rerender(<DataTypeEditor dataTypeName='StatusData' />)
  expect(mockState.projectActions.updateDatatype).not.toHaveBeenCalled()
  const changed = 'TYPE\nStatusData : STRUCT\nCount : DINT := 42;\nEND_STRUCT;\nEND_TYPE'
  fireEvent.change(screen.getByLabelText('Type code'), { target: { value: changed } })
  view.rerender(<DataTypeEditor dataTypeName='StatusData' />)
  expect(mockState.project.data.dataTypes[0]).toMatchObject({
    variable: [{ initialValue: { simpleValue: { value: '42' } } }],
  })
  expect(mockState.sharedWorkspaceActions.handleFileAndWorkspaceSavedState).toHaveBeenCalledWith('StatusData')
  fireEvent.change(screen.getByLabelText('Type code'), { target: { value: 'TYPE\nStatusData : STRUCT' } })
  view.rerender(<DataTypeEditor dataTypeName='StatusData' />)
  expect(screen.getByRole('alert')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Data type table visualization' }))
  view.rerender(<DataTypeEditor dataTypeName='StatusData' />)
  expect(screen.getByLabelText<HTMLTextAreaElement>('Type code').value).toBe('TYPE\nStatusData : STRUCT')
  expect(mockState.projectActions.updateDatatype).toHaveBeenCalledTimes(1)
  view.unmount()
  render(<DataTypeEditor dataTypeName='StatusData' />)
  expect(screen.getByLabelText<HTMLTextAreaElement>('Type code').value).toBe('TYPE\nStatusData : STRUCT')
})
test('debugger locks new code editing', () => {
  mockState.workspace.isDebuggerVisible = true
  if (mockState.editor.type === 'plc-datatype') mockState.editor.structure.display = 'code'
  render(<DataTypeEditor dataTypeName='StatusData' />)
  expect(screen.getByLabelText<HTMLTextAreaElement>('Type code').readOnly).toBe(true)
  fireEvent.change(screen.getByLabelText('Type code'), { target: { value: 'broken' } })
  expect(mockState.projectActions.updateDatatype).not.toHaveBeenCalled()
  expect(mockState.editorActions.updateModelStructure).not.toHaveBeenCalled()
})

test('late Monaco callbacks cannot refill history or reopen code mode after a table switch', () => {
  const view = render(<DataTypeEditor dataTypeName='StatusData' />)
  fireEvent.click(screen.getByRole('button', { name: 'Data type code visualization' }))
  view.rerender(<DataTypeEditor dataTypeName='StatusData' />)
  const lateCallback = mockCodeChange
  const changed = 'TYPE\nStatusData : STRUCT\nCount : DINT := 42;\nEND_STRUCT;\nEND_TYPE'
  lateCallback(changed)
  // The callback still holds the old render, as can happen during Monaco's controlled-value updates.
  for (let i = 0; i < 60; i++) lateCallback(changed.replace(/\n/g, '\r\n'))
  expect(mockState.snapshotActions.addSnapshot).toHaveBeenCalledTimes(1)
  expect(mockState.projectActions.updateDatatype).toHaveBeenCalledTimes(1)
  view.rerender(<DataTypeEditor dataTypeName='StatusData' />)
  fireEvent.click(screen.getByRole('button', { name: 'Data type table visualization' }))
  lateCallback(changed.replace('42', '99'))
  expect(mockState.projectActions.updateDatatype).toHaveBeenCalledTimes(1)
  if (mockState.editor.type === 'plc-datatype') expect(mockState.editor.structure.display).toBe('table')
})
test('used type deletion lists GVL references and cancel leaves state untouched', () => {
  render(<ConfirmDeleteElementModal isOpen data={{ type: 'datatype', file: 'StatusData', path: '/project.json' }} />)
  expect(screen.getByText('GVL GVL.State')).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(mockState.datatypeActions.delete).not.toHaveBeenCalled()
  expect(mockState.modalActions.closeModal).toHaveBeenCalled()
})
test('explicit delete confirmation is tied to the displayed references', () => {
  const view = render(
    <ConfirmDeleteElementModal isOpen data={{ type: 'datatype', file: 'StatusData', path: '/project.json' }} />,
  )
  fireEvent.click(screen.getByRole('checkbox'))
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(false)
  mockState.project.data.globalVariableLists[0].variables.push({
    name: 'Other',
    type: { definition: 'user-data-type', value: 'StatusData' },
  })
  view.rerender(
    <ConfirmDeleteElementModal isOpen data={{ type: 'datatype', file: 'StatusData', path: '/project.json' }} />,
  )
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(true)
  mockState.project.data.globalVariableLists[0].variables.pop()
})
