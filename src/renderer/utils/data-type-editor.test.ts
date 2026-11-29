import { PLCDataType,PLCProject } from '@root/types/PLC/open-plc'

import { EditorModel } from '../store/slices/editor'
import { dataTypeDraftError, parseDataTypeEditorCode } from './data-type-code'
import { dataTypeReferences } from './data-type-references'

const type: PLCDataType = { name: 'StatusData', derivation: 'structure', variable: [] }
const named = { definition: 'user-data-type' as const, value: 'statusdata' }
const project = (): PLCProject => ({
  meta: { name: 'Test', type: 'plc-project' },
  data: {
    dataTypes: [
      type,
      { name: 'Nested', derivation: 'structure', variable: [{ name: 'Item', type: named }] },
      { name: 'Items', derivation: 'array', baseType: named, dimensions: [{ dimension: '1..3' }] },
    ],
    pous: [
      {
        type: 'function',
        data: {
          name: 'ReadStatus',
          language: 'st',
          documentation: '',
          returnType: 'StatusData',
          variables: [{ name: 'Value', class: 'local', type: named, documentation: '', location: '' }],
          body: { language: 'st', value: '' },
        },
      },
    ],
    globalVariableLists: [
      { name: 'GVL', documentation: '', variables: [{ name: 'Item', type: named, documentation: '', location: '' }] },
    ],
    configuration: {
      resource: {
        tasks: [],
        instances: [],
        globalVariables: [{ name: 'GlobalStatus', type: named, documentation: '', location: '' }],
      },
    },
  },
})
const model = (code: string): EditorModel => ({
  type: 'plc-datatype',
  meta: { name: 'StatusData', derivation: 'structure' },
  structure: { description: '', selectedRow: '-1', display: 'code', code },
})

test('finds case-insensitive references in all typed scopes and function returns', () => {
  expect(dataTypeReferences('StatusData', project())).toEqual([
    'GVL GVL.Item',
    'Items: array base type',
    'Nested.Item',
    'ReadStatus.Value',
    'ReadStatus: return type',
    'Resource.GlobalStatus',
  ])
})
test('covers inline array elements, incomplete GVL text and native code mentions', () => {
  const p = project()
  p.data.configuration.resource.globalVariables[0].type = {
    definition: 'array',
    value: 'ARRAY[1..3] OF StatusData',
    data: { baseType: named, dimensions: [{ dimension: '1..3' }] },
  }
  p.data.globalVariableLists![0].variablesText = 'VAR_GLOBAL\n NewValue : StatusData'
  p.data.pous[0].data.body = { language: 'cpp', value: 'StatusData state; // StatusDataIgnore' }
  const found = dataTypeReferences('StatusData', p)
  expect(found).toContain('Resource.GlobalStatus')
  expect(found).toContain('GVL GVL: declarations')
  expect(found).toContain('ReadStatus: possible code reference')
  expect(dataTypeReferences('Status', p)).toEqual([])
})
test('keeps source unchanged and includes inactive pending declarations', () => {
  const p = project(),
    before = JSON.stringify(p)
  const editor: EditorModel = {
    type: 'plc-resource',
    meta: { name: 'Resource', path: '' },
    variable: { display: 'code', code: 'VAR_GLOBAL\nNewValue : StatusData' },
    task: { display: 'table', selectedRow: '-1' },
    instance: { display: 'table', selectedRow: '-1' },
  }
  expect(dataTypeReferences('StatusData', p, [editor])).toContain('Resource: open declarations')
  expect(JSON.stringify(p)).toBe(before)
})
test('invalid or identity-changing drafts do not produce a replacement definition', () => {
  expect(parseDataTypeEditorCode('TYPE\nStatusData : STRUCT\n Broken\nEND_STRUCT;\nEND_TYPE', type).error).toBeTruthy()
  expect(parseDataTypeEditorCode('TYPE\nOther : STRUCT\nEND_STRUCT;\nEND_TYPE', type).error).toBeTruthy()
  expect(parseDataTypeEditorCode('TYPE\nStatusData : (Off, On);\nEND_TYPE', type).error).toBeTruthy()
  expect(type.variable).toEqual([])
})
test('valid buffers preserve name spelling, initial values and array bounds', () => {
  const parsed = parseDataTypeEditorCode(
    'TYPE\nstatusdata : STRUCT\n Count : DINT := 0;\n Samples : ARRAY[-1..1, 2..3] OF INT;\nEND_STRUCT;\nEND_TYPE',
    type,
  )
  expect(parsed.dataType).toMatchObject({
    name: 'StatusData',
    variable: [
      { name: 'Count', initialValue: { simpleValue: { value: '0' } } },
      { name: 'Samples', type: { data: { dimensions: [{ dimension: '-1..1' }, { dimension: '2..3' }] } } },
    ],
  })
})
test('all open drafts are validated and the active model takes precedence', () => {
  const valid = model('TYPE\nStatusData : STRUCT\nEND_STRUCT;\nEND_TYPE')
  const invalid = model('TYPE\nStatusData : STRUCT')
  expect(
    dataTypeDraftError({ project: project(), editor: { type: 'available', meta: { name: '' } }, editors: [invalid] }),
  ).toContain('StatusData')
  expect(dataTypeDraftError({ project: project(), editor: valid, editors: [invalid] })).toBeUndefined()
  expect(dataTypeDraftError({ project: project(), editor: invalid, editors: [valid] })).toContain('StatusData')
})
