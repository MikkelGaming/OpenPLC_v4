import { nodesBuilder } from '@root/renderer/components/_atoms/graphical-editor/ladder'
import * as diagram from '@root/renderer/components/_molecules/graphical-editor/ladder/rung/ladder-utils/elements/diagram'
import type { PLCVariable } from '@root/types/PLC'
import { parseGraphicalPouFromString } from '@root/utils/PLC/pou-text-parser'
import { serializeGraphicalPouToString } from '@root/utils/PLC/pou-text-serializer'
import type { Edge, Node } from '@xyflow/react'
import { freeze } from 'immer'
import { cloneDeep } from 'lodash'
import { createStore } from 'zustand/vanilla'

import { createLadderFlowSlice } from '../slice'
import { type LadderFlowSlice, type LadderFlowType, type RungLadderState, zodLadderFlowSchema } from '../types'
import { needsPositionRecovery, recoverRungLayout } from './recover-rung-layout'

// Node builders/layout are real; their React components do not need an application store or debugger.
jest.mock('@root/renderer/store', () => ({ useOpenPLCStore: jest.fn() }))
jest.mock('@root/renderer/hooks', () => ({}))

const position = { posX: 0, posY: 0, handleX: 0, handleY: 50 }
const timeVariable = (name: string): PLCVariable => ({
  name,
  type: { definition: 'base-type', value: 'TIME' },
  location: '',
  documentation: '',
  debug: false,
})
const wire = (source: string, target: string, sourceHandle = 'output', targetHandle = 'input'): Edge => ({
  id: `${source}-${sourceHandle}-${target}-${targetHandle}`,
  source,
  target,
  sourceHandle,
  targetHandle,
})

function fixture(parallel = false, block = false): RungLadderState {
  const left = nodesBuilder.powerRail({ ...position, id: 'left-rail-r1', connector: 'right' })
  const right = nodesBuilder.powerRail({ ...position, id: 'right-rail-r1', connector: 'left' })
  const contact = nodesBuilder.contact({ ...position, id: 'contact1', variant: 'default' })
  const coil = nodesBuilder.coil({ ...position, id: 'coil1', variant: 'default' })
  contact.data.variable = { name: 'Enable' }
  coil.data.variable = { name: 'Lamp' }
  const nodes: Node[] = [left, contact, coil, right]
  let edges = [
    wire(left.id, contact.id, 'left-rail'),
    wire(contact.id, coil.id),
    wire(coil.id, right.id, 'output', 'right-rail'),
  ]
  if (parallel) {
    const open = nodesBuilder.parallel({ ...position, id: 'open', type: 'open' })
    const close = nodesBuilder.parallel({ ...position, id: 'close', type: 'close' })
    open.data.parallelCloseReference = close.id
    close.data.parallelOpenReference = open.id
    const second = nodesBuilder.contact({ ...position, id: 'contact2', variant: 'negated' })
    second.data.variable = { name: 'Inhibit' }
    nodes.splice(1, 1, open, contact, second, close)
    edges = [
      wire(left.id, open.id, 'left-rail'),
      wire(open.id, contact.id, 'output-right'),
      wire(open.id, second.id, 'output-down'),
      wire(contact.id, close.id),
      wire(second.id, close.id, 'output', 'input-down'),
      wire(close.id, coil.id, 'output-right'),
      wire(coil.id, right.id, 'output', 'right-rail'),
    ]
  }
  if (block) {
    const timer = nodesBuilder.block({
      ...position,
      id: 'block1',
      variant: {
        name: 'TON',
        type: 'function-block',
        variables: [
          { name: 'IN', class: 'input', type: { definition: 'base-type', value: 'BOOL' } },
          { name: 'Q', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
          { name: 'PT', class: 'input', type: { definition: 'base-type', value: 'TIME' } },
          { name: 'ET', class: 'output', type: { definition: 'base-type', value: 'TIME' } },
        ],
      },
    })
    timer.data.variable = { name: 'Timer1' }
    timer.data.connectedVariables = [
      { handleId: 'PT', type: 'input', variable: timeVariable('T#500ms') },
      { handleId: 'ET', type: 'output', variable: timeVariable('Elapsed') },
    ]
    nodes.splice(2, 0, timer)
    edges = [
      wire(left.id, contact.id, 'left-rail'),
      wire(contact.id, timer.id, 'output', 'IN'),
      wire(timer.id, coil.id, 'Q'),
      wire(coil.id, right.id, 'output', 'right-rail'),
    ]
  }
  return {
    id: 'r1',
    comment: 'Keep this comment',
    defaultBounds: [300, 100],
    reactFlowViewport: [800, 200],
    selectedNodes: [],
    nodes,
    edges,
  }
}

afterEach(() => jest.restoreAllMocks())

describe('selective load-time layout recovery', () => {
  it.each([false, true])('repairs a real wired rung (parallel=%s), without mutating its input or logic', (parallel) => {
    const rung = fixture(parallel)
    const before = cloneDeep(rung)
    freeze(rung, true)
    const repaired = recoverRungLayout(rung)
    expect(repaired).not.toBe(rung)
    expect(needsPositionRecovery(repaired)).toBe(false)
    expect(repaired.nodes.map((node) => node.id)).toEqual(rung.nodes.map((node) => node.id))
    expect(repaired.edges).toEqual(rung.edges)
    expect(repaired.comment).toBe(rung.comment)
    expect(repaired.reactFlowViewport).toEqual(rung.reactFlowViewport)
    expect(rung).toEqual(before)
    expect(recoverRungLayout(repaired)).toBe(repaired)
  })

  it('sizes function blocks and preserves bindings while regenerating variable boxes', () => {
    const rung = fixture(false, true)
    const repaired = recoverRungLayout(rung)
    expect(repaired).not.toBe(rung)
    const timer = repaired.nodes.find((node) => node.id === 'block1')!
    expect(timer.width).toBeGreaterThan(0)
    expect(timer.data.connectedVariables).toEqual(rung.nodes[2].data.connectedVariables)
    expect(repaired.nodes.filter((node) => node.type === 'variable')).toHaveLength(2)
    const damagedAgain = cloneDeep(repaired)
    damagedAgain.nodes.find((node) => node.id === 'block1')!.position = { x: 0, y: 0 }
    expect(recoverRungLayout(damagedAgain)).not.toBe(damagedAgain)
  })

  it('keeps a nested rung intact if the existing layout engine still overlaps contacts', () => {
    const rung = fixture(true)
    const open = nodesBuilder.parallel({ ...position, id: 'nested-open', type: 'open' })
    const close = nodesBuilder.parallel({ ...position, id: 'nested-close', type: 'close' })
    open.data.parallelCloseReference = close.id
    close.data.parallelOpenReference = open.id
    const contact = nodesBuilder.contact({ ...position, id: 'nested-contact', variant: 'default' })
    rung.nodes.splice(2, 1, open, rung.nodes[2], contact, close)
    rung.edges = rung.edges.filter((edge) => edge.source !== 'contact1' && edge.target !== 'contact1')
    rung.edges.push(
      wire('open', open.id, 'output-right'),
      wire(open.id, 'contact1', 'output-right'),
      wire(open.id, contact.id, 'output-down'),
      wire('contact1', close.id),
      wire(contact.id, close.id, 'output', 'input-down'),
      wire(close.id, 'close', 'output-right'),
    )
    const repaired = recoverRungLayout(rung)
    expect(repaired).toBe(rung)
    expect(repaired.edges).toEqual(rung.edges)
    // Valid nested layouts may have coincident junctions, but never coincident contacts.
    const valid = { ...rung, ...diagram.updateDiagramElementsPosition(cloneDeep(rung), [300, 100]) }
    valid.nodes.find((node) => node.id === 'contact2')!.position.y = 230
    expect(needsPositionRecovery(valid)).toBe(false)
    expect(recoverRungLayout(valid)).toBe(valid)
  })

  it('recovers a lone coil at the origin', () => {
    const rung = fixture()
    rung.nodes.splice(1, 1)
    rung.edges = [wire('left-rail-r1', 'coil1', 'left-rail'), wire('coil1', 'right-rail-r1', 'output', 'right-rail')]
    expect(recoverRungLayout(rung)).not.toBe(rung)
  })

  it('does not discard a variable box whose binding disagrees with its block', () => {
    const rung = recoverRungLayout(fixture(false, true))
    rung.nodes.find((node) => node.type === 'variable')!.data.variable = timeVariable('KeepMe')
    rung.nodes[1].position = { x: 0, y: 0 }
    expect(recoverRungLayout(rung)).toBe(rung)
  })

  it('preserves the existing legacy connected-variable migration on otherwise valid layouts', () => {
    const rung = recoverRungLayout(fixture(false, true))
    const block = rung.nodes.find((node) => node.type === 'block')!
    block.data.connectedVariables = { PT: { type: 'input', variable: timeVariable('T#500ms') } }
    const store = createStore<LadderFlowSlice>()(createLadderFlowSlice)
    expect(store.getState().ladderFlowActions.addLadderFlow({ name: 'main', updated: false, rungs: [rung] })).toBe(
      false,
    )
    const loaded = store.getState().ladderFlows[0]
    expect(loaded.updated).toBe(true)
    expect(loaded.rungs[0].nodes.map((node) => node.position)).toEqual(rung.nodes.map((node) => node.position))
    expect(loaded.rungs[0].nodes.find((node) => node.type === 'block')!.data.connectedVariables).toEqual([
      { handleId: 'PT', type: 'input', variable: timeVariable('T#500ms') },
    ])
  })

  it.each([
    { x: 123, y: 77 },
    { x: -100, y: 0 },
    { x: 0, y: 77 },
  ])('leaves valid custom geometry %j completely untouched', (pos) => {
    const rung = fixture()
    rung.nodes[1].position = pos
    rung.nodes[2].position = { x: 600, y: 75 }
    const layout = jest.spyOn(diagram, 'updateDiagramElementsPosition')
    expect(recoverRungLayout(rung)).toBe(rung)
    expect(layout).not.toHaveBeenCalled()
  })

  it.each([
    { x: -0, y: 0 },
    { x: NaN, y: 20 },
    { x: Infinity, y: 20 },
    { x: 20, y: -Infinity },
  ])('recovers unusable position %j', (pos) => {
    const rung = fixture()
    rung.nodes[1].position = pos
    rung.nodes[2].position = { x: 400, y: 38 }
    expect(recoverRungLayout(rung)).not.toBe(rung)
  })

  it('recognizes duplicate nonzero positions but ignores rails and absent positions', () => {
    const rung = fixture()
    rung.nodes[1].position = rung.nodes[2].position = { x: 170, y: 38 }
    expect(needsPositionRecovery(rung)).toBe(true)
    Reflect.deleteProperty(rung.nodes[1], 'position')
    expect(needsPositionRecovery(rung)).toBe(false)
    rung.nodes = rung.nodes.filter((node) => node.type === 'powerRail')
    expect(recoverRungLayout(rung)).toBe(rung)
  })

  it.each([[], [0, -1], [NaN, Infinity], null, {}])('uses safe layout bounds for %j', (bounds) => {
    const rung = fixture()
    Reflect.set(rung, 'defaultBounds', bounds)
    const repaired = recoverRungLayout(rung)
    expect(repaired).not.toBe(rung)
    expect(repaired.nodes.every((node) => Number.isFinite(node.position.x))).toBe(true)
  })

  it.each(['dangling', 'cycle', 'duplicate-id', 'missing-rail', 'unknown-type', 'broken-parallel'])(
    'skips unsafe graph: %s',
    (fault) => {
      const rung = fixture(true)
      if (fault === 'dangling') rung.edges.push(wire('open', 'missing'))
      if (fault === 'cycle') rung.edges.push(wire('close', 'open'))
      if (fault === 'duplicate-id') rung.nodes.push(cloneDeep(rung.nodes[1]))
      if (fault === 'missing-rail') rung.nodes.shift()
      if (fault === 'unknown-type') rung.nodes[1].type = 'unknown'
      if (fault === 'broken-parallel') rung.nodes[1].data.parallelCloseReference = 'open'
      const layout = jest.spyOn(diagram, 'updateDiagramElementsPosition')
      expect(recoverRungLayout(rung)).toBe(rung)
      expect(layout).not.toHaveBeenCalled()
    },
  )

  it('keeps incomplete blocks and unwired rungs intact', () => {
    const rung = fixture(false, true)
    rung.nodes[2].data = { variant: { name: 'TON', variables: [null] } }
    expect(recoverRungLayout(rung)).toBe(rung)
    const unwired = fixture()
    unwired.edges = []
    expect(recoverRungLayout(unwired)).toBe(unwired)
  })

  it.each(['throw', 'missing-node', 'replacement-type', 'missing-wire', 'changed-binding', 'nonfinite'])(
    'rejects faulty layout result: %s',
    (fault) => {
      const rung = fixture()
      const output = recoverRungLayout(rung)
      expect(output).not.toBe(rung)
      if (fault === 'missing-node') output.nodes.splice(1, 1)
      if (fault === 'replacement-type') output.nodes[1].type = 'coil'
      if (fault === 'missing-wire') output.edges.pop()
      if (fault === 'changed-binding') output.nodes[1].data.variable = { name: 'Wrong' }
      if (fault === 'nonfinite') output.nodes[1].position.x = NaN
      jest.spyOn(diagram, 'updateDiagramElementsPosition').mockImplementation((candidate) => {
        candidate.nodes[0].data.testMutation = true
        if (fault === 'throw') throw new Error('Incomplete layout')
        return output
      })
      const before = cloneDeep(rung)
      expect(recoverRungLayout(rung)).toBe(rung)
      expect(rung).toEqual(before)
    },
  )

  it('loads mixed rungs independently, preserves dirty state and is stable after serialization', () => {
    const damaged = fixture(false, true)
    const valid = recoverRungLayout(fixture(true))
    const invalid = fixture()
    invalid.edges = []
    const store = createStore<LadderFlowSlice>()(createLadderFlowSlice)
    expect(
      store
        .getState()
        .ladderFlowActions.addLadderFlow({ name: 'main', updated: false, rungs: [damaged, valid, invalid] }),
    ).toBe(true)
    const flow = store.getState().ladderFlows[0]
    expect(flow.updated).toBe(true)
    expect(flow.rungs[1]).toEqual(valid)
    expect(flow.rungs[2]).toEqual(invalid)
    const text = serializeGraphicalPouToString({
      type: 'program',
      data: {
        name: 'main',
        language: 'ld',
        documentation: '',
        variables: [],
        body: { language: 'ld', value: zodLadderFlowSchema.parse(flow) },
      },
    })
    const pou = parseGraphicalPouFromString(text, 'ld', 'program')
    if (pou.data.body.language !== 'ld') throw new Error('Expected LD')
    const reopened = {
      ...pou.data.body.value,
      updated: false,
      rungs: pou.data.body.value.rungs.map((rung) => ({ ...rung, selectedNodes: [] })),
    }
    expect(store.getState().ladderFlowActions.addLadderFlow(reopened as LadderFlowType)).toBe(false)
    expect(store.getState().ladderFlows[0].updated).toBe(false)
    expect(zodLadderFlowSchema.parse(store.getState().ladderFlows[0])).toEqual(zodLadderFlowSchema.parse(flow))
    store.getState().ladderFlowActions.addLadderFlow({ ...reopened, updated: true } as LadderFlowType)
    expect(store.getState().ladderFlows[0].updated).toBe(true)
  })
})
