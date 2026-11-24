import { nodesBuilder as fbd } from '@root/renderer/components/_atoms/graphical-editor/fbd'
import { nodesBuilder as ld } from '@root/renderer/components/_atoms/graphical-editor/ladder'
import { createFBDFlowSlice } from '@root/renderer/store/slices/fbd/slice'
import type { FBDFlowSlice } from '@root/renderer/store/slices/fbd/types'
import { pasteNodesAtFBD } from '@root/renderer/store/slices/fbd/utils'
import { createLadderFlowSlice } from '@root/renderer/store/slices/ladder/slice'
import type { LadderFlowSlice, RungLadderState } from '@root/renderer/store/slices/ladder/types'
import { duplicateLadderRung } from '@root/renderer/store/slices/ladder/utils'
import {
  blockOutputVariables,
  hasLegacyInOutPins,
  inOutConnectionError,
  isWritableVariableName,
} from '@root/utils/PLC/inout-pins'
import { renderFbdPou } from '@root/utils/print/fbd-renderer'
import { renderLadderPou } from '@root/utils/print/ladder-renderer'
import type { Node } from '@xyflow/react'
import { cloneDeep } from 'lodash'
import { createStore } from 'zustand/vanilla'

jest.mock('@root/renderer/store', () => ({ useOpenPLCStore: jest.fn() }))
jest.mock('@root/renderer/hooks', () => ({}))

const variant = {
  name: 'Update',
  type: 'function-block',
  variables: [
    { name: 'State', class: 'inOut', type: { definition: 'base-type', value: 'BOOL' } },
    { name: 'Count', class: 'inOut', type: { definition: 'base-type', value: 'DINT' } },
    { name: 'Done', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
  ],
}
const position = { posX: 100, posY: 50, handleX: 100, handleY: 100 }
const rungOf = (nodes: Node[]): RungLadderState => ({
  id: 'r1',
  comment: '',
  defaultBounds: [600, 300],
  reactFlowViewport: [600, 300],
  selectedNodes: [],
  nodes,
  edges: [],
})

describe('single input-side VAR_IN_OUT pins', () => {
  it.each(['fbd', 'ld'])('builds %s with one input-side pin for each in-out', (language) => {
    const node =
      language === 'fbd'
        ? fbd.block({ id: 'block', position: { x: 100, y: 50 }, variant })
        : ld.block({ id: 'block', ...position, variant })
    expect(node.data.inputHandles.map((h) => h.id)).toEqual(expect.arrayContaining(['State', 'Count']))
    expect(node.data.outputHandles.map((h) => h.id)).not.toEqual(expect.arrayContaining(['State']))
    expect(node.data.outputHandles.map((h) => h.id)).not.toEqual(expect.arrayContaining(['Count']))
    expect(node.data.handles.filter((h) => h.id === 'State')).toHaveLength(1)
    expect(node.data.handles.filter((h) => h.id === 'Count')).toHaveLength(1)
    expect(hasLegacyInOutPins(node.data)).toBe(false)
    expect(variant.variables.map((v) => v.class)).toEqual(['inOut', 'inOut', 'output'])
    if (language === 'ld') {
      expect(node.data.inputConnector?.id).toBe('EN')
      expect(node.data.outputConnector?.id).toBe('ENO')
    }
  })

  it('keeps legacy KOP nodes unchanged on load and preserves their pins on duplicate', () => {
    const node = ld.block({ id: 'block', ...position, variant, legacyInOut: true })
    expect(hasLegacyInOutPins(node.data)).toBe(true)
    expect(node.data.inputConnector?.id).toBe('State')
    const rung = rungOf([node])
    const before = cloneDeep(rung)
    const store = createStore<LadderFlowSlice>()(createLadderFlowSlice)
    store.getState().ladderFlowActions.addLadderFlow({ name: 'main', updated: false, rungs: [rung] })
    expect(store.getState().ladderFlows[0].rungs[0]).toEqual(before)
    expect(store.getState().ladderFlows[0].updated).toBe(false)
    const copy = duplicateLadderRung('main', rung)
    expect(hasLegacyInOutPins(copy.nodes[0].data)).toBe(true)
    expect(copy.nodes[0].data.outputHandles).toEqual(node.data.outputHandles)
    expect(rung).toEqual(before)
  })

  it('keeps legacy FUP nodes unchanged on load and copy/paste', () => {
    const node = fbd.block({ id: 'block', position: { x: 100, y: 50 }, variant, legacyInOut: true })
    const rung = rungOf([node])
    const before = cloneDeep(rung)
    const store = createStore<FBDFlowSlice>()(createFBDFlowSlice)
    store.getState().fbdFlowActions.addFBDFlow({ name: 'main', updated: false, rung })
    expect(store.getState().fbdFlows[0].rung).toEqual(before)
    const copy = pasteNodesAtFBD(rung.nodes, [], { x: 100, y: 50 })
    expect(hasLegacyInOutPins(copy.nodes[0].data)).toBe(true)
    expect(copy.nodes[0].data.outputHandles).toEqual(node.data.outputHandles)
    expect(rung).toEqual(before)
  })

  it('does not change ordinary input/output pin selection', () => {
    expect(blockOutputVariables([{ class: 'input' }, { class: 'inOut' }, { class: 'output' }])).toEqual([
      { class: 'output' },
    ])
  })

  it.each(['Counter', 'GVL_IO.Value', 'Values[0]', 'Values[-1,2]', 'Status.Counter'])(
    'accepts writable variable %s',
    (name) => {
      expect(isWritableVariableName(name)).toBe(true)
    },
  )
  it.each(['1', 'TRUE', 'FALSE', 'T#500ms', 'x + 1', '', 'Function()'])('rejects literal/expression %s', (name) => {
    expect(isWritableVariableName(name)).toBe(false)
  })

  it('accepts exactly one variable feed and rejects literals, block results and duplicate wires', () => {
    const block = fbd.block({ id: 'block', position: { x: 100, y: 50 }, variant })
    const source = fbd.variable({ id: 'value', position: { x: 0, y: 0 }, variant: 'input-variable' })
    source.data.variable = { name: 'Counter' }
    const connection = { source: 'value', target: 'block', sourceHandle: 'output-variable', targetHandle: 'Count' }
    const graph = { nodes: [source, block], edges: [] }
    expect(inOutConnectionError(connection, graph)).toBeUndefined()
    expect(inOutConnectionError(connection, { ...graph, edges: [connection] })).toContain('already')
    source.data.variable = { name: '42' }
    expect(inOutConnectionError(connection, graph)).toContain('writable')
    expect(inOutConnectionError({ ...connection, source: 'block' }, graph)).toContain('writable')
    const store = createStore<FBDFlowSlice>()(createFBDFlowSlice)
    store.getState().fbdFlowActions.addFBDFlow({ name: 'main', updated: false, rung: rungOf(graph.nodes) })
    store.getState().fbdFlowActions.onConnect({ changes: connection, editorName: 'main' })
    expect(store.getState().fbdFlows[0].rung.edges).toEqual([])
  })

  it.each(['fbd', 'ld'])('prints a single in-out label for new %s blocks and retains legacy outputs', (language) => {
    for (const legacyInOut of [false, true]) {
      const node =
        language === 'fbd'
          ? fbd.block({ id: 'b', position: { x: 100, y: 50 }, variant, legacyInOut })
          : ld.block({ id: 'b', ...position, variant, legacyInOut })
      const rung = rungOf([node])
      const blocks =
        language === 'fbd' ? renderFbdPou(rung, 'normal', 750, 1000) : renderLadderPou([rung], 'normal', 750, 1000)
      const labels = blocks
        .flatMap((b) => b.ops)
        .filter((op) => op.kind === 'text')
        .map((op) => op.text)
      expect(labels.filter((label) => label === '<-> State')).toHaveLength(1)
      expect(labels.filter((label) => label === 'State')).toHaveLength(legacyInOut ? 1 : 0)
      expect(labels.filter((label) => label === 'Done')).toHaveLength(1)
    }
  })
})
