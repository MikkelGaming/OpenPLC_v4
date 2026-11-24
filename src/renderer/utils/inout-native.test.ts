import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { nodesBuilder as fbd } from '@root/renderer/components/_atoms/graphical-editor/fbd'
import { nodesBuilder as ld } from '@root/renderer/components/_atoms/graphical-editor/ladder'
import { updateDiagramElementsPosition } from '@root/renderer/components/_molecules/graphical-editor/ladder/rung/ladder-utils/elements/diagram'
import { zodFBDFlowSchema } from '@root/renderer/store/slices/fbd/types'
import { type RungLadderState, zodLadderFlowSchema } from '@root/renderer/store/slices/ladder/types'
import type { PLCProjectData, PLCVariable } from '@root/types/PLC/open-plc'
import { XmlGenerator } from '@root/utils/PLC/xml-generator'
import type { Edge, Node } from '@xyflow/react'

jest.mock('@root/renderer/store', () => ({ useOpenPLCStore: jest.fn() }))
jest.mock('@root/renderer/hooks', () => ({}))

const scalar = (name: string, cls: PLCVariable['class'], value = 'dint'): PLCVariable => ({
  name,
  class: cls,
  type: { definition: 'base-type', value } as PLCVariable['type'],
  location: '',
  documentation: '',
})
const wire = (source: string, target: string, sourceHandle: string, targetHandle: string): Edge => ({
  id: `${source}-${target}-${targetHandle}`,
  source,
  target,
  sourceHandle,
  targetHandle,
})
const repo = resolve('.')
const xml2st = join(repo, 'resources/bin/win32/x64/xml2st.exe')
const matiec = join(repo, 'resources/bin/win32/x64/iec2c.exe')
const gcc = join(repo, '.tooling/msys64/ucrt64/bin/gcc.exe')
const nativeTest = existsSync(xml2st) && existsSync(matiec) && existsSync(gcc) ? it : it.skip

describe('single-pin VAR_IN_OUT through the real XML / MatIEC compiler', () => {
  nativeTest.each([
    ['fbd', 'dint'],
    ['ld', 'dint'],
    ['fbd', 'bool'],
    ['ld', 'bool'],
  ] as const)(
    'writes back from %s (%s) and exposes the updated value in the same scan',
    (language, valueType) => {
      const variant = {
        name: 'Modify',
        type: 'function-block',
        variables: [
          {
            name: 'Shared',
            class: 'inOut',
            type: { definition: 'base-type', value: valueType === 'bool' ? 'BOOL' : 'DINT' },
          },
          { name: 'Extra', class: 'inOut', type: { definition: 'base-type', value: 'DINT' } },
          {
            name: 'Result',
            class: 'output',
            type: { definition: 'base-type', value: valueType === 'bool' ? 'BOOL' : 'DINT' },
          },
        ],
      }
      let nodes: Node[]
      let edges: Edge[]
      let rung: RungLadderState
      if (language === 'fbd') {
        const block = fbd.block({ id: 'block', position: { x: 200, y: 50 }, variant })
        block.data.variable = { name: 'First' }
        expect(block.data.outputHandles.map((h) => h.id)).not.toContain('Shared')
        const input = fbd.variable({ id: 'input', position: { x: 30, y: 60 }, variant: 'input-variable' })
        input.data.variable = { name: 'Count' }
        const output = fbd.variable({ id: 'output', position: { x: 500, y: 60 }, variant: 'output-variable' })
        output.data.variable = { name: 'Seen' }
        const extra = fbd.variable({ id: 'extra', position: { x: 30, y: 130 }, variant: 'input-variable' })
        extra.data.variable = { name: 'Other' }
        nodes = [input, extra, block, output]
        edges = [
          wire(input.id, block.id, 'output-variable', 'Shared'),
          wire(extra.id, block.id, 'output-variable', 'Extra'),
          wire(block.id, output.id, 'Result', 'input-variable'),
        ]
        rung = {
          id: 'r1',
          comment: '',
          defaultBounds: [800, 200],
          reactFlowViewport: [800, 200],
          selectedNodes: [],
          nodes,
          edges,
        }
      } else {
        const pos = { posX: 0, posY: 0, handleX: 0, handleY: 50 }
        const left = ld.powerRail({ ...pos, id: 'left-rail-r1', connector: 'right' })
        const right = ld.powerRail({ ...pos, id: 'right-rail-r1', connector: 'left' })
        const block = ld.block({ ...pos, id: 'block', variant })
        block.data.variable = { name: 'First' }
        expect(block.data.outputHandles.map((h) => h.id)).not.toContain('Shared')
        block.data.connectedVariables = [
          {
            handleId: 'Shared',
            type: 'input',
            variable: {
              name: 'Count',
              type: { definition: 'base-type', value: valueType === 'bool' ? 'BOOL' : 'DINT' },
              location: '',
              documentation: '',
              debug: false,
            },
          },
          {
            handleId: 'Extra',
            type: 'input',
            variable: {
              name: 'Other',
              type: { definition: 'base-type', value: 'DINT' },
              location: '',
              documentation: '',
              debug: false,
            },
          },
          {
            handleId: 'Result',
            type: 'output',
            variable: {
              name: 'Seen',
              type: { definition: 'base-type', value: valueType === 'bool' ? 'BOOL' : 'DINT' },
              location: '',
              documentation: '',
              debug: false,
            },
          },
        ]
        rung = {
          id: 'r1',
          comment: '',
          defaultBounds: [800, 200],
          reactFlowViewport: [800, 200],
          selectedNodes: [],
          nodes: [left, block, right],
          edges: [wire(left.id, block.id, 'left-rail', 'EN'), wire(block.id, right.id, 'ENO', 'right-rail')],
        }
        rung = { ...rung, ...updateDiagramElementsPosition(rung, [800, 200]) }
      }
      const project: PLCProjectData = {
        dataTypes: [],
        pous: [
          {
            type: 'function-block',
            data: {
              name: 'Modify',
              language: 'st',
              documentation: '',
              variables: [
                scalar('Shared', 'inOut', valueType),
                scalar('Extra', 'inOut'),
                scalar('Result', 'output', valueType),
              ],
              body: {
                language: 'st',
                value: `Shared := ${valueType === 'bool' ? 'NOT Shared' : 'Shared + 1'}; Extra := Extra + 2; Result := Shared;`,
              },
            },
          },
          {
            type: 'program',
            data: {
              name: 'main',
              language,
              documentation: '',
              variables: [
                { ...scalar('First', 'local'), type: { definition: 'derived', value: 'Modify' } },
                scalar('Count', 'local', valueType),
                scalar('Other', 'local'),
                scalar('Seen', 'local', valueType),
              ],
              body:
                language === 'fbd'
                  ? { language: 'fbd', value: zodFBDFlowSchema.parse({ name: 'main', rung }) }
                  : { language: 'ld', value: zodLadderFlowSchema.parse({ name: 'main', rungs: [rung] }) },
            },
          },
        ],
        configuration: {
          resource: {
            globalVariables: [],
            tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#10ms', priority: 0 }],
            instances: [{ name: 'instance0', program: 'main', task: 'task0' }],
          },
        },
      }
      mkdirSync(join(repo, '.tooling'), { recursive: true })
      const root = mkdtempSync(join(repo, `.tooling/inout-${language}-`))
      cpSync(join(repo, 'resources/sources/MatIEC/lib'), join(root, 'lib'), { recursive: true })
      const xml = XmlGenerator(project)
      expect(xml.ok).toBe(true)
      writeFileSync(join(root, 'plc.xml'), xml.data!)
      writeFileSync(join(root, 'project-data.json'), JSON.stringify(project, null, 2))
      const run = (exe: string, args: string[]) =>
        execFileSync(exe, args, {
          cwd: root,
          timeout: 60000,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${resolve(gcc, '..')};${process.env.PATH}` },
        })
      run(xml2st, ['--generate-st', join(root, 'plc.xml')])
      const st = readFileSync(join(root, 'program.st'), 'utf8')
      expect(st).toContain('Shared := Count')
      run(matiec, ['-f', '-p', '-i', '-l', '-I', join(root, 'lib'), 'program.st'])
      // This host-only fixture uses no Eurosonic hardware FBs; retain the real IEC runtime.
      writeFileSync(join(root, 'c_blocks.h'), '')
      writeFileSync(
        join(root, 'host.c'),
        `#include <assert.h>
#include "POUS.h"
#include "POUS.c"
TIME __CURRENT_TIME = {0};
/* This fixture never calls hardware. Fail if a hardware FB is accidentally executed. */
uint8_t set_hardware_pwm(uint8_t channel, float frequency, float duty) { assert(0); return 0; }
int main(void) { MAIN a = {0}; MAIN_init__(&a, 0);
  for (int i=1; i<=5; ++i) { MAIN_body__(&a); assert(a.COUNT.value==${valueType === 'bool' ? '(i%2)' : 'i'}); assert(a.SEEN.value==a.COUNT.value); assert(a.OTHER.value==i*2); }
  return 0;
}`,
      )
      run(gcc, [
        '-std=gnu11',
        '-DARDUINO',
        '-ffunction-sections',
        '-Wl,--gc-sections',
        '-Ilib',
        '-I.',
        'host.c',
        '-o',
        'test.exe',
      ])
      run(join(root, 'test.exe'), [])
    },
    120000,
  )
})
