import type { PLCProjectData, PLCVariable } from '@root/types/PLC/open-plc'

import { completeProjectSymbols, projectRootSymbols, resolveProjectSymbol, symbolAccess } from './project-symbols'

const scalar = (name: string): PLCVariable => ({
  name,
  class: 'local',
  type: { definition: 'base-type', value: 'bool' },
  location: '',
  documentation: '',
})
export const symbolFixture = (): PLCProjectData => ({
  pous: [
    {
      type: 'program',
      data: {
        name: 'Main',
        language: 'st',
        body: { language: 'st', value: '' },
        documentation: '',
        variables: [
          scalar('Enable'),
          { ...scalar('Status'), type: { definition: 'user-data-type', value: 'Outer' } },
          {
            ...scalar('Timers'),
            type: {
              definition: 'array',
              value: 'Array',
              data: { baseType: { definition: 'user-data-type', value: 'Inner' }, dimensions: [{ dimension: '1..4' }] },
            },
          },
          { ...scalar('Tick'), type: { definition: 'derived', value: 'TON' } },
          { ...scalar('Shared'), class: 'external' },
        ],
      },
    },
  ],
  dataTypes: [
    {
      name: 'Inner',
      derivation: 'structure',
      variable: [{ name: 'Value', type: { definition: 'base-type', value: 'dint' } }],
    },
    {
      name: 'Outer',
      derivation: 'structure',
      variable: [{ name: 'Nested', type: { definition: 'user-data-type', value: 'Inner' } }],
    },
  ],
  globalVariableLists: [
    {
      name: 'GVL_IO',
      documentation: 'Hardware',
      variables: [
        { ...scalar('Lamp'), location: '%QX120.6', retain: true },
        { ...scalar('State'), type: { definition: 'user-data-type', value: 'Outer' } },
      ],
    },
  ],
  configuration: { resource: { tasks: [], instances: [], globalVariables: [scalar('Shared'), scalar('NotDeclared')] } },
})

describe('project-model symbol resolution (no compiler)', () => {
  it('completes GVL, nested STRUCT and indexed ARRAY fields case-insensitively in ST', () => {
    const project = symbolFixture()
    expect(completeProjectSymbols(project, 'main', 'gvl_io.').map((s) => s.name)).toEqual(['Lamp', 'State'])
    expect(completeProjectSymbols(project, 'Main', 'GVL_IO.State.Nested.')[0].name).toBe('Value')
    expect(resolveProjectSymbol(project, 'Main', 'status.nested.value')?.target).toEqual({
      kind: 'datatype',
      name: 'Inner',
      member: 'Value',
    })
    expect(completeProjectSymbols(project, 'Main', 'Timers[2].')[0].name).toBe('Value')
    expect(completeProjectSymbols(project, 'Main', 'Timers.')).toEqual([])
    expect(completeProjectSymbols(project, 'Main', 'Timers[2,3].')).toEqual([])
  })
  it('uses exact authored C++ aliases, not STruC++ member spelling or unsupported ABI types', () => {
    const project = symbolFixture()
    expect(projectRootSymbols(project, 'Main', true).map((s) => s.name)).toEqual(['GVL_IO', 'Enable', 'Shared'])
    expect(resolveProjectSymbol(project, 'Main', 'ENABLE', true)).toBeUndefined()
    expect(resolveProjectSymbol(project, 'Main', 'Enable', true)?.name).toBe('Enable')
    expect(completeProjectSymbols(project, 'Main', 'GVL_IO.', true).map((s) => s.name)).toEqual(['Lamp'])
    expect(completeProjectSymbols(project, 'Main', 'Status.', true)).toEqual([])
  })
  it('shows addresses/RETAIN, follows external variables and preserves standard FB completion', () => {
    const project = symbolFixture()
    expect(resolveProjectSymbol(project, 'Main', 'GVL_IO.Lamp')?.detail).toContain('%QX120.6 RETAIN')
    expect(resolveProjectSymbol(project, 'Main', 'Shared')?.target.kind).toBe('resource')
    expect(resolveProjectSymbol(project, 'Main', 'NotDeclared')).toBeUndefined()
    expect(completeProjectSymbols(project, 'Main', 'Tick.').map((s) => s.name)).toEqual(
      expect.arrayContaining(['IN', 'PT', 'Q', 'ET']),
    )
  })
  it('isolates POUs, reflects new unsaved state and never mutates project data', () => {
    const project = symbolFixture()
    const before = JSON.stringify(project)
    expect(resolveProjectSymbol(project, 'Other', 'Enable')).toBeUndefined()
    completeProjectSymbols(project, 'Main', 'GVL_IO.')
    expect(JSON.stringify(project)).toBe(before)
    project.globalVariableLists![0].variables[0].name = 'Changed'
    expect(resolveProjectSymbol(project, 'Main', 'GVL_IO.Lamp')).toBeUndefined()
    expect(resolveProjectSymbol(project, 'Main', 'GVL_IO.Changed')?.name).toBe('Changed')
  })
  it.each([
    ['GVL_IO.La', false, 'GVL_IO.La'],
    ['x := GVL_IO.State.Nested.', false, 'GVL_IO.State.Nested.'],
    ['Timers[2].', false, 'Timers[2].'],
    ['// GVL_IO.', false, undefined],
    ['(* GVL_IO.', false, undefined],
    ["'GVL_IO.", false, undefined],
    ['/* GVL_IO.', true, undefined],
    ['R"tag(GVL_IO.)tag"', true, undefined],
    ['pointer->GVL_IO.', true, undefined],
    ['// comment ', false, undefined],
    ['(* outer (* inner *) GVL_IO. ', false, undefined],
  ])('extracts access without interpreting comments/strings: %s', (source, cpp, expected) => {
    expect(symbolAccess(source, source.length, cpp)).toBe(expected)
  })
  it('resolves the clicked segment, not the rest of a member chain', () => {
    const source = 'Status.Nested.Value'
    expect(symbolAccess(source, 3, false, true)).toBe('Status')
    expect(symbolAccess(source, 10, false, true)).toBe('Status.Nested')
  })
})
