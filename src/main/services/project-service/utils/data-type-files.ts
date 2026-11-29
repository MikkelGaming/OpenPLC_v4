import { PLCDataType, PLCDataTypeSchema, PLCProject } from '@root/types/PLC/open-plc'
import { serializeDataTypeToText } from '@root/utils/PLC/data-type-serializer'
import { parseDataTypeFromText } from '@root/utils/PLC/data-type-text-parser'
import { createHash, randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { isEqual } from 'lodash'
import { join, resolve } from 'path'

const transactionName = '.openplc-datatypes-save'
const activeWrites = new Map<string, Promise<void>>()
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
async function exists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path)
    return true
  } catch (error) {
    if (absent(error)) return false
    throw error
  }
}
async function plainPath(path: string): Promise<void> {
  try {
    if ((await fs.lstat(path)).isSymbolicLink()) throw new Error(`Symbolic links are not supported here: ${path}`)
  } catch (error) {
    if (!absent(error)) throw error
  }
}
export function dataTypeFileName(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i.test(name))
    throw new Error(`Invalid data type file name: ${name}`)
  return `${name}.dt`
}

/** Ignore display-only array spelling and equivalent absent/empty optional values. */
export function canonicalDataType(type: PLCDataType): PLCDataType {
  const result = structuredClone(type)
  if (result.derivation === 'structure') {
    for (const field of result.variable) {
      if (!field.initialValue?.simpleValue.value) delete field.initialValue
      if (!field.documentation) delete field.documentation
      if (field.type.definition === 'array') field.type.value = ''
    }
  } else if (!result.initialValue) delete result.initialValue
  return result
}

/** Only remove the fixed transaction directory belonging to this project. */
async function removeTransaction(root: string): Promise<void> {
  const path = resolve(root, transactionName)
  if (path !== join(resolve(root), transactionName)) throw new Error('Invalid transaction path')
  await plainPath(path)
  await fs.rm(path, { recursive: true, force: true })
}

/** A crash before project.json publication rolls back; after publication it commits. */
export async function recoverDataTypeSave(root: string): Promise<void> {
  await activeWrites.get(resolve(root))?.catch(() => undefined)
  await recover(root)
}

async function recover(root: string): Promise<void> {
  const tx = join(root, transactionName)
  if (!(await exists(tx))) return
  await plainPath(tx)
  const journal = join(tx, 'journal.json')
  if (!(await exists(journal))) {
    await removeTransaction(root)
    return
  }
  const state = JSON.parse(await fs.readFile(journal, 'utf8')) as { nextHash: string; hadDirectory: boolean }
  if (typeof state.hadDirectory !== 'boolean' || !/^[a-f0-9]{64}$/.test(state.nextHash))
    throw new Error('Invalid data type recovery journal; project files were left untouched')
  await plainPath(join(tx, 'previous'))
  let current = ''
  try {
    current = await fs.readFile(join(root, 'project.json'), 'utf8')
  } catch (error) {
    if (!absent(error)) throw error
  }
  if (hash(current) !== state.nextHash) {
    const directory = join(root, 'datatypes')
    await plainPath(directory)
    if (await exists(join(tx, 'previous'))) {
      // The old directory was moved aside; the currently installed one is ours.
      if (await exists(directory)) await fs.rename(directory, join(tx, 'discarded'))
      await fs.rename(join(tx, 'previous'), directory)
    } else if (!state.hadDirectory && (await exists(directory)) && !(await exists(join(tx, 'next')))) {
      await fs.rename(directory, join(tx, 'discarded'))
    }
  }
  await removeTransaction(root)
}

export async function readDataTypeFiles(root: string, project: PLCProject): Promise<PLCDataType[]> {
  const directory = join(root, 'datatypes')
  await plainPath(directory)
  const indexed = project.data.dataTypeFiles
  const discovered = (await exists(directory))
    ? (await fs.readdir(directory)).filter((name) => /\.dt$/i.test(name)).sort()
    : []
  const names = indexed ? [...indexed, ...discovered.filter((name) => !indexed.includes(name))] : discovered
  const result = [...project.data.dataTypes]
  const seen = new Set(result.map((dt) => dt.name.toLowerCase()))
  for (const file of names) {
    const name = file.replace(/\.dt$/i, '')
    if (dataTypeFileName(name).toLowerCase() !== file.toLowerCase()) throw new Error(`Invalid data type path: ${file}`)
    if (seen.has(name.toLowerCase())) throw new Error(`Duplicate data type: ${name}`)
    await plainPath(join(directory, file))
    const parsed = parseDataTypeFromText(await fs.readFile(join(directory, file), 'utf8'), name)
    if (!parsed.dataType) throw new Error(`${file}: ${parsed.error}`)
    result.push(PLCDataTypeSchema.parse(parsed.dataType))
    seen.add(name.toLowerCase())
  }
  return result
}

/** POU writes finish first; this publishes the type directory and project index last. */
export async function writeDataTypesAndProject(root: string, project: PLCProject): Promise<void> {
  const key = resolve(root)
  const pending = activeWrites.get(key) ?? Promise.resolve()
  const writing = pending.catch(() => undefined).then(() => write(root, project))
  activeWrites.set(key, writing)
  try {
    await writing
  } finally {
    if (activeWrites.get(key) === writing) activeWrites.delete(key)
  }
}

async function write(root: string, project: PLCProject): Promise<void> {
  await recover(root)
  const types = project.data.dataTypes ?? []
  // Ordinary projects without data types keep their established save path.
  if (!types.length && !project.data.dataTypeFiles && !(await exists(join(root, 'datatypes')))) {
    await fs.writeFile(join(root, 'project.json'), JSON.stringify(project, null, 2))
    return
  }
  const files = types.map((dt) => {
    const name = dataTypeFileName(dt.name)
    const text = serializeDataTypeToText(dt)
    const parsed = parseDataTypeFromText(text, dt.name)
    if (!parsed.dataType) throw new Error(`${name}: ${parsed.error}`)
    if (!isEqual(canonicalDataType(dt), canonicalDataType(parsed.dataType)))
      throw new Error(`${name}: cannot save this definition without changing its contents`)
    return { name, text }
  })
  if (new Set(files.map((file) => file.name.toLowerCase())).size !== files.length)
    throw new Error('Data type names must be unique (case-insensitive).')
  const directory = join(root, 'datatypes'),
    projectFile = join(root, 'project.json'),
    tx = join(root, transactionName)
  await plainPath(directory)
  await plainPath(projectFile)
  const hadDirectory = await exists(directory)
  const previous = (await exists(projectFile)) ? await fs.readFile(projectFile, 'utf8') : undefined
  const oldProject = previous === undefined ? undefined : (JSON.parse(previous) as PLCProject)
  const knownNames = new Set(
    [
      ...(oldProject?.data?.dataTypeFiles ?? []),
      ...(oldProject?.data?.dataTypes ?? []).map((dt) => dataTypeFileName(dt.name)),
      ...files.map((f) => f.name),
    ].map((name) => name.toLowerCase()),
  )
  // A distinct publication ID also disambiguates crashes during an unchanged save.
  const nextProject = JSON.stringify(
    {
      ...project,
      data: { ...project.data, dataTypes: [], dataTypeFiles: files.map((f) => f.name), dataTypeRevision: randomUUID() },
    },
    null,
    2,
  )
  await fs.mkdir(tx)
  try {
    await fs.mkdir(join(tx, 'next'))
    if (hadDirectory) {
      // Preserve unrelated user files; only .dt files are owned by this subsystem.
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.isDirectory()) throw new Error('Unexpected entry in datatypes directory')
        if (/\.dt$/i.test(entry.name) && !knownNames.has(entry.name.toLowerCase()))
          throw new Error(
            `New data type file ${entry.name} was found on disk. Reopen and save the project before deleting this type.`,
          )
        if (!/\.dt$/i.test(entry.name)) await fs.copyFile(join(directory, entry.name), join(tx, 'next', entry.name))
      }
    }
    for (const file of files) await fs.writeFile(join(tx, 'next', file.name), file.text)
    await fs.writeFile(join(tx, 'project.next.json'), nextProject)
    // Keep the original embedded definitions when converting an existing project.
    if (oldProject && previous !== undefined) {
      if (oldProject.data?.dataTypes?.length && !oldProject.data.dataTypeFiles) {
        try {
          await fs.writeFile(join(root, 'project.before-datatypes.json'), previous, { flag: 'wx' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
    }
    await fs.writeFile(join(tx, 'journal.next.json'), JSON.stringify({ nextHash: hash(nextProject), hadDirectory }))
    await fs.rename(join(tx, 'journal.next.json'), join(tx, 'journal.json'))
    if (hadDirectory) await fs.rename(directory, join(tx, 'previous'))
    await fs.rename(join(tx, 'next'), directory)
    await fs.rename(join(tx, 'project.next.json'), projectFile)
  } catch (error) {
    await recover(root)
    throw error
  }
  // A completed publication remains successful even if backup cleanup is deferred.
  try {
    await removeTransaction(root)
  } catch {
    /* The loader retries cleanup using the committed hash. */
  }
}
