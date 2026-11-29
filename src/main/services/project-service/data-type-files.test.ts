import { defaultDeviceConfiguration } from '@root/renderer/store/slices/device/data'
import { PLCDataType, PLCProject } from '@root/types/PLC/open-plc'
import { serializeDataTypeToText } from '@root/utils/PLC/data-type-serializer'
import { parseDataTypeFromText } from '@root/utils/PLC/data-type-text-parser'
import { createHash } from 'crypto'
import { existsSync, promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  canonicalDataType,
  readDataTypeFiles,
  recoverDataTypeSave,
  writeDataTypesAndProject,
} from './utils/data-type-files'
import { readProjectFiles } from './utils/read-project'

jest.mock('@root/main/utils', () => ({ fileOrDirectoryExists: (path: string) => existsSync(path) }))
jest.mock('../../../utils/i18n', () => ({ i18n: { t: (key: string) => key } }))

export const types: PLCDataType[] = [
  {
    name: 'States',
    derivation: 'enumerated',
    values: [{ description: 'Idle' }, { description: 'Running' }],
    initialValue: 'Idle',
  },
  {
    name: 'Samples',
    derivation: 'array',
    dimensions: [{ dimension: '-2..2' }, { dimension: '0..1' }],
    baseType: { definition: 'base-type', value: 'dint' },
    initialValue: '[10(0)]',
  },
  {
    name: 'Settings',
    derivation: 'structure',
    variable: [
      {
        name: 'Count',
        type: { definition: 'base-type', value: 'dint' },
        initialValue: { simpleValue: { value: '0' } },
        documentation: 'First line\nSecond line',
      },
      {
        name: 'Enabled',
        type: { definition: 'base-type', value: 'bool' },
        initialValue: { simpleValue: { value: 'FALSE' } },
      },
      {
        name: 'DisplayText',
        type: { definition: 'base-type', value: 'string' },
        initialValue: { simpleValue: { value: "'a;b'" } },
      },
      { name: 'State', type: { definition: 'user-data-type', value: 'States' } },
      {
        name: 'Buffer',
        type: {
          definition: 'array',
          value: 'ARRAY [-1..1] OF INT',
          data: { baseType: { definition: 'base-type', value: 'int' }, dimensions: [{ dimension: '-1..1' }] },
        },
      },
    ],
  },
  {
    name: 'SettingsList',
    derivation: 'array',
    baseType: { definition: 'user-data-type', value: 'Settings' },
    dimensions: [{ dimension: '0..3' }],
  },
]
const project = (): PLCProject => ({
  meta: { name: 'DataTypes', type: 'plc-project' },
  data: {
    dataTypes: structuredClone(types),
    pous: [],
    configuration: { resource: { globalVariables: [], tasks: [], instances: [] } },
  },
})
let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'openplc-dt-'))
  await fs.mkdir(join(root, 'devices'))
  await fs.writeFile(join(root, 'devices/configuration.json'), JSON.stringify(defaultDeviceConfiguration))
  await fs.writeFile(join(root, 'devices/pin-mapping.json'), '[]')
  await fs.writeFile(join(root, 'project.json'), JSON.stringify(project()))
})
afterEach(async () => {
  jest.restoreAllMocks()
  // root is an exclusive mkdtemp directory created by this test, never a user path.
  await fs.rm(root, { recursive: true, force: true })
})
const diskProject = async () => JSON.parse(await fs.readFile(join(root, 'project.json'), 'utf8')) as PLCProject

it.each(types)('roundtrips $name through readable ST', (type) => {
  const text = serializeDataTypeToText(type)
  expect(text).toMatch(/^TYPE\n/)
  const parsed = parseDataTypeFromText(text, type.name)
  expect(parsed.error).toBeUndefined()
  expect(canonicalDataType(parsed.dataType!)).toEqual(canonicalDataType(type))
})
it('opens embedded types without writing or migrating anything', async () => {
  const before = await fs.readFile(join(root, 'project.json'), 'utf8')
  const loaded = await readProjectFiles(root)
  expect(loaded.success).toBe(true)
  expect(loaded.data?.project.data.dataTypes).toEqual(types)
  expect(await fs.readFile(join(root, 'project.json'), 'utf8')).toBe(before)
  expect(existsSync(join(root, 'datatypes'))).toBe(false)
})
it('moves definitions only on save, retains a backup and leaves the supplied snapshot intact', async () => {
  const input = project(),
    before = structuredClone(input)
  await writeDataTypesAndProject(root, input)
  expect(input).toEqual(before)
  const saved = await diskProject()
  expect(saved.data.dataTypes).toEqual([])
  expect(saved.data.dataTypeFiles).toEqual(types.map((t) => `${t.name}.dt`))
  const backup = JSON.parse(await fs.readFile(join(root, 'project.before-datatypes.json'), 'utf8')) as PLCProject
  expect(backup.data.dataTypes).toEqual(types)
  const loaded = await readProjectFiles(root)
  expect(loaded.success).toBe(true)
  expect(loaded.data?.project.data.dataTypeFiles).toBeUndefined()
  expect(loaded.data?.project.data.dataTypes.map(canonicalDataType)).toEqual(types.map(canonicalDataType))
})
it('handles rename, deletion and deletion of the last type without resurrection', async () => {
  const input = project()
  await writeDataTypesAndProject(root, input)
  input.data.dataTypes = [{ ...types[0], name: 'Renamed' }]
  await writeDataTypesAndProject(root, input)
  expect(await fs.readdir(join(root, 'datatypes'))).toEqual(['Renamed.dt'])
  expect((await readDataTypeFiles(root, await diskProject())).map((t) => t.name)).toEqual(['Renamed'])
  input.data.dataTypes = []
  await writeDataTypesAndProject(root, input)
  expect(await readDataTypeFiles(root, await diskProject())).toEqual([])
  expect(await fs.readdir(join(root, 'datatypes'))).toEqual([])
})
it.each(['../escape', 'con', 'NUL', 'A/B', 'With Space'])(
  'rejects unsafe filename %s before modifying the project',
  async (name) => {
    const before = await fs.readFile(join(root, 'project.json'), 'utf8')
    const input = project()
    input.data.dataTypes[0].name = name
    await expect(writeDataTypesAndProject(root, input)).rejects.toThrow()
    expect(await fs.readFile(join(root, 'project.json'), 'utf8')).toBe(before)
  },
)
it('rejects duplicate names without dropping either definition', async () => {
  const input = project()
  input.data.dataTypes.push({ ...types[0], name: 'STATES' })
  await expect(writeDataTypesAndProject(root, input)).rejects.toThrow(/unique/)
})
it.each(['missing', 'invalid', 'wrong-name'])(
  'refuses %s .dt files instead of opening an incomplete project',
  async (scenario) => {
    await writeDataTypesAndProject(root, project())
    const file = join(root, 'datatypes/States.dt')
    if (scenario === 'missing') await fs.unlink(file)
    else await fs.writeFile(file, scenario === 'invalid' ? 'TYPE broken END_TYPE' : 'TYPE\nWrong : (Idle);\nEND_TYPE')
    const loaded = await readProjectFiles(root)
    expect(loaded.success).toBe(false)
    expect(loaded.error?.description).toContain('States.dt')
  },
)
it('accepts edits to an existing .dt file and preserves unrelated files', async () => {
  await writeDataTypesAndProject(root, project())
  await fs.writeFile(join(root, 'datatypes/readme.txt'), 'Notes')
  const file = join(root, 'datatypes/States.dt')
  await fs.writeFile(file, 'TYPE\nStates : (Idle, Running, ErrorState) := Running;\nEND_TYPE\n')
  const loaded = await readProjectFiles(root)
  expect(loaded.data?.project.data.dataTypes[0]).toMatchObject({ initialValue: 'Running' })
  await writeDataTypesAndProject(root, loaded.data!.project)
  expect(await fs.readFile(join(root, 'datatypes/readme.txt'), 'utf8')).toBe('Notes')
})
it.each(['stage', 'install', 'metadata'])('rolls back a %s failure and allows retry', async (phase) => {
  await writeDataTypesAndProject(root, project())
  const before = await fs.readFile(join(root, 'project.json'), 'utf8')
  const oldType = await fs.readFile(join(root, 'datatypes/States.dt'), 'utf8')
  const input = project()
  input.data.dataTypes = [{ ...types[0], name: 'Different' }]
  const write = fs.writeFile.bind(fs),
    rename = fs.rename.bind(fs)
  if (phase === 'stage')
    jest.spyOn(fs, 'writeFile').mockImplementation(async (file, ...args) => {
      if (typeof file === 'string' && file.endsWith('Different.dt')) throw new Error('disk full')
      return write(file, ...args)
    })
  else
    jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).endsWith(phase === 'metadata' ? 'project.next.json' : 'next')) throw new Error('locked file')
      return rename(from, to)
    })
  await expect(writeDataTypesAndProject(root, input)).rejects.toThrow()
  expect(await fs.readFile(join(root, 'project.json'), 'utf8')).toBe(before)
  expect(await fs.readFile(join(root, 'datatypes/States.dt'), 'utf8')).toBe(oldType)
  expect(existsSync(join(root, 'datatypes/Different.dt'))).toBe(false)
  jest.restoreAllMocks()
  await writeDataTypesAndProject(root, input)
  expect(existsSync(join(root, 'datatypes/Different.dt'))).toBe(true)
})
it.each([false, true])('recovers an interrupted save (metadata committed: %s)', async (committed) => {
  await writeDataTypesAndProject(root, project())
  const tx = join(root, '.openplc-datatypes-save')
  await fs.mkdir(tx)
  await fs.rename(join(root, 'datatypes'), join(tx, 'previous'))
  await fs.mkdir(join(root, 'datatypes'))
  await fs.writeFile(join(root, 'datatypes/NewType.dt'), 'TYPE\nNewType : (A);\nEND_TYPE')
  const next = JSON.stringify({
    ...project(),
    data: { ...project().data, dataTypes: [], dataTypeFiles: ['NewType.dt'], dataTypeRevision: 'next' },
  })
  await fs.writeFile(
    join(tx, 'journal.json'),
    JSON.stringify({ nextHash: createHash('sha256').update(next).digest('hex'), hadDirectory: true }),
  )
  if (committed) await fs.writeFile(join(root, 'project.json'), next)
  await recoverDataTypeSave(root)
  expect(existsSync(tx)).toBe(false)
  expect((await readDataTypeFiles(root, await diskProject())).map((t) => t.name)).toEqual(
    committed ? ['NewType'] : types.map((t) => t.name),
  )
})
it('serializes concurrent saves instead of combining two snapshots', async () => {
  const a = project(),
    b = project()
  b.data.dataTypes = [{ ...types[0], name: 'Second' }]
  await Promise.all([writeDataTypesAndProject(root, a), writeDataTypesAndProject(root, b)])
  expect((await readDataTypeFiles(root, await diskProject())).map((t) => t.name)).toEqual(['Second'])
})
it('reads upstream-style .dt files without a persistence index', async () => {
  const input = project()
  input.data.dataTypes = []
  await fs.mkdir(join(root, 'datatypes'))
  await fs.writeFile(join(root, 'datatypes/States.dt'), serializeDataTypeToText(types[0]))
  expect((await readDataTypeFiles(root, input)).map((t) => t.name)).toEqual(['States'])
})

it('does not lose types if an unchanged save fails while installing its directory', async () => {
  await writeDataTypesAndProject(root, project())
  const before = await fs.readFile(join(root, 'project.json'), 'utf8')
  const rename = fs.rename.bind(fs)
  jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(from).endsWith('next')) throw new Error('directory locked')
    return rename(from, to)
  })
  await expect(writeDataTypesAndProject(root, project())).rejects.toThrow('locked')
  expect(await fs.readFile(join(root, 'project.json'), 'utf8')).toBe(before)
  expect((await readDataTypeFiles(root, await diskProject())).map((t) => t.name)).toEqual(types.map((t) => t.name))
})
it('rolls back the first migration when publishing project.json fails', async () => {
  const before = await fs.readFile(join(root, 'project.json'), 'utf8')
  const rename = fs.rename.bind(fs)
  jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(from).endsWith('project.next.json')) throw new Error('metadata locked')
    return rename(from, to)
  })
  await expect(writeDataTypesAndProject(root, project())).rejects.toThrow('locked')
  expect(await fs.readFile(join(root, 'project.json'), 'utf8')).toBe(before)
  expect(existsSync(join(root, 'datatypes'))).toBe(false)
})
it('leaves malformed project metadata intact and refuses to open it', async () => {
  await fs.writeFile(join(root, 'project.json'), '{ broken')
  expect((await readProjectFiles(root)).success).toBe(false)
  expect(await fs.readFile(join(root, 'project.json'), 'utf8')).toBe('{ broken')
})
it('refuses an invalid recovery journal without touching existing definitions', async () => {
  await writeDataTypesAndProject(root, project())
  await fs.mkdir(join(root, '.openplc-datatypes-save'))
  await fs.writeFile(join(root, '.openplc-datatypes-save/journal.json'), '{}')
  await expect(recoverDataTypeSave(root)).rejects.toThrow('Invalid')
  expect(existsSync(join(root, 'datatypes/States.dt'))).toBe(true)
})

it('loads added .dt files but never silently deletes a file added after the snapshot', async () => {
  await writeDataTypesAndProject(root, project())
  const file = join(root, 'datatypes/Added.dt')
  await fs.writeFile(file, 'TYPE\nAdded : (Idle);\nEND_TYPE')
  await expect(writeDataTypesAndProject(root, project())).rejects.toThrow('New data type file')
  expect(existsSync(file)).toBe(true)
  const loaded = await readProjectFiles(root)
  expect(loaded.data?.project.data.dataTypes.at(-1)?.name).toBe('Added')
  await writeDataTypesAndProject(root, loaded.data!.project)
  expect((await diskProject()).data.dataTypeFiles).toContain('Added.dt')
})
