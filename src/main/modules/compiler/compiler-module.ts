import { exec, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
//import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { CreateXMLFile } from '@root/main/utils'
import { ProjectState } from '@root/renderer/store/slices'
import type { DeviceConfiguration, DevicePin } from '@root/types/PLC/devices'
import { isEurosonicCompiler, XmlGenerator } from '@root/utils'
import { type CppPouData as CppPouDataCode, generateCBlocksCode } from '@root/utils/cpp/generateCBlocksCode'
import { type CppPouData as CppPouDataHeader, generateCBlocksHeader } from '@root/utils/cpp/generateCBlocksHeader'
import { findEmptyFbdVariables } from '@root/utils/PLC/validate-empty-fbd-variables'
//import { parsePlcStatus } from '@root/utils/plc-status'
//import { getRuntimeHttpsOptions } from '@root/utils/runtime-https-config'
import { app as electronApp, dialog } from 'electron'
import type { MessagePortMain } from 'electron/main'
import JSZip from 'jszip'
import * as tftp from 'tftp'

import type { ArduinoCoreControl, HalsFile } from './compiler-types'
import {
  getEurosonicProgramMd5,
  readEurosonicDiagnostic,
  requestEurosonicControl,
  verifyEurosonicActivation,
} from './eurosonic-activation'
import { writeEurosonicCppFiles } from './eurosonic-cpp'
import {
  EUROSONIC_PLC_FLASH_SIZE_BYTES,
  EUROSONIC_PLC_HEADER_SIZE_BYTES,
  validateEurosonicPlcBinary,
} from './eurosonic-plc-binary'
import {
  bindIecDebugVariablesToInstances,
  buildGraphicalDebugBindings,
  enrichIecDebugMetadata,
  IEC_DEBUG_METADATA_FILE,
  IEC_DEBUG_VARIABLE_ADAPTER_MARKER,
  parseIecDebugInstances,
  parseIecDebugVariables,
  parseXml2stSourceMap,
  prepareProjectForIecDebug,
  renderIecDebugVariableAdapter,
  XML2ST_SOURCE_MAP_FILE,
} from './iec-debug'
import { FormatMacAddress } from './utils/formatters'

interface MethodsResult<T> {
  success: boolean
  data?: T
}
type HandleOutputDataCallback = (chunk: Buffer | string, logLevel?: 'info' | 'error') => void

type CompileArduinoProgramArgs = {
  boardTarget: string
  boardHalsContent: HalsFile[string]
  compilationPath: string
  handleOutputData: HandleOutputDataCallback
}

class CompilerModule {
  binaryDirectoryPath: string
  sourceDirectoryPath: string
  halsFilePath: string

  arduinoCliBinaryPath: string
  arduinoCliConfigurationFilePath: string
  arduinoCliBaseParameters: string[]

  xml2stBinaryPath: string

  iec2cBinaryPath: string

  // ############################################################################
  // =========================== Static properties ==============================
  // ############################################################################
  static readonly HOST_PLATFORM = process.platform
  static readonly HOST_ARCHITECTURE = process.arch
  static readonly DEVELOPMENT_MODE = process.env.NODE_ENV === 'development'
  // This will later be replaced by platform specific libraries
  static readonly GLOBAL_LIBRARIES = [
    'Arduino_EdgeControl',
    'ArduinoJson',
    'Arduino_MachineControl',
    'ArduinoMqttClient',
    'AVR_PWM',
    'CAN',
    'CONTROLLINO',
    'DallasTemperature',
    'Ethernet',
    'megaAVR_PWM',
    'OneWire',
    'P1AM',
    'Portenta_H7_PWM',
    'PubSubClient',
    'RP2040_PWM',
    'SAMD_PWM',
    'SAMDUE_PWM',
    'STM32_CAN',
    'STM32_PWM',
    'WiFiNINA',
  ]

  // Runtime API polling configuration (important-comment)
  static readonly COMPILATION_STATUS_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes (important-comment)
  static readonly COMPILATION_STATUS_POLL_INTERVAL_MS = 1000 // 1 second (important-comment)
  static readonly TFTP_REQUEST_TIMEOUT_MS = 5000
  static readonly TFTP_UPLOAD_TIMEOUT_MS = 30_000

  private async validateBinaryForBoard(
    boardTarget: string,
    binaryPath: string,
    handleOutputData: HandleOutputDataCallback,
  ): Promise<number> {
    if (!existsSync(binaryPath)) throw new Error(`Failed to find binary file at: ${binaryPath}`)

    const binarySize = statSync(binaryPath).size
    const boardCompiler = await this.#getBoardRuntime(boardTarget)
    if (!isEurosonicCompiler(boardCompiler)) return binarySize

    const validation = validateEurosonicPlcBinary(await readFile(binaryPath))
    if (!validation.valid) {
      throw new Error(
        `OPEN_PLC.bin is not suitable for the selected Eurosonic target: ${validation.reason}. ` +
          `Maximum file size is ${EUROSONIC_PLC_FLASH_SIZE_BYTES} bytes including the ` +
          `${EUROSONIC_PLC_HEADER_SIZE_BYTES}-byte header.`,
      )
    }

    const usagePercent = ((validation.fileSize / EUROSONIC_PLC_FLASH_SIZE_BYTES) * 100).toFixed(1)
    handleOutputData(
      `PLC binary validated: ${validation.fileSize} / ${EUROSONIC_PLC_FLASH_SIZE_BYTES} bytes (${usagePercent}% of PLC flash).`,
      'info',
    )
    return validation.fileSize
  }

  constructor() {
    this.binaryDirectoryPath = this.#constructBinaryDirectoryPath()
    this.sourceDirectoryPath = this.#constructSourceDirectoryPath()
    this.halsFilePath = this.#constructHalsFilePath()

    this.arduinoCliBinaryPath = this.#constructArduinoCliBinaryPath()
    this.arduinoCliConfigurationFilePath = join(electronApp.getPath('userData'), 'User', 'arduino-cli.yaml')
    // INFO: We use this approach because some commands can receive additional parameters as a string array.
    this.arduinoCliBaseParameters = ['--config-file', this.arduinoCliConfigurationFilePath]

    this.xml2stBinaryPath = this.#constructXml2stBinaryPath()

    this.iec2cBinaryPath = this.#constructIec2cBinaryPath()
  }

  // ############################################################################
  // =========================== Static methods =================================
  // ############################################################################
  static async readJSONFile<T>(filePath: string): Promise<T> {
    const data = await readFile(filePath, 'utf-8')
    return JSON.parse(data) as T
  }

  // ############################################################################
  // =========================== Private methods ================================
  // ############################################################################

  private parseLogLevel(message: string): { level: 'info' | 'warning' | 'error'; cleanedMessage: string } {
    const logLevelMatch = message.match(/^\[(INFO|WARNING|ERROR)\]\s*/)

    if (logLevelMatch) {
      const level = logLevelMatch[1].toLowerCase() as 'info' | 'warning' | 'error'
      const cleanedMessage = message.replace(/^\[(INFO|WARNING|ERROR)\]\s*/, '')
      return {
        level,
        cleanedMessage,
      }
    }

    return {
      level: 'info',
      cleanedMessage: message,
    }
  }

  private validateFbdVariables(
    projectData: ProjectState['data'],
    mainProcessPort: Pick<MessagePortMain, 'start' | 'postMessage' | 'close'>,
    stoppingMessage: string,
  ): boolean {
    const emptyVariables = findEmptyFbdVariables(projectData)
    if (emptyVariables.length === 0) return true

    emptyVariables.forEach((variable) => {
      const location = variable.connectedTo
        ? `connected to ${variable.connectedTo}`
        : `at x=${variable.x}, y=${variable.y}`
      mainProcessPort.postMessage({
        logLevel: 'error',
        message: `POU "${variable.pouName}": an FBD ${variable.kind} variable block has no name (${location}). Name it before compiling.`,
      })
    })
    mainProcessPort.postMessage({
      logLevel: 'error',
      message: `Compilation aborted: name all FBD variable blocks and try again.\n${stoppingMessage}`,
    })
    mainProcessPort.close()
    return false
  }

  // Initialize paths based on the environment
  #constructBinaryDirectoryPath(): string {
    if (CompilerModule.HOST_ARCHITECTURE !== 'x64' && CompilerModule.HOST_ARCHITECTURE !== 'arm64') return ''
    const platformSpecificPath = join(CompilerModule.HOST_PLATFORM, CompilerModule.HOST_ARCHITECTURE)
    return join(
      CompilerModule.DEVELOPMENT_MODE ? process.cwd() : process.resourcesPath,
      CompilerModule.DEVELOPMENT_MODE ? 'resources' : '',
      'bin',
      CompilerModule.DEVELOPMENT_MODE ? platformSpecificPath : '',
    )
  }

  #constructSourceDirectoryPath(): string {
    return join(
      CompilerModule.DEVELOPMENT_MODE ? process.cwd() : process.resourcesPath,
      CompilerModule.DEVELOPMENT_MODE ? 'resources' : '',
      'sources',
    )
  }

  #constructHalsFilePath(): string {
    return join(
      CompilerModule.DEVELOPMENT_MODE ? process.cwd() : process.resourcesPath,
      CompilerModule.DEVELOPMENT_MODE ? 'resources' : '',
      'sources',
      'boards',
      'hals.json',
    )
  }

  #constructArduinoCliBinaryPath(): string {
    return join(this.binaryDirectoryPath, 'arduino-cli')
  }

  #constructXml2stBinaryPath(): string {
    return join(this.binaryDirectoryPath, 'xml2st', CompilerModule.HOST_PLATFORM === 'darwin' ? 'xml2st' : '')
  }

  #constructIec2cBinaryPath(): string {
    return join(this.binaryDirectoryPath, 'iec2c')
  }

  async #getBoardRuntime(board: string) {
    const halsFileContent = await CompilerModule.readJSONFile<HalsFile>(this.halsFilePath)
    return halsFileContent[board]['compiler']
  }

  #executeXml2st(args: string[]) {
    let xml2stBinaryPath = this.xml2stBinaryPath
    if (CompilerModule.HOST_PLATFORM === 'win32') {
      xml2stBinaryPath += '.exe'
    }
    return spawn(xml2stBinaryPath, args)
  }

  #executeArduinoCliCommand(args: string[]) {
    let arduinoCliBinaryPath = this.arduinoCliBinaryPath
    if (CompilerModule.HOST_PLATFORM === 'win32') {
      arduinoCliBinaryPath += '.exe'
    }
    return spawn(arduinoCliBinaryPath, args)
  }

  // ############################################################################
  // =========================== Public methods =================================
  // ############################################################################

  // ++ ========================= Utility methods ============================= ++

  getHostHardwareInfo() {
    return `
      System Architecture - ${process.arch}
      Operating System - ${process.platform}
      Processor - ${process.env.PROCESSOR_IDENTIFIER}
      Logical CPU Cores - ${os.cpus().length}
      CPU Frequency - ${os.cpus()[0].speed} MHz
      CPU Model - ${os.cpus()[0].model}
    `
  }

  async checkArduinoCliAvailability(): Promise<MethodsResult<string>> {
    let binaryPath = this.arduinoCliBinaryPath
    const [flag, configFilePath] = this.arduinoCliBaseParameters
    const executeCommand = promisify(exec)

    if (CompilerModule.HOST_PLATFORM === 'win32') {
      // INFO: On Windows, we need to add the .exe extension to the binary path.
      binaryPath += '.exe'
    }
    // INFO: We use the version command to check if the arduino-cli is available.
    // INFO: If the command is not available, it will throw an error.
    const { stdout, stderr } = await executeCommand(`"${binaryPath}" version ${flag} "${configFilePath}" --json`)
    if (stderr) {
      throw new Error(`Arduino CLI not available: ${stderr}`)
    }

    /**
     * Parses the JSON output from the Arduino CLI.
     * @example The output will be like:
     * {
     *  "Application": "arduino-cli",
     *  "VersionString": "x.y.z",
     *  "Commit": "commit-hash",
     *  "Status": "version-status",
     *  "Date": "release-date",
     * }
     * @updatedAt 17/07/2025
     */
    const stdoutAsJsonObject = JSON.parse(stdout) as Record<string, string>

    const { VersionString } = stdoutAsJsonObject

    return { success: true, data: VersionString }
  }

  async checkIec2cAvailability(): Promise<MethodsResult<string>> {
    let binaryPath = this.iec2cBinaryPath
    const executeCommand = promisify(exec)

    if (CompilerModule.HOST_PLATFORM === 'win32') {
      // INFO: On Windows, we need to add the .exe extension to the binary path.
      binaryPath += '.exe'
    }
    // INFO: We use the version command to check if the iec2c is available.
    // INFO: If the command is not available, it will throw an error.
    const { stdout, stderr } = await executeCommand(`"${binaryPath}" -v`)
    if (stderr) {
      throw new Error(`IEC2C not available: ${stderr}`)
    }

    const firstLine = stdout.split('\n')[0] // Get the first line of the output
    const lineAsArray = firstLine.split(' ') // Split the line by spaces
    const version = lineAsArray[lineAsArray.length - 1] // The version is the last element in the array

    return { success: true, data: version }
  }

  async getArduinoInstalledCores() {
    const coreControlFilePath = join(electronApp.getPath('userData'), 'User', 'Runtime', 'arduino-core-control.json')
    const coreControlFileContent = await CompilerModule.readJSONFile<ArduinoCoreControl>(coreControlFilePath)
    return coreControlFileContent
  }

  async getArduinoInstalledLibraries() {
    const libraryControlFilePath = join(
      electronApp.getPath('userData'),
      'User',
      'Runtime',
      'arduino-library-control.json',
    )
    const libraryControlFileContent =
      await CompilerModule.readJSONFile<Array<Record<string, string>>>(libraryControlFilePath)

    const installedLibraries = libraryControlFileContent.map((lib) => Object.keys(lib)[0])

    return installedLibraries
  }

  // ++ =========================== Defines.h methods ==========================++
  async createMD5Hash(content: string): Promise<string> {
    const crypto = await import('node:crypto')
    return crypto.createHash('md5').update(content).digest('hex')
  }
  // ++ ========================= Build Steps ================================= ++

  // +++++++++++++++++++++++++ Initialization Methods ++++++++++++++++++++++++++++
  async createBasicDirectories(
    projectFolderPath: string,
    boardTarget: string,
  ): Promise<MethodsResult<string | string[]>> {
    // INFO: We don't need to check if the directories already exist, as mkdir with { recursive: true } will handle that.
    // INFO: We will create a build directory (if it does not exist), a board-specific directory, and a source directory within the board directory.
    let result: MethodsResult<string | string[]> = { success: false }
    const buildDirectory = join(projectFolderPath, 'build')
    const boardDirectory = join(buildDirectory, boardTarget)
    const sourceDirectory = join(boardDirectory, 'src')

    // Create the directories recursively.
    // INFO: We don't have to create the build directory separately
    const results = await Promise.all([
      mkdir(boardDirectory, { recursive: true }),
      mkdir(sourceDirectory, { recursive: true }),
    ])
    if (results[0] || results[1]) {
      result = { success: true, data: [boardDirectory, sourceDirectory] }
    } else {
      result = { success: true }
    }

    return result
  }

  // INFO: This method is a placeholder for copying static files.
  // async copyStaticFiles(compilationPath: string, boardTarget: string): Promise<MethodsResult<string>> {
  //   let result: MethodsResult<string> = { success: false }
  //   let filesToCopy: Promise<void>[] = []

  //   const staticArduinoFilesPath = join(this.sourceDirectoryPath, 'arduino')
  //   const staticBaremetalFilesPath = join(this.sourceDirectoryPath, 'Baremetal')
  //   const staticMatIECLibraryFilesPath = join(this.sourceDirectoryPath, 'MatIEC', 'lib')

  //   const sourceTargetFolderPath = join(compilationPath, 'src')

  //   if (boardTarget !== 'openplc-compiler') {
  //     filesToCopy = [
  //       cp(staticArduinoFilesPath, sourceTargetFolderPath, { recursive: true }),
  //       cp(staticMatIECLibraryFilesPath, join(sourceTargetFolderPath, 'lib'), { recursive: true }),
  //       cp(staticBaremetalFilesPath, join(compilationPath, 'examples', 'Baremetal'), { recursive: true }),
  //     ]
  //   } else {
  //     // INFO: If the board target is OpenPLC, we copy the MatIEC library files and C/C++ block templates.
  //     const cBlocksHeaderPath = join(this.sourceDirectoryPath, 'arduino', 'c_blocks.h')
  //     const cBlocksCodePath = join(this.sourceDirectoryPath, 'Baremetal', 'c_blocks_code.cpp')
  //     filesToCopy = [
  //       cp(staticMatIECLibraryFilesPath, join(sourceTargetFolderPath, 'lib'), { recursive: true }),
  //       cp(cBlocksHeaderPath, join(sourceTargetFolderPath, 'c_blocks.h')),
  //       cp(cBlocksCodePath, join(sourceTargetFolderPath, 'c_blocks_code.cpp')),
  //     ]
  //   }

  //   try {
  //     // Implement the logic to copy static build files.
  //     const results = await Promise.all(filesToCopy)
  //     if (results.every((res) => res === undefined)) {
  //       result = { success: true, data: 'Static build files available' }
  //     }
  //   } catch (error) {
  //     throw new Error(`Error copying static files: ${error as string}`)
  //   }

  //   return result
  // }

  // STN: Copy static files needed for eurosonic
  async copyStaticFiles(compilationPath: string, boardCompiler: string): Promise<MethodsResult<string>> {
    let result: MethodsResult<string> = { success: false }
    let filesToCopy: Promise<void>[] = []

    const staticEurosonicFilesPath = join(this.sourceDirectoryPath, 'eurosonic')
    const staticMatIECLibraryFilesPath = join(this.sourceDirectoryPath, 'MatIEC', 'lib')

    const baseTargetFolderPath = compilationPath
    const sourceTargetFolderPath = join(compilationPath, 'src')

    if (boardCompiler !== 'openplc-compiler') {
      filesToCopy = [
        cp(staticEurosonicFilesPath, baseTargetFolderPath, { recursive: true }),
        cp(staticMatIECLibraryFilesPath, join(sourceTargetFolderPath, 'lib'), { recursive: true }),
      ]
    } else {
      // INFO: If the board target is OpenPLC, we copy the MatIEC library files and C/C++ block templates.
      const cBlocksHeaderPath = join(this.sourceDirectoryPath, 'eurosonic', 'c_blocks.h')
      filesToCopy = [cp(cBlocksHeaderPath, join(sourceTargetFolderPath, 'c_blocks.h'))]
    }

    try {
      // Implement the logic to copy static build files.
      const results = await Promise.all(filesToCopy)
      if (results.every((res) => res === undefined)) {
        result = { success: true, data: 'Static build files available' }
      }
    } catch (error) {
      throw new Error(`Error copying static files: ${error as string}`)
    }

    return result
  }

  // +++++++++++++++++++++++++++ Compilation Methods +++++++++++++++++++++++++++++

  async handleGenerateXMLfromJSON(sourceTargetFolderPath: string, jsonData: ProjectState['data']) {
    return new Promise<MethodsResult<{ xmlPath: string; xmlContent: string }>>((resolve, reject) => {
      const { data: xmlData } = XmlGenerator(jsonData, 'old-editor')
      if (typeof xmlData !== 'string') {
        reject(new Error('XML data is not a string'))
        return
      }

      const xmlCreationResult = CreateXMLFile(sourceTargetFolderPath, xmlData, 'plc')

      if (xmlCreationResult.success) {
        resolve({ success: true, data: { xmlPath: sourceTargetFolderPath, xmlContent: xmlData } })
      } else {
        reject(new Error('Failed to create XML file'))
      }
    })
  }

  async handleTranspileXMLtoST(
    generatedXMLFilePath: string,
    handleOutputData: (chunk: Buffer | string, logLevel?: 'info' | 'error') => void,
  ) {
    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      const executeCommand = this.#executeXml2st(['--generate-st', generatedXMLFilePath])

      let stderrData = ''

      // INFO: We use the xml2st command to transpile the XML file to ST.
      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })

      executeCommand.on('close', (code) => {
        if (code === 0) {
          handleOutputData(`ST file generated at: ${generatedXMLFilePath.replace('plc.xml', 'program.st')}`, 'info')
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`xml2st process exited with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  async handleTranspileSTtoC(
    generatedSTFilePath: string,
    handleOutputData: (chunk: Buffer | string, logLevel?: 'info' | 'error') => void,
    generateIecDebug = false,
  ) {
    // As the iec2c binary generates the C files in the same directory as the binary location,
    // we need to set the target directory for the output files accordingly with the generated ST file path.
    const targetDirectoryForOutput = join(generatedSTFilePath.replace('program.st', ''))

    let binaryPath = this.iec2cBinaryPath
    if (CompilerModule.HOST_PLATFORM === 'win32') {
      // INFO: On Windows, we need to add the .exe extension to the binary path.
      binaryPath += '.exe'
    }

    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      const argumentsToIec2c = ['-f', '-p', '-i', '-l']
      if (generateIecDebug) argumentsToIec2c.push('-g')
      argumentsToIec2c.push(generatedSTFilePath)
      const executeCommand = spawn(binaryPath, argumentsToIec2c, {
        cwd: targetDirectoryForOutput,
      })

      let stderrData = ''

      // INFO: We use the iec2c command to transpile the ST file to C.
      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })

      executeCommand.on('close', (code) => {
        if (code === 0) {
          handleOutputData(`C files generated at: ${targetDirectoryForOutput}`, 'info')
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`iec2c process exited with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  async handleGenerateDebugFiles(
    sourceTargetFolderPath: string,
    handleOutputData: (chunk: Buffer | string, logLevel?: 'info' | 'error') => void,
  ) {
    const generatedSTFilePath = join(sourceTargetFolderPath, 'program.st') // Assuming the XML file is named 'program.st'
    const generatedVARIABLESFilePath = join(sourceTargetFolderPath, 'VARIABLES.csv') // Assuming the VARIABLES file is named 'VARIABLES.csv'

    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      const executeCommand = this.#executeXml2st(['--generate-debug', generatedSTFilePath, generatedVARIABLESFilePath])

      let stderrData = ''

      // INFO: We use the xml2st command to generate debug files.
      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })

      executeCommand.on('close', (code) => {
        if (code === 0) {
          handleOutputData(`Debug files generated at: ${sourceTargetFolderPath}`, 'info')
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`xml2st process exited with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  async prepareIecDebugSources(sourceTargetFolderPath: string, projectData: ProjectState['data']) {
    const prepared = prepareProjectForIecDebug(projectData)
    await Promise.all(
      prepared.sourceFiles.map((sourceFile) =>
        writeFile(join(sourceTargetFolderPath, sourceFile.fileName), sourceFile.content, 'utf8'),
      ),
    )
    return prepared.projectData
  }

  async removeIecDebugMetadata(sourceTargetFolderPath: string) {
    // Build folders are intentionally reused.  A metadata file left behind by a
    // previous debugger build must never enable the instrumented runtime in a
    // subsequent production build.
    await rm(join(sourceTargetFolderPath, IEC_DEBUG_METADATA_FILE), { force: true })
  }

  async finalizeIecDebugArtifacts(sourceTargetFolderPath: string, projectData: ProjectState['data']) {
    const metadataPath = join(sourceTargetFolderPath, IEC_DEBUG_METADATA_FILE)
    const variablesPath = join(sourceTargetFolderPath, 'VARIABLES.csv')
    const debugSourcePath = join(sourceTargetFolderPath, 'debug.c')
    const programStPath = join(sourceTargetFolderPath, 'program.st')
    const sourceMapPath = join(sourceTargetFolderPath, XML2ST_SOURCE_MAP_FILE)
    const projectXmlPath = join(sourceTargetFolderPath, 'plc.xml')
    const [metadataJson, variablesCsv, debugSource, programSt, sourceMapJson, projectXml] = await Promise.all([
      readFile(metadataPath, 'utf8'),
      readFile(variablesPath, 'utf8'),
      readFile(debugSourcePath, 'utf8'),
      readFile(programStPath, 'utf8'),
      readFile(sourceMapPath, 'utf8'),
      readFile(projectXmlPath, 'utf8'),
    ])
    if (debugSource.includes(IEC_DEBUG_VARIABLE_ADAPTER_MARKER)) {
      throw new Error('IEC debug variable adapter was generated more than once')
    }
    const parsedMetadata = JSON.parse(metadataJson) as {
      pous: Array<{ id: number; key: string; name: string; kind: string }>
    }
    const instances = parseIecDebugInstances(variablesCsv, parsedMetadata.pous)
    const variables = bindIecDebugVariablesToInstances(parseIecDebugVariables(variablesCsv, debugSource), instances)
    const sourceMap = parseXml2stSourceMap(sourceMapJson, projectXml, programSt)
    const graphicalBindings = buildGraphicalDebugBindings(
      projectData,
      JSON.parse(metadataJson) as Parameters<typeof buildGraphicalDebugBindings>[1],
      sourceMap,
    )
    const digest = (value: string) => createHash('sha256').update(value).digest('hex')
    const sourceIdentity = {
      schema_version: 1 as const,
      project_sha256: sourceMap.project_sha256,
      st_sha256: sourceMap.st_sha256,
      source_map_sha256: digest(sourceMapJson),
      matiec_debug_sha256: digest(metadataJson),
    }
    await Promise.all([
      writeFile(
        metadataPath,
        enrichIecDebugMetadata(metadataJson, variables, instances, graphicalBindings, sourceIdentity),
        'utf8',
      ),
      writeFile(debugSourcePath, `${debugSource}${renderIecDebugVariableAdapter(variables, instances)}`, 'utf8'),
    ])
  }

  async handleGenerateGlueVars(
    sourceTargetFolderPath: string,
    handleOutputData: (chunk: Buffer | string, logLevel?: 'info' | 'error') => void,
  ) {
    const generatedLocatedVariablesFilePath = join(sourceTargetFolderPath, 'LOCATED_VARIABLES.h')

    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      const executeCommand = this.#executeXml2st(['--generate-gluevars', generatedLocatedVariablesFilePath])

      let stderrData = ''

      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })

      executeCommand.on('close', (code) => {
        if (code === 0) {
          handleOutputData(`Glue vars generated at: ${sourceTargetFolderPath}`, 'info')
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`xml2st process exited with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  // TODO: This method is used to update the index of the Arduino core.
  // We should validate if this is necessary and if it works correctly.
  async handleCoreUpdateIndex(handleOutputData: HandleOutputDataCallback) {
    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      let binaryPath = this.arduinoCliBinaryPath
      const [flag, configFilePath] = this.arduinoCliBaseParameters

      if (CompilerModule.HOST_PLATFORM === 'win32') {
        // INFO: On Windows, we need to add the .exe extension to the binary path.
        binaryPath += '.exe'
      }
      const executeCommand = spawn(binaryPath, ['core', 'update-index', flag, configFilePath])

      let stderrData = ''

      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })
      executeCommand.on('close', (code) => {
        if (code === 0) {
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`Arduino CLI process exited with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  async handleCoreInstallation(
    boardCore: string | null,
    handleOutputData: (chunk: Buffer | string, logLevel?: 'info' | 'error') => void,
  ) {
    if (boardCore === null) return

    const isCoreInstalled = Object.keys(await this.getArduinoInstalledCores()).some((core) => core === boardCore)
    if (isCoreInstalled) {
      handleOutputData(`Core ${boardCore} is already installed.`, 'info')
      return
    }

    let binaryPath = this.arduinoCliBinaryPath

    if (CompilerModule.HOST_PLATFORM === 'win32') {
      // INFO: On Windows, we need to add the .exe extension to the binary path.
      binaryPath += '.exe'
    }
    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      const executeCommand = spawn(binaryPath, ['core', 'install', boardCore, ...this.arduinoCliBaseParameters])

      let stderrData = ''

      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })
      executeCommand.on('close', (code) => {
        if (code === 0) {
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`Arduino CLI process exited with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  // Handle library installation
  // In the future, this method will be responsible for installing any missing libraries.
  // This should receive a list of libraries to install.
  async handleLibraryInstallation(handleOutputData: HandleOutputDataCallback) {
    // 1. Check what are the required libraries for the project - This will be the global libraries and the extra libraries that comes from the hals.json file.
    // This will be filled later, for now is just a placeholder.
    const extraLibraries: string[] = ['P1AM'] // We provide this value just for testing purposes.
    const requiredLibraries = Array.from(new Set([...CompilerModule.GLOBAL_LIBRARIES, ...extraLibraries]))

    // 2. Check if all required libraries are already installed
    const installedLibraries = await this.getArduinoInstalledLibraries()
    const missingLibraries = requiredLibraries.filter((lib) => !installedLibraries.includes(lib))

    if (missingLibraries.length === 0) {
      handleOutputData(`All required libraries are already installed.`, 'info')
      return
    }

    let binaryPath = this.arduinoCliBinaryPath
    if (CompilerModule.HOST_PLATFORM === 'win32') {
      // INFO: On Windows, we need to add the .exe extension to the binary path.
      binaryPath += '.exe'
    }

    // 3. If not installed, run the installation command
    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      const executeCommand = spawn(binaryPath, [
        'lib',
        'install',
        ...missingLibraries,
        ...this.arduinoCliBaseParameters,
      ])

      let stderrData = ''

      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })
      executeCommand.on('close', (code) => {
        if (code === 0) {
          handleOutputData(`All libraries installed!`, 'info')
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`Arduino CLI process exited with code ${code}\n${stderrData}`))
        }
      })
    })
    // 4. Update the library index
  }

  // TODO: This method is used to update the index of the Arduino libraries.
  // We should validate if this is necessary and if it works correctly.
  async handleLibraryUpdateIndex(handleOutputData: HandleOutputDataCallback) {
    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      let binaryPath = this.arduinoCliBinaryPath
      const [flag, configFilePath] = this.arduinoCliBaseParameters

      if (CompilerModule.HOST_PLATFORM === 'win32') {
        // INFO: On Windows, we need to add the .exe extension to the binary path.
        binaryPath += '.exe'
      }
      const executeCommand = spawn(binaryPath, ['lib', 'update-index', flag, configFilePath])

      let stderrData = ''

      executeCommand.stdout?.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      executeCommand.stderr?.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })
      executeCommand.on('close', (code) => {
        if (code === 0) {
          resolve({
            success: true,
          })
        } else {
          reject(new Error(`Arduino CLI process exited with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  // async handleGenerateDefinitionsFile({
  //   projectPath,
  //   buildMD5Hash,
  //   boardTarget,
  //   _handleOutputData,
  // }: {
  //   projectPath: string
  //   boardTarget: string
  //   buildMD5Hash: string
  //   _handleOutputData: HandleOutputDataCallback
  // }) {
  //   let DEFINES_CONTENT: string = ''

  //   // === Directories and files paths ===
  //   const devicesDirectoryPath = join(projectPath, 'devices')
  //   const devicesConfigurationFilePath = join(devicesDirectoryPath, 'configuration.json')
  //   const devicesPinMappingFilePath = join(devicesDirectoryPath, 'pin-mapping.json')

  //   const buildTargetDirectoryPath = join(projectPath, 'build', boardTarget)

  //   const stProgramFilePath = join(buildTargetDirectoryPath, 'src', 'program.st')

  //   const definitionsFilePath = join(buildTargetDirectoryPath, 'examples', 'Baremetal', 'defines.h')

  //   // === Files contents that we need ===
  //   const halsFileContent = await CompilerModule.readJSONFile<HalsFile>(this.halsFilePath)
  //   const {
  //     communicationConfiguration: { modbusRTU, modbusTCP, communicationPreferences },
  //   } = await CompilerModule.readJSONFile<DeviceConfiguration>(devicesConfigurationFilePath)
  //   const devicePinMapping = await CompilerModule.readJSONFile<DevicePin[]>(devicesPinMappingFilePath)
  //   const stProgramFileContent = await readFile(stProgramFilePath, 'utf-8')

  //   // We extract the board entry from the hals file content to validate if it has the define property.
  //   const boardEntry = halsFileContent[boardTarget]

  //   // ===== Defines.h content generation =====

  //   // 1. We need to verify if the board entry in the hals.json file has the define property.
  //   if (boardEntry && boardEntry.define) {
  //     // 1.2. If it has the defines property, we will write a header and iterate over the defines to create the content for the defines.h file.
  //     DEFINES_CONTENT = '// Board defines\n'
  //     if (Array.isArray(boardEntry.define)) {
  //       // 1.3. If the defines property is an array, we will iterate over it and add each define to the content.
  //       boardEntry.define.forEach((define) => {
  //         DEFINES_CONTENT += `#define ${define}\n`
  //       })
  //     } else if (typeof boardEntry.define === 'string') {
  //       // 1.4. If the defines property is a string, we will add it directly to the content.
  //       DEFINES_CONTENT += `#define ${boardEntry.define}\n`
  //     }
  //   }

  //   // 2. If the board entry does not have the define property, we will just write a double line break to the file.
  //   DEFINES_CONTENT += '\n\n'

  //   // 3. Now we write the information for the defines.h file based on the device configuration and other preferences.

  //   /**
  //    * TODOS
  //    * 3. In the device configuration we need to verify why the values that should be null are being set to empty strings.
  //    * 4. We need to ensure that the pins are correctly sorted according to their address.
  //    */

  //   // 3.1. Program MD5
  //   DEFINES_CONTENT += '//Program MD5\n'
  //   DEFINES_CONTENT += `#define PROGRAM_MD5 "${buildMD5Hash}"`
  //   DEFINES_CONTENT += `\n\n`

  //   // 3.2. Device Configuration
  //   DEFINES_CONTENT += '//Comms Configuration\n'
  //   DEFINES_CONTENT += `#define MBSERIAL_IFACE ${modbusRTU.rtuInterface}\n`
  //   DEFINES_CONTENT += `#define MBSERIAL_BAUD ${modbusRTU.rtuBaudRate}\n`
  //   if (modbusRTU.rtuSlaveId !== null) DEFINES_CONTENT += `#define MBSERIAL_SLAVE ${modbusRTU.rtuSlaveId}\n`
  //   if (modbusRTU.rtuRS485ENPin !== null) DEFINES_CONTENT += `#define MBSERIAL_TXPIN ${modbusRTU.rtuRS485ENPin}\n`
  //   if (modbusTCP.tcpMacAddress !== null)
  //     DEFINES_CONTENT += `#define MBTCP_MAC ${FormatMacAddress(modbusTCP.tcpMacAddress)}\n`
  //   // OBS: This is giving us an empty string and this is being printed as a space
  //   if (modbusTCP.tcpStaticHostConfiguration.ipAddress !== null)
  //     DEFINES_CONTENT += `#define MBTCP_IP ${modbusTCP.tcpStaticHostConfiguration.ipAddress.replaceAll('.', ',')}\n`
  //   if (modbusTCP.tcpStaticHostConfiguration.dns !== null)
  //     DEFINES_CONTENT += `#define MBTCP_DNS ${modbusTCP.tcpStaticHostConfiguration.dns.replaceAll('.', ',')}\n`
  //   if (modbusTCP.tcpStaticHostConfiguration.gateway !== null)
  //     DEFINES_CONTENT += `#define MBTCP_GATEWAY ${modbusTCP.tcpStaticHostConfiguration.gateway.replaceAll('.', ',')}\n`
  //   if (modbusTCP.tcpStaticHostConfiguration.subnet !== null)
  //     DEFINES_CONTENT += `#define MBTCP_SUBNET ${modbusTCP.tcpStaticHostConfiguration.subnet.replaceAll('.', ',')}\n`

  //   if (communicationPreferences.enabledRTU) {
  //     DEFINES_CONTENT += '#define MBSERIAL\n'
  //     DEFINES_CONTENT += '#define MODBUS_ENABLED\n'
  //   }

  //   if (communicationPreferences.enabledTCP) {
  //     DEFINES_CONTENT += '#define MBTCP\n'
  //     DEFINES_CONTENT += '#define MODBUS_ENABLED\n'
  //     if (modbusTCP.tcpInterface === 'Wi-Fi') {
  //       if (modbusTCP.tcpWifiSSID !== null) {
  //         DEFINES_CONTENT += `#define MBTCP_SSID "${modbusTCP.tcpWifiSSID}"\n`
  //       }
  //       if (modbusTCP.tcpWifiPassword !== null) {
  //         DEFINES_CONTENT += `#define MBTCP_PWD "${modbusTCP.tcpWifiPassword}"\n`
  //       }
  //       DEFINES_CONTENT += '#define MBTCP_WIFI\n'
  //     } else {
  //       DEFINES_CONTENT += '#define MBTCP_ETHERNET\n'
  //     }
  //   }

  //   DEFINES_CONTENT += `\n\n`

  //   // INFO: If null, only the define value
  //   // 3.3. IO Config defines
  //   DEFINES_CONTENT += '//IO Config\n'
  //   // INFO: This approach assumes that the pins are sorted.
  //   const digitalInputPins = devicePinMapping.filter((pin) => pin.pinType === 'digitalInput')
  //   const analogInputPins = devicePinMapping.filter((pin) => pin.pinType === 'analogInput')
  //   const digitalOutputPins = devicePinMapping.filter((pin) => pin.pinType === 'digitalOutput')
  //   const analogOutputPins = devicePinMapping.filter((pin) => pin.pinType === 'analogOutput')

  //   DEFINES_CONTENT += `#define PINMASK_DIN ${digitalInputPins.map(({ pin }) => pin).join(', ')}\n`
  //   DEFINES_CONTENT += `#define PINMASK_AIN ${analogInputPins.map(({ pin }) => pin).join(', ')}\n`
  //   DEFINES_CONTENT += `#define PINMASK_DOUT ${digitalOutputPins.map(({ pin }) => pin).join(', ')}\n`
  //   DEFINES_CONTENT += `#define PINMASK_AOUT ${analogOutputPins.map(({ pin }) => pin).join(', ')}\n`

  //   DEFINES_CONTENT += `#define NUM_DISCRETE_INPUT ${digitalInputPins.length}\n`
  //   DEFINES_CONTENT += `#define NUM_ANALOG_INPUT ${analogInputPins.length}\n`
  //   DEFINES_CONTENT += `#define NUM_DISCRETE_OUTPUT ${digitalOutputPins.length}\n`
  //   DEFINES_CONTENT += `#define NUM_ANALOG_OUTPUT ${analogOutputPins.length}\n`
  //   DEFINES_CONTENT += `\n\n`

  //   // 3.4. Arduino libraries defines
  //   DEFINES_CONTENT += '//Arduino libraries\n'
  //   if (
  //     stProgramFileContent.includes('DS18B20;') ||
  //     stProgramFileContent.includes('DS18B20_2_OUT;') ||
  //     stProgramFileContent.includes('DS18B20_3_OUT;') ||
  //     stProgramFileContent.includes('DS18B20_4_OUT;') ||
  //     stProgramFileContent.includes('DS18B20_5_OUT;')
  //   ) {
  //     DEFINES_CONTENT += '#define USE_DS18B20_BLOCK\n'
  //   }

  //   if (stProgramFileContent.includes('P1AM_INIT;')) DEFINES_CONTENT += '#define USE_P1AM_BLOCKS\n'

  //   if (stProgramFileContent.includes('CLOUD_BEGIN;')) DEFINES_CONTENT += '#define USE_CLOUD_BLOCKS\n'

  //   if (stProgramFileContent.includes('MQTT_CONNECT;') || stProgramFileContent.includes('MQTT_CONNECT_AUTH;'))
  //     DEFINES_CONTENT += '#define USE_MQTT_BLOCKS\n'

  //   if (
  //     stProgramFileContent.includes('ARDUINOCAN_CONF;') ||
  //     stProgramFileContent.includes('ARDUINOCAN_WRITE;') ||
  //     stProgramFileContent.includes('ARDUINOCAN_WRITE_WORD;') ||
  //     stProgramFileContent.includes('ARDUINOCAN_READ;')
  //   ) {
  //     DEFINES_CONTENT += '#define USE_ARDUINOCAN_BLOCK\n'
  //   }

  //   if (
  //     stProgramFileContent.includes('STM32CAN_CONF;') ||
  //     stProgramFileContent.includes('STM32CAN_WRITE;') ||
  //     stProgramFileContent.includes('STM32CAN_READ;')
  //   ) {
  //     DEFINES_CONTENT += '#define USE_STM32CAN_BLOCK\n'
  //   }

  //   if (
  //     stProgramFileContent.includes('SM_8RELAY;') ||
  //     stProgramFileContent.includes('SM_16RELAY;') ||
  //     stProgramFileContent.includes('SM_8DIN;') ||
  //     stProgramFileContent.includes('SM_16DIN;') ||
  //     stProgramFileContent.includes('SM_4REL4IN;') ||
  //     stProgramFileContent.includes('SM_INDUSTRIAL;') ||
  //     stProgramFileContent.includes('SM_RTD;') ||
  //     stProgramFileContent.includes('SM_BAS;') ||
  //     stProgramFileContent.includes('SM_HOME;') ||
  //     stProgramFileContent.includes('SM_8MOSFET;')
  //   ) {
  //     DEFINES_CONTENT += '#define USE_SM_BLOCKS\n'
  //   }

  //   // 4. Finally, we attempt to write the content to the defines.h file.
  //   try {
  //     await writeFile(definitionsFilePath, DEFINES_CONTENT, { encoding: 'utf8' })
  //     _handleOutputData(`Defines file created at: ${definitionsFilePath}`, 'info')
  //   } catch (_error) {
  //     _handleOutputData('Error writing defines.h file', 'error')
  //   }
  // }

  async handleGenerateDefinitionsFile({
    projectPath,
    buildMD5Hash,
    boardTarget,
    _handleOutputData,
  }: {
    projectPath: string
    boardTarget: string
    buildMD5Hash: string
    _handleOutputData: HandleOutputDataCallback
  }) {
    let DEFINES_CONTENT: string = ''

    // === Directories and files paths ===
    // Pfad zum Build-Ordner des Zielboards
    const buildTargetDirectoryPath = join(projectPath, 'build', boardTarget)

    // ÄNDERUNG: Zielpfad ist nun direkt im 'src' Ordner, nicht mehr in 'examples/Baremetal'
    const definitionsFilePath = join(buildTargetDirectoryPath, 'src', 'defines.h')

    // === Defines.h content generation ===

    // Wir schreiben nur noch den MD5 Hash
    DEFINES_CONTENT += '//Program MD5\n'
    DEFINES_CONTENT += `#define PROGRAM_MD5 "${buildMD5Hash}"`
    DEFINES_CONTENT += `\n`

    // === File Writing ===
    try {
      // Datei schreiben
      await writeFile(definitionsFilePath, DEFINES_CONTENT, { encoding: 'utf8' })

      _handleOutputData(`Defines file created at: ${definitionsFilePath}`, 'info')
    } catch (_error) {
      _handleOutputData('Error writing defines.h file', 'error')
    }
  }

  async handlePatchGeneratedFiles(compilationPath: string, handleOutputData: HandleOutputDataCallback) {
    const pousCFilePath = join(compilationPath, 'src', 'POUS.c')
    const res0FilePath = join(compilationPath, 'src', 'Res0.c')

    const pousCContent = await readFile(pousCFilePath, { encoding: 'utf8' })
    const patchedPousCContent = `#include "POUS.h"\n#include "Config0.h"\n\n${pousCContent}`
    await writeFile(pousCFilePath, patchedPousCContent, { encoding: 'utf8' })

    const res0FileContent = await readFile(res0FilePath, { encoding: 'utf8' })

    const patchedRes0FileContent = res0FileContent.replaceAll('#include "POUS.c"', '#include "POUS.h"\n')

    await writeFile(res0FilePath, patchedRes0FileContent, { encoding: 'utf8' })
    handleOutputData('Required files patched', 'info')
  }

  async handleGenerateArduinoCppFile(projectPath: string, boardTarget: string) {
    let result: MethodsResult<string> = { success: false }

    const halsFileContent = await CompilerModule.readJSONFile<HalsFile>(this.halsFilePath)

    const boardSourceFile = halsFileContent[boardTarget]['source']

    const boardSourceFilePath = join(this.sourceDirectoryPath, 'hal', boardSourceFile)
    const arduinoCppFilePath = join(projectPath, 'build', boardTarget, 'src', 'arduino.cpp')

    try {
      await cp(boardSourceFilePath, arduinoCppFilePath, { recursive: true })
      result = { success: true, data: arduinoCppFilePath }
    } catch (error) {
      throw new Error(`Error copying Arduino source file: ${(error as Error).message}`)
    }
    return result
  }

  async handleGenerateCBlocksHeader(
    projectData: ProjectState['data'] & { originalCppPous?: CppPouDataCode[] },
    sourceTargetFolderPath: string,
    handleOutputData: HandleOutputDataCallback,
  ) {
    const originalCppPous = projectData.originalCppPous || []

    if (originalCppPous.length === 0) {
      handleOutputData('No C/C++ blocks found, skipping c_blocks.h generation', 'info')
      return
    }

    const cppPous = originalCppPous.map((pou) => ({
      name: pou.name,
      variables: pou.variables,
    })) as CppPouDataHeader[]

    const headerContent = generateCBlocksHeader(cppPous)
    const headerFilePath = join(sourceTargetFolderPath, 'c_blocks.h')

    try {
      await writeFile(headerFilePath, headerContent, { encoding: 'utf8' })
      handleOutputData(`C blocks header file populated at: ${headerFilePath}`, 'info')
    } catch (error) {
      throw new Error(`Error writing c_blocks.h file: ${(error as Error).message}`)
    }
  }

  async handleGenerateCBlocksCode(
    projectData: ProjectState['data'] & { originalCppPous?: CppPouDataCode[] },
    compilationPath: string,
    boardRuntime: string,
    handleOutputData: HandleOutputDataCallback,
  ) {
    const originalCppPous = projectData.originalCppPous || []

    if (isEurosonicCompiler(boardRuntime)) {
      await writeEurosonicCppFiles(join(compilationPath, 'src'), originalCppPous)
      handleOutputData(`Generated ${originalCppPous.length} Eurosonic C++ translation unit(s).`, 'info')
      return
    }

    if (originalCppPous.length === 0) {
      handleOutputData('No C/C++ blocks found, skipping c_blocks_code.cpp generation', 'info')
      return
    }

    const cppPous = originalCppPous
    const codeContent = generateCBlocksCode(cppPous)

    const codeFilePath =
      boardRuntime === 'openplc-compiler'
        ? join(compilationPath, 'src', 'c_blocks_code.cpp')
        : join(compilationPath, 'examples', 'Baremetal', 'c_blocks_code.cpp')

    try {
      const existingContent = await readFile(codeFilePath, { encoding: 'utf8' })
      const updatedContent = existingContent + '\n' + codeContent
      await writeFile(codeFilePath, updatedContent, { encoding: 'utf8' })
      handleOutputData(`C blocks code file populated at: ${codeFilePath}`, 'info')
    } catch (error) {
      throw new Error(`Error writing c_blocks_code.cpp file: ${(error as Error).message}`)
    }
  }

  async handleCompileArduinoProgram({
    boardHalsContent,
    compilationPath,
    handleOutputData,
  }: CompileArduinoProgramArgs) {
    const baremetalPath = join(compilationPath, 'examples', 'Baremetal')

    let buildProjectFlags = ['compile', '-v']

    if (boardHalsContent['c_flags']) {
      buildProjectFlags = [
        ...buildProjectFlags,
        '--build-property',
        `compiler.c.extra_flags=${boardHalsContent['c_flags'].map((f) => f).join(' ')}`,
      ]
    }

    if (boardHalsContent['cxx_flags']) {
      buildProjectFlags = [
        ...buildProjectFlags,
        '--build-property',
        `compiler.cpp.extra_flags=${boardHalsContent['cxx_flags'].map((f) => f).join(' ')}`,
      ]
    }

    buildProjectFlags = [
      ...buildProjectFlags,
      '--library',
      `${join(compilationPath, 'src')}`, // Basic libraries
      '--library',
      `${join(compilationPath, 'src', 'lib')}`, // Arduino libraries
      '--export-binaries', // Export binaries
      '-b',
      boardHalsContent['platform'], // Board target
      join(baremetalPath, 'Baremetal.ino'), // Arduino .ino file
      ...this.arduinoCliBaseParameters, // Base parameters
    ]

    return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
      const child = this.#executeArduinoCliCommand(buildProjectFlags)
      let stderrData = ''
      child.stdout.on('data', (data: Buffer) => {
        handleOutputData(data)
      })
      child.stderr.on('data', (data: Buffer) => {
        stderrData += data.toString()
      })
      child.on('close', (code) => {
        if (code === 0) {
          resolve({ success: true })
        } else {
          reject(new Error(`Compilation failed with code ${code}\n${stderrData}`))
        }
      })
    })
  }

  // async handleUploadProgram({
  //   projectPath,
  //   arduinoPlatform,
  //   compilationPath,
  //   handleOutputData,
  // }: {
  //   projectPath: string
  //   arduinoPlatform: string
  //   compilationPath: string
  //   handleOutputData: HandleOutputDataCallback
  // }) {
  //   const devicesDirectoryPath = join(projectPath, 'devices')
  //   const devicesConfigurationFilePath = join(devicesDirectoryPath, 'configuration.json')
  //   const { communicationPort: port } =
  //     await CompilerModule.readJSONFile<DeviceConfiguration>(devicesConfigurationFilePath)
  //   const baremetalPath = join(compilationPath, 'examples', 'Baremetal')

  //   if (!port) {
  //     handleOutputData('No communication port specified', 'error')
  //     return
  //   }

  //   return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {
  //     const child = this.#executeArduinoCliCommand([
  //       'upload',
  //       '--port',
  //       port,
  //       '--fqbn',
  //       arduinoPlatform,
  //       baremetalPath,
  //       ...this.arduinoCliBaseParameters,
  //     ])

  //     let stderrData = ''

  //     child.stdout.on('data', (data: Buffer) => {
  //       handleOutputData(data)
  //     })
  //     child.stderr.on('data', (data: Buffer) => {
  //       stderrData += data.toString()
  //     })
  //     child.on('close', (code) => {
  //       if (code === 0) {
  //         resolve({
  //           success: true,
  //         })
  //       } else {
  //         reject(new Error(`Upload failed with code ${code}\n${stderrData}`))
  //       }
  //     })
  //   })
  // }

  // STN: UPDATED STEP 11 (RAW Binary Upload)
  // async handleUploadProgram({
  //   projectPath,
  //   arduinoPlatform,
  //   compilationPath,
  //   handleOutputData,
  //   runtimeIpAddress,
  // }: {
  //   projectPath: string
  //   arduinoPlatform: string
  //   compilationPath: string
  //   handleOutputData: HandleOutputDataCallback
  //   runtimeIpAddress?: string | null
  //   runtimeJwtToken?: string | null // Wird hier scheinbar nicht benötigt laut C-Code
  // }) {
  //   // Pfad zur Binary Datei
  //   const binaryPath = join(compilationPath, 'build', 'output', 'OPEN_PLC.bin')

  //   if (!runtimeIpAddress) {
  //     handleOutputData('No IP address provided for HTTP upload.', 'error')
  //     return
  //   }

  //   handleOutputData(`Reading binary from: ${binaryPath}`, 'info')

  //   let fileBuffer: Buffer
  //   try {
  //     fileBuffer = await readFile(binaryPath)
  //   } catch (error) {
  //     handleOutputData(`Failed to read binary file: ${(error as Error).message}`, 'error')
  //     return
  //   }

  //   handleOutputData(`Starting upload to ${runtimeIpAddress}/upload.cgi (${fileBuffer.length} bytes)...`, 'info')

  //   return new Promise<MethodsResult<string | Buffer>>((resolve, reject) => {

  //     const options = {
  //       hostname: runtimeIpAddress,
  //       port: 80,
  //       path: '/upload.cgi',
  //       method: 'POST',
  //       headers: {
  //         'Content-Type': 'application/octet-stream',
  //         'Content-Length': fileBuffer.length,
  //         'Connection': 'close'
  //       },
  //     }

  //     // STN: DEBUG LOGGING ADDED
  //     const req = require('node:http').request(options, (res: IncomingMessage) => {
  //       let responseData = ''

  //       res.on('data', (chunk) => {
  //         responseData += chunk
  //       })

  //       res.on('end', () => {
  //         // DEBUG: Wir geben ALLES aus, was das Board antwortet
  //         handleOutputData(`[DEBUG] Server Status Code: ${res.statusCode}`, 'info')
  //         handleOutputData(`[DEBUG] Server Response Body: "${responseData}"`, 'info')

  //         if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
  //           // Prüfung: Hat der Server Erfolg gemeldet?
  //           if (responseData.includes("uploaddone") || responseData.includes("Success")) {
  //                handleOutputData('Upload successful! Board is flashing...', 'info')
  //                resolve({ success: true })
  //           } else if (responseData.includes("uploaderror")) {
  //                handleOutputData('Board reported an upload error (Check Magic Number/CRC).', 'error')
  //                reject(new Error('Board rejected the file.'))
  //           } else {
  //                // Hier landen wir aktuell. Jetzt sehen wir durch das Log oben aber WARUM.
  //                handleOutputData('Warning: Upload finished with HTTP 200, but no success confirmation received.', 'info')
  //                resolve({ success: true })
  //           }
  //         } else {
  //           const errorMsg = `Upload HTTP error: ${res.statusCode} - Body: ${responseData}`
  //           handleOutputData(errorMsg, 'error')
  //           reject(new Error(errorMsg))
  //         }
  //       })
  //     })

  //     req.on('error', (e: Error) => {
  //       const errorMsg = `Upload connection failed: ${e.message}`
  //       handleOutputData(errorMsg, 'error')
  //       reject(new Error(errorMsg))
  //     })

  //     // Hier schreiben wir die rohen Bytes direkt in den Stream
  //     req.write(fileBuffer)
  //     req.end()
  //   })
  // }

  // STN: UPDATED STEP 11 (Native Node.js TFTP Upload + HTTP Run-Mode Control)
  async handleUploadProgram({
    projectPath,
    boardTarget,
    arduinoPlatform,
    compilationPath,
    handleOutputData,
    runtimeIpAddress,
  }: {
    projectPath: string
    boardTarget: string
    arduinoPlatform: string
    compilationPath: string
    handleOutputData: HandleOutputDataCallback
    runtimeIpAddress?: string | null
    runtimeJwtToken?: string | null
  }) {
    if (!compilationPath) {
      handleOutputData('Error: compilationPath is missing.', 'error')
      return
    }

    const binaryPath = path.join(compilationPath, 'build', 'output', 'OPEN_PLC.bin')

    if (!runtimeIpAddress) {
      handleOutputData('No IP address provided for TFTP upload.', 'error')
      return
    }

    handleOutputData(`Reading binary from: ${binaryPath}`, 'info')

    const remoteName = path.basename(binaryPath)

    try {
      // Validate before MODE_SAFEOP so an invalid or oversized binary cannot
      // alter the state of the running PLC application.
      const binarySize = await this.validateBinaryForBoard(boardTarget, binaryPath, handleOutputData)
      const expectedMd5 = getEurosonicProgramMd5(await readFile(binaryPath))

      // ==========================================
      // SCHRITT 1: PLC THREAD STOPPEN
      // ==========================================
      handleOutputData('Stopping PLC thread on board (MODE_SAFEOP)...', 'info')
      await requestEurosonicControl(runtimeIpAddress, 'plcstop', CompilerModule.TFTP_REQUEST_TIMEOUT_MS)
      await new Promise((resolve) => setTimeout(resolve, 500))

      // ==========================================
      // SCHRITT 2: TFTP UPLOAD (Dein funktionierender Code)
      // ==========================================
      handleOutputData(`Starting TFTP upload to ${runtimeIpAddress}:69...`, 'info')

      // Keep an explicit handle to both streams so a stalled UDP transfer can be
      // terminated. The tftp package timeout applies to individual retries, but
      // must not be allowed to hold the compiler MessagePort open indefinitely.
      await new Promise<void>((resolve, reject) => {
        const client = tftp.createClient({
          host: runtimeIpAddress,
          port: 69,
          retries: 3,
          timeout: CompilerModule.TFTP_REQUEST_TIMEOUT_MS,
        })
        const readStream = createReadStream(binaryPath)
        let settled = false

        const complete = (error?: Error) => {
          if (settled) return
          settled = true
          clearTimeout(uploadTimeout)
          if (error) reject(error)
          else resolve()
        }

        const putStream = client.createPutStream(remoteName, { size: binarySize })

        const completeUpload = () => {
          if (settled) return
          handleOutputData('TFTP Upload successful!', 'info')
          complete()
        }

        const uploadTimeout = setTimeout(() => {
          const timeoutSeconds = CompilerModule.TFTP_UPLOAD_TIMEOUT_MS / 1000
          const timeoutError = new Error(`TFTP upload timed out after ${timeoutSeconds} seconds`)
          readStream.unpipe(putStream)
          readStream.destroy()
          putStream.abort(timeoutError)
          complete(timeoutError)
        }, CompilerModule.TFTP_UPLOAD_TIMEOUT_MS)

        readStream.once('error', (error) => {
          putStream.abort(error)
          complete(error)
        })
        putStream.once('error', (error: Error) => complete(error))
        putStream.once('abort', () => complete(new Error('TFTP upload was aborted')))
        putStream.once('finish', completeUpload)
        putStream.once('close', () => {
          // tftp@0.1.2 closes its UDP socket after the final ACK, but with current
          // Node.js versions the manually emitted close event can suppress the
          // Writable stream's finish event. Error and abort are emitted directly
          // after close, so defer the success decision until those events had a
          // chance to settle the transfer first.
          setImmediate(completeUpload)
        })

        readStream.pipe(putStream)
      })

      // ==========================================
      // SCHRITT 3: PLC THREAD STARTEN
      // ==========================================
      handleOutputData('Starting PLC thread with new program (MODE_OP)...', 'info')
      await requestEurosonicControl(runtimeIpAddress, 'plcstart', CompilerModule.TFTP_REQUEST_TIMEOUT_MS)
      handleOutputData('Verifying target program identity...', 'info')
      await verifyEurosonicActivation(runtimeIpAddress, expectedMd5)

      handleOutputData('Update sequence completed successfully!', 'info')
      return { success: true }
    } catch (e) {
      // Fängt Fehler aus dem TFTP-Upload oder generelle Exceptions ab
      const errorMsg = `Upload sequence failed: ${(e as Error).message}`
      handleOutputData(errorMsg, 'error')
      const diagnostic = await readEurosonicDiagnostic(runtimeIpAddress)
      if (diagnostic) handleOutputData(diagnostic, 'error')
      throw new Error(errorMsg)
    }
  }

  // !! Deprecated: This method is a outdated implementation and should be removed.

  async createXmlFile(
    pathToUserProject: string,
    dataToCreateXml: ProjectState['data'],
    parseTo: 'old-editor' | 'codesys',
  ): Promise<{ success: boolean; message: string }> {
    const { filePath } = await dialog.showSaveDialog({
      title: 'Export Project',
      defaultPath: join(pathToUserProject, 'plc.xml'),
      buttonLabel: 'Save',
      filters: [{ name: 'XML Files', extensions: ['xml'] }],
    })

    if (!filePath) {
      return { success: false, message: 'User canceled the save dialog' }
    }

    const { data: projectDataAsString, message } = XmlGenerator(dataToCreateXml, parseTo)
    if (!projectDataAsString) {
      return { success: false, message: message }
    }

    const result = CreateXMLFile(filePath, projectDataAsString, 'plc')
    try {
      await writeFile(filePath, projectDataAsString)
      console.log('File written to:', filePath)
    } catch (err) {
      console.error('Error writing file:', err)
    }

    return {
      success: result.success,
      message: result.success ? ` XML file created at ${filePath}` : 'Failed to create XML file',
    }
  }

  // ++ ========================= Compiler builder ============================ ++

  async compressSourceFolder(sourceFolderPath: string): Promise<Buffer> {
    const zip = new JSZip()

    async function addFilesToZip(currentPath: string, zipFolder: JSZip, relativePath: string = ''): Promise<void> {
      const entries = await fs.readdir(currentPath, { withFileTypes: true })

      for (const entry of entries) {
        const fullPath = path.join(currentPath, entry.name)
        const zipPath = relativePath ? path.join(relativePath, entry.name) : entry.name

        if (entry.isDirectory()) {
          await addFilesToZip(fullPath, zipFolder, zipPath)
        } else {
          const fileContent = await fs.readFile(fullPath)
          zipFolder.file(zipPath, fileContent as any)
        }
      }
    }

    await addFilesToZip(sourceFolderPath, zip)

    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' })
    return zipBuffer
  }

  async embedCBlocksInProgramSt(
    sourceTargetFolderPath: string,
    handleOutputData: HandleOutputDataCallback,
  ): Promise<void> {
    const programStPath = join(sourceTargetFolderPath, 'program.st')
    const cBlocksHeaderPath = join(sourceTargetFolderPath, 'c_blocks.h')
    const cBlocksCodePath = join(sourceTargetFolderPath, 'c_blocks_code.cpp')

    try {
      let programStContent = await readFile(programStPath, 'utf8')

      try {
        await fs.access(cBlocksHeaderPath)
        const headerContent = await readFile(cBlocksHeaderPath, 'utf8')
        const headerLines = headerContent.split('\n')
        const embeddedHeader = headerLines.map((line) => `(*FILE:c_blocks.h ${line} *)`).join('\n')
        programStContent += '\n' + embeddedHeader

        handleOutputData('Embedded c_blocks.h into program.st for Runtime v3', 'info')
      } catch {
        handleOutputData('c_blocks.h not found, skipping embedding', 'info')
      }

      try {
        await fs.access(cBlocksCodePath)
        const codeContent = await readFile(cBlocksCodePath, 'utf8')
        const codeLines = codeContent.split('\n')
        const embeddedCode = codeLines.map((line) => `(*FILE:c_blocks_code.cpp ${line} *)`).join('\n')
        programStContent += '\n' + embeddedCode

        handleOutputData('Embedded c_blocks_code.cpp into program.st for Runtime v3', 'info')
      } catch {
        handleOutputData('c_blocks_code.cpp not found, skipping embedding', 'info')
      }

      await writeFile(programStPath, programStContent, 'utf8')
    } catch (error) {
      throw new Error(`Error embedding C blocks in program.st: ${(error as Error).message}`)
    }
  }

  /**
   * This will be the main entry point for the compiler module.
   * It will handle all the compilation process, will orchestrate the various steps involved in compiling a program.
   */
  // Work in progress - we should specify the arguments and the return type correctly.
  // async compileProgram(
  //   args: Array<string | null | ProjectState['data']>,
  //   _mainProcessPort: MessagePortMain,
  //   mainProcessBridge: {
  //     makeRuntimeApiRequest: <T = void>(
  //       ipAddress: string,
  //       jwtToken: string,
  //       endpoint: string,
  //       responseParser?: (data: string) => T,
  //     ) => Promise<{ success: true; data?: T } | { success: false; error: string }>
  //   },
  // ): Promise<void> {
  //   // Start the main process port to communicate with the renderer process.
  //   // INFO: This is necessary to send messages back to the renderer process.
  //   _mainProcessPort.start()

  //   _mainProcessPort.postMessage({ logLevel: 'info', message: 'Starting compilation process...' })
  //   // INFO: We assume the first argument is the project path,
  //   // INFO: the second argument is the board target, and the third argument is the project data.
  //   const [projectPath, boardTarget, boardCore, compileOnly, projectData, runtimeIpAddress, runtimeJwtToken] = args as [
  //     string,
  //     string,
  //     string | null,
  //     boolean,
  //     ProjectState['data'],
  //     string | null,
  //     string | null,
  //   ]

  //   const boardRuntime = await this.#getBoardRuntime(boardTarget) // Get the board runtime from the hals.json file

  //   const halsContent = await CompilerModule.readJSONFile<HalsFile>(this.halsFilePath)

  //   const normalizedProjectPath = projectPath.replace('project.json', '')

  //   const compilationPath = join(normalizedProjectPath, 'build', boardTarget) // Assuming the build folder is named 'build'

  //   const sourceTargetFolderPath = join(compilationPath, 'src') // Assuming the source folder is named 'src'

  //   let buildMD5Hash: string | null = null

  //   // --- Print basic information ---
  //   _mainProcessPort.postMessage({
  //     logLevel: 'info',
  //     message: `Compiling program for project: ${projectPath} and board target: ${boardTarget}`,
  //   })
  //   _mainProcessPort.postMessage({
  //     logLevel: 'warning',
  //     message: 'Host Hardware Info:',
  //   })
  //   _mainProcessPort.postMessage({
  //     message: this.getHostHardwareInfo(),
  //   })

  //   // --- Check tools availability ---
  //   _mainProcessPort.postMessage({ logLevel: 'info', message: 'Checking tools availability...' })

  //   try {
  //     const [arduinoCliCheckResult, iec2cCheckResult] = await Promise.all([
  //       this.checkArduinoCliAvailability(),
  //       this.checkIec2cAvailability(),
  //     ])
  //     _mainProcessPort.postMessage({
  //       message: `Arduino CLI available at version ${arduinoCliCheckResult.data}\nIEC2C available at version ${iec2cCheckResult.data}`,
  //     })
  //   } catch (_error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
  //       message: `${_error}\nStopping compilation process.`,
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 1: Create basic directories
  //   try {
  //     await this.createBasicDirectories(normalizedProjectPath, boardTarget)
  //     _mainProcessPort.postMessage({
  //       logLevel: 'info',
  //       message: 'Directories for compilation source files created.',
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
  //       message: `${error}\nStopping compilation process.`,
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 2: Generate XML from JSON
  //   let generateXMLResult: MethodsResult<{ xmlPath: string; xmlContent: string }> = { success: false }
  //   try {
  //     generateXMLResult = await this.handleGenerateXMLfromJSON(sourceTargetFolderPath, projectData)
  //     _mainProcessPort.postMessage({
  //       logLevel: 'info',
  //       message: `Generated XML from JSON at: ${generateXMLResult.data?.xmlPath as string}`,
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: `Error generating XML from JSON: ${error as string}\nStopping compilation process.`,
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 3: Transpile XML to ST
  //   const generatedXMLFilePath = join(sourceTargetFolderPath, 'plc.xml') // Assuming the XML file is named 'plc.xml'
  //   try {
  //     await this.handleTranspileXMLtoST(generatedXMLFilePath, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: `Error transpiling XML to ST: ${error as string}\nStopping compilation process.`,
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // -- Copy static files --
  //   _mainProcessPort.postMessage({ logLevel: 'info', message: 'Copying static files...' })
  //   try {
  //     await this.copyStaticFiles(compilationPath, boardRuntime)
  //     _mainProcessPort.postMessage({ logLevel: 'info', message: 'Static files copied successfully.' })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: `Error copying static files: ${error as string}\nStopping compilation process.`,
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 4: Generate C code from ST
  //   const generatedSTFilePath = join(sourceTargetFolderPath, 'program.st') // Assuming the ST file is named 'program.st'
  //   try {
  //     await this.handleTranspileSTtoC(generatedSTFilePath, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 5: Generate debug files
  //   try {
  //     await this.handleGenerateDebugFiles(sourceTargetFolderPath, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   try {
  //     const fs = await import('fs/promises')
  //     const programStPath = join(sourceTargetFolderPath, 'program.st')
  //     const programStContent = await fs.readFile(programStPath, 'utf-8')
  //     const md5Pattern = /\(\*DBG:char md5\[\] = "([a-fA-F0-9]{32})";?\*\)/
  //     const match = programStContent.match(md5Pattern)

  //     if (match && match[1]) {
  //       buildMD5Hash = match[1]
  //       _mainProcessPort.postMessage({
  //         logLevel: 'info',
  //         message: `Extracted MD5 hash from program.st: ${buildMD5Hash}`,
  //       })
  //     } else {
  //       _mainProcessPort.postMessage({
  //         logLevel: 'warn',
  //         message: 'Could not extract MD5 from program.st, continuing without MD5',
  //       })
  //       buildMD5Hash = null
  //     }
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: `Error extracting MD5 from program.st: ${error as string}`,
  //     })
  //     buildMD5Hash = null
  //   }

  //   // Step 6: Generate glue vars
  //   try {
  //     await this.handleGenerateGlueVars(sourceTargetFolderPath, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 7: Generate C/C++ blocks header file
  //   try {
  //     await this.handleGenerateCBlocksHeader(projectData, sourceTargetFolderPath, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 8: Generate C/C++ blocks code file
  //   try {
  //     await this.handleGenerateCBlocksCode(projectData, compilationPath, boardRuntime, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 9: Embed C/C++ blocks in program.st for Runtime v3
  //   if (boardRuntime === 'openplc-compiler' && boardTarget === 'OpenPLC Runtime v3') {
  //     try {
  //       await this.embedCBlocksInProgramSt(sourceTargetFolderPath, (data, logLevel) => {
  //         _mainProcessPort.postMessage({ logLevel, message: data })
  //       })
  //     } catch (error) {
  //       _mainProcessPort.postMessage({
  //         logLevel: 'error',
  //         message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //       })
  //       _mainProcessPort.postMessage({
  //         logLevel: 'error',
  //         message: 'Stopping compilation process.',
  //       })
  //       _mainProcessPort.close()
  //       return
  //     }
  //   }

  //   // -- Verify if the runtime target is Arduino or OpenPLC --
  //   // INFO: If the runtime target is Arduino, we will continue the compilation process.
  //   // INFO: If the runtime target is OpenPLC we will finish the process here.
  //   if (boardRuntime === 'openplc-compiler') {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'info',
  //       message: 'OpenPLC runtime detected.',
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'info',
  //       message: 'Source files generated successfully at: ' + sourceTargetFolderPath,
  //     })

  //     if (compileOnly) {
  //       _mainProcessPort.postMessage({
  //         logLevel: 'info',
  //         message: 'Compile only mode - skipping upload to runtime.',
  //       })
  //       _mainProcessPort.postMessage({
  //         message:
  //           '-------------------------------------------------------------------------------------------------------------\n',
  //       })
  //       _mainProcessPort.close()
  //       return
  //     }

  //     if (!runtimeIpAddress || !runtimeJwtToken) {
  //       _mainProcessPort.postMessage({
  //         logLevel: 'warning',
  //         message: 'Runtime not configured or not logged in. Skipping upload to runtime.',
  //       })
  //       _mainProcessPort.postMessage({
  //         logLevel: 'info',
  //         message: 'To upload the program, configure the runtime IP address and login in the device configuration.',
  //       })
  //       _mainProcessPort.postMessage({
  //         message:
  //           '-------------------------------------------------------------------------------------------------------------\n',
  //       })
  //       _mainProcessPort.close()
  //       return
  //     }

  //     try {
  //       const isRuntimeV3 = boardTarget === 'OpenPLC Runtime v3'

  //       let fileBuffer: Buffer
  //       let filename: string
  //       let contentType: string

  //       if (isRuntimeV3) {
  //         _mainProcessPort.postMessage({
  //           logLevel: 'info',
  //           message: 'Preparing program.st file for OpenPLC Runtime v3...',
  //         })
  //         const programStPath = join(sourceTargetFolderPath, 'program.st')

  //         try {
  //           await fs.access(programStPath)
  //         } catch {
  //           throw new Error(`Required file not found: ${programStPath}. Cannot upload to OpenPLC Runtime v3.`)
  //         }

  //         fileBuffer = await fs.readFile(programStPath)
  //         filename = 'program.st'
  //         contentType = 'text/plain'
  //       } else {
  //         _mainProcessPort.postMessage({
  //           logLevel: 'info',
  //           message: 'Compressing source files for OpenPLC Runtime v4...',
  //         })
  //         fileBuffer = await this.compressSourceFolder(sourceTargetFolderPath)
  //         filename = 'program.zip'
  //         contentType = 'application/zip'
  //       }

  //       _mainProcessPort.postMessage({
  //         logLevel: 'info',
  //         message: `Uploading program to runtime at ${runtimeIpAddress}...`,
  //       })

  //       const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2)

  //       const header = Buffer.from(
  //         `--${boundary}\r\n` +
  //           `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
  //           `Content-Type: ${contentType}\r\n\r\n`,
  //       )
  //       const footer = Buffer.from(`\r\n--${boundary}--\r\n`)
  //       const body = Buffer.concat([header, fileBuffer, footer] as unknown as ReadonlyArray<Uint8Array>)

  //       await new Promise<void>((resolve, reject) => {
  //         const req = https.request(
  //           {
  //             hostname: runtimeIpAddress,
  //             port: 8443,
  //             path: '/api/upload-file',
  //             method: 'POST',
  //             headers: {
  //               'Content-Type': `multipart/form-data; boundary=${boundary}`,
  //               'Content-Length': body.length,
  //               Authorization: `Bearer ${runtimeJwtToken}`,
  //             },
  //             ...getRuntimeHttpsOptions(),
  //           },
  //           (res: IncomingMessage) => {
  //             let data = ''
  //             res.on('data', (chunk: Buffer) => {
  //               data += chunk.toString()
  //             })
  //             res.on('end', () => {
  //               if (res.statusCode === 200) {
  //                 _mainProcessPort.postMessage({
  //                   logLevel: 'info',
  //                   message: 'Program uploaded successfully to runtime.',
  //                 })
  //                 try {
  //                   const response = JSON.parse(data) as { CompilationStatus?: string }
  //                   _mainProcessPort.postMessage({
  //                     logLevel: 'info',
  //                     message: `Runtime compilation started: ${response.CompilationStatus || 'COMPILING'}`,
  //                   })
  //                 } catch (_parseError) {
  //                   _mainProcessPort.postMessage({
  //                     logLevel: 'warning',
  //                     message: 'Could not parse runtime response',
  //                   })
  //                 }

  //                 const pollCompilationStatus = async () => {
  //                   let lastLogCount = 0
  //                   let shouldContinuePolling = true
  //                   const startTime = Date.now()
  //                   const timeout = CompilerModule.COMPILATION_STATUS_TIMEOUT_MS
  //                   const pollInterval = CompilerModule.COMPILATION_STATUS_POLL_INTERVAL_MS

  //                   while (shouldContinuePolling) {
  //                     if (Date.now() - startTime > timeout) {
  //                       _mainProcessPort.postMessage({
  //                         logLevel: 'error',
  //                         message: 'Compilation status polling timed out after 5 minutes.',
  //                       })
  //                       shouldContinuePolling = false
  //                       continue
  //                     }

  //                     await new Promise((resolve) => setTimeout(resolve, pollInterval))

  //                     try {
  //                       const result = await mainProcessBridge.makeRuntimeApiRequest<{
  //                         status: string
  //                         logs: string[]
  //                         exit_code: number | null
  //                       }>(runtimeIpAddress, runtimeJwtToken, '/api/compilation-status', (data: string) => {
  //                         return JSON.parse(data) as { status: string; logs: string[]; exit_code: number | null }
  //                       })

  //                       if (!result.success) {
  //                         _mainProcessPort.postMessage({
  //                           logLevel: 'error',
  //                           message: `Error polling compilation status: ${result.error}`,
  //                         })
  //                         shouldContinuePolling = false
  //                         continue
  //                       }

  //                       const { status, logs, exit_code } = result.data!

  //                       if (logs.length > lastLogCount) {
  //                         const newLogs = logs.slice(lastLogCount)
  //                         newLogs.forEach((log) => {
  //                           const { level, cleanedMessage } = this.parseLogLevel(log)
  //                           _mainProcessPort.postMessage({
  //                             logLevel: level,
  //                             message: cleanedMessage,
  //                           })
  //                         })
  //                         lastLogCount = logs.length
  //                       }

  //                       if (status === 'SUCCESS') {
  //                         _mainProcessPort.postMessage({
  //                           logLevel: 'info',
  //                           message: `Compilation completed successfully (exit code: ${exit_code ?? 0}).`,
  //                         })
  //                         shouldContinuePolling = false
  //                       } else if (status === 'FAILED') {
  //                         _mainProcessPort.postMessage({
  //                           logLevel: 'error',
  //                           message: `Compilation failed (exit code: ${exit_code ?? 1}).`,
  //                         })
  //                         shouldContinuePolling = false
  //                       }
  //                     } catch (pollError) {
  //                       _mainProcessPort.postMessage({
  //                         logLevel: 'error',
  //                         message: `Error polling compilation status: ${pollError instanceof Error ? pollError.message : String(pollError)}`,
  //                       })
  //                       shouldContinuePolling = false
  //                     }
  //                   }
  //                 }

  //                 pollCompilationStatus()
  //                   .then(async () => {
  //                     if (runtimeIpAddress && runtimeJwtToken) {
  //                       try {
  //                         const statusResult = await mainProcessBridge.makeRuntimeApiRequest<string>(
  //                           runtimeIpAddress,
  //                           runtimeJwtToken,
  //                           '/api/status',
  //                           (data: string) => {
  //                             const response = JSON.parse(data) as { status: string }
  //                             return response.status
  //                           },
  //                         )

  //                         if (statusResult.success && statusResult.data) {
  //                           const status = parsePlcStatus(statusResult.data)
  //                           if (status) {
  //                             _mainProcessPort.postMessage({
  //                               plcStatus: status,
  //                             })
  //                           }
  //                         }
  //                       } catch (_statusError) {
  //                         // Silently ignore status check errors - this is a best-effort update
  //                       }
  //                     }

  //                     _mainProcessPort.postMessage({
  //                       message:
  //                         '-------------------------------------------------------------------------------------------------------------\n',
  //                     })
  //                     _mainProcessPort.close()
  //                   })
  //                   .catch((error) => {
  //                     _mainProcessPort.postMessage({
  //                       logLevel: 'error',
  //                       message: `Unexpected error in compilation polling: ${error instanceof Error ? error.message : String(error)}`,
  //                     })
  //                     _mainProcessPort.postMessage({
  //                       message:
  //                         '-------------------------------------------------------------------------------------------------------------\n',
  //                     })
  //                     _mainProcessPort.close()
  //                   })

  //                 resolve()
  //               } else {
  //                 _mainProcessPort.postMessage({
  //                   logLevel: 'error',
  //                   message: `Upload failed: ${data || 'HTTP ' + res.statusCode}`,
  //                 })
  //                 reject(new Error(`Upload failed with status ${res.statusCode}`))
  //               }
  //             })
  //           },
  //         )
  //         req.setTimeout(300000, () => {
  //           req.destroy()
  //           _mainProcessPort.postMessage({
  //             logLevel: 'error',
  //             message: 'Upload request timed out after 5 minutes.',
  //           })
  //           reject(new Error('Upload timeout'))
  //         })
  //         req.on('error', (error: Error) => {
  //           _mainProcessPort.postMessage({
  //             logLevel: 'error',
  //             message: `Upload error: ${error.message}`,
  //           })
  //           reject(error)
  //         })
  //         req.write(body)
  //         req.end()
  //       })
  //     } catch (error) {
  //       _mainProcessPort.postMessage({
  //         logLevel: 'error',
  //         message: `Failed to upload to runtime: ${error instanceof Error ? error.message : String(error)}`,
  //       })
  //       _mainProcessPort.postMessage({
  //         message:
  //           '-------------------------------------------------------------------------------------------------------------\n',
  //       })
  //       _mainProcessPort.close()
  //     }
  //     return
  //   }

  //   // Step 7: Handle patch files
  //   try {
  //     await this.handlePatchGeneratedFiles(compilationPath, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 8: Handle core installation
  //   _mainProcessPort.postMessage({ logLevel: 'info', message: 'Handling core installation...' })
  //   try {
  //     await this.handleCoreInstallation(boardCore, (data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }
  //   // Step 9: Handle library installation
  //   _mainProcessPort.postMessage({ logLevel: 'info', message: 'Handling library installation...' })
  //   try {
  //     await this.handleLibraryInstallation((data, logLevel) => {
  //       _mainProcessPort.postMessage({ logLevel, message: data })
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: 'Stopping compilation process.',
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 10: Handle defines.h file generation
  //   try {
  //     if (buildMD5Hash === null) {
  //       _mainProcessPort.postMessage({
  //         logLevel: 'error',
  //         message: 'Build MD5 hash is null, cannot generate defines.h file.',
  //       })
  //       _mainProcessPort.close()
  //       return
  //     }
  //     await this.handleGenerateDefinitionsFile({
  //       projectPath: normalizedProjectPath,
  //       boardTarget,
  //       buildMD5Hash,
  //       _handleOutputData: (data, logLevel) => {
  //         _mainProcessPort.postMessage({ logLevel, message: data })
  //       },
  //     })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //   }

  //   // Step 11: Generate Arduino CPP file
  //   _mainProcessPort.postMessage({ logLevel: 'info', message: 'Generating Arduino CPP file...' })
  //   try {
  //     await this.handleGenerateArduinoCppFile(normalizedProjectPath, boardTarget)
  //     _mainProcessPort.postMessage({ logLevel: 'info', message: 'Arduino CPP file generated successfully.' })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 12: Compile Arduino Program
  //   _mainProcessPort.postMessage({ logLevel: 'info', message: 'Compiling Arduino program...' })
  //   try {
  //     await this.handleCompileArduinoProgram({
  //       boardTarget,
  //       boardHalsContent: halsContent[boardTarget],
  //       compilationPath,
  //       handleOutputData: (data, logLevel) => {
  //         _mainProcessPort.postMessage({ logLevel, message: data })
  //       },
  //     })
  //     _mainProcessPort.postMessage({ logLevel: 'info', message: 'Arduino program compiled successfully.' })
  //   } catch (error) {
  //     _mainProcessPort.postMessage({
  //       logLevel: 'error',
  //       message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //     })
  //     _mainProcessPort.close()
  //     return
  //   }

  //   // Step 13: Upload program to board if necessary
  //   if (!compileOnly) {
  //     _mainProcessPort.postMessage({ logLevel: 'info', message: 'Uploading program to board...' })
  //     try {
  //       await this.handleUploadProgram({
  //         projectPath: normalizedProjectPath,
  //         arduinoPlatform: halsContent[boardTarget]['platform'],
  //         compilationPath,
  //         handleOutputData: (data, logLevel) => {
  //           _mainProcessPort.postMessage({ logLevel, message: data })
  //         },
  //       })
  //     } catch (error) {
  //       _mainProcessPort.postMessage({
  //         logLevel: 'error',
  //         message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
  //       })
  //       _mainProcessPort.close()
  //       return
  //     }
  //   }

  //   // -- Final message --
  //   _mainProcessPort.postMessage({
  //     message:
  //       '-------------------------------------------------------------------------------------------------------------\n',
  //   })

  //   // INFO: This step is under development.
  //   setTimeout(() => {
  //     _mainProcessPort.close()
  //   }, 25)
  // }

  //STN: Eurosonic Version
  async compileProgram(
    args: Array<string | boolean | null | ProjectState['data']>,
    _mainProcessPort: Pick<MessagePortMain, 'start' | 'postMessage' | 'close'>,
    mainProcessBridge: {
      makeRuntimeApiRequest: <T = void>(
        ipAddress: string,
        jwtToken: string,
        endpoint: string,
        responseParser?: (data: string) => T,
      ) => Promise<{ success: true; data?: T } | { success: false; error: string }>
    },
  ): Promise<void> {
    // Start the main process port to communicate with the renderer process.
    // INFO: This is necessary to send messages back to the renderer process.
    _mainProcessPort.start()

    _mainProcessPort.postMessage({ logLevel: 'info', message: 'Starting compilation process...' })
    // INFO: We assume the first argument is the project path,
    // INFO: the second argument is the board target, and the third argument is the project data.
    const [
      projectPath,
      boardTarget,
      boardCore,
      compileOnly,
      projectData,
      runtimeIpAddress,
      runtimeJwtToken,
      requestedIecDebug = false,
      reuseDebugCompilation = false,
    ] = args as [
      string,
      string,
      string | null,
      boolean,
      ProjectState['data'],
      string | null,
      string | null,
      boolean?,
      boolean?,
    ]

    const boardRuntime = await this.#getBoardRuntime(boardTarget) // Get the board runtime from the hals.json file
    const generateIecDebug = requestedIecDebug && isEurosonicCompiler(boardRuntime)

    const halsContent = await CompilerModule.readJSONFile<HalsFile>(this.halsFilePath)

    const normalizedProjectPath = projectPath.replace('project.json', '')

    const compilationPath = join(normalizedProjectPath, 'build', boardTarget) // Assuming the build folder is named 'build'

    const sourceTargetFolderPath = join(compilationPath, 'src') // Assuming the source folder is named 'src'

    let buildMD5Hash: string | null = null

    const extractBuildMD5Hash = async (): Promise<string | null> => {
      try {
        const programStPath = join(sourceTargetFolderPath, 'program.st')
        const programStContent = await fs.readFile(programStPath, 'utf-8')
        const md5Pattern = /\(\*DBG:char md5\[\] = "([a-fA-F0-9]{32})";?\*\)/
        const match = programStContent.match(md5Pattern)

        if (match?.[1]) {
          _mainProcessPort.postMessage({
            logLevel: 'info',
            message: `Extracted MD5 hash from program.st: ${match[1]}`,
          })
          return match[1]
        }

        _mainProcessPort.postMessage({
          logLevel: 'warning',
          message: 'Could not extract MD5 from program.st, continuing without MD5',
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: `Error extracting MD5 from program.st: ${error as string}`,
        })
      }
      return null
    }

    // --- Print basic information ---
    _mainProcessPort.postMessage({
      logLevel: 'info',
      message: `Compiling program for project: ${projectPath} and board target: ${boardTarget}`,
    })
    _mainProcessPort.postMessage({
      logLevel: 'warning',
      message: 'Host Hardware Info:',
    })
    _mainProcessPort.postMessage({
      message: this.getHostHardwareInfo(),
    })

    if (reuseDebugCompilation) {
      _mainProcessPort.postMessage({
        logLevel: 'info',
        message: 'Reusing the files from the completed debug compilation; PLC sources will not be generated again.',
      })
      buildMD5Hash = await extractBuildMD5Hash()
    } else {
      if (!this.validateFbdVariables(projectData, _mainProcessPort, 'Stopping compilation process.')) return

      // --- Check tools availability ---
      _mainProcessPort.postMessage({ logLevel: 'info', message: 'Checking tools availability...' })

      try {
        const [iec2cCheckResult] = await Promise.all([this.checkIec2cAvailability()])
        _mainProcessPort.postMessage({
          message: `IEC2C available at version ${iec2cCheckResult.data}`,
        })
      } catch (_error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          message: `${_error}\nStopping compilation process.`,
        })
        _mainProcessPort.close()
        return
      }
      // STN: STEP1
      // Step 1: Create basic directories
      try {
        await this.createBasicDirectories(normalizedProjectPath, boardTarget)
        await this.removeIecDebugMetadata(sourceTargetFolderPath)
        _mainProcessPort.postMessage({
          logLevel: 'info',
          message: 'Directories for compilation source files created.',
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          message: `${error}\nStopping compilation process.`,
        })
        _mainProcessPort.close()
        return
      }

      // STN: STEP2
      // Step 2: Generate XML from JSON
      let generateXMLResult: MethodsResult<{ xmlPath: string; xmlContent: string }> = { success: false }
      try {
        const projectDataForBuild = generateIecDebug
          ? await this.prepareIecDebugSources(sourceTargetFolderPath, projectData)
          : projectData
        generateXMLResult = await this.handleGenerateXMLfromJSON(sourceTargetFolderPath, projectDataForBuild)
        _mainProcessPort.postMessage({
          logLevel: 'info',
          message: `Generated XML from JSON at: ${generateXMLResult.data?.xmlPath as string}`,
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: `Error generating XML from JSON: ${error as string}\nStopping compilation process.`,
        })
        _mainProcessPort.close()
        return
      }

      // STN: STEP3
      // Step 3: Transpile XML to ST
      const generatedXMLFilePath = join(sourceTargetFolderPath, 'plc.xml') // Assuming the XML file is named 'plc.xml'
      try {
        await this.handleTranspileXMLtoST(generatedXMLFilePath, (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: `Error transpiling XML to ST: ${error as string}\nStopping compilation process.`,
        })
        _mainProcessPort.close()
        return
      }

      // STN: STEP4
      // -- Copy static files --
      _mainProcessPort.postMessage({ logLevel: 'info', message: 'Copying static files...' })
      try {
        await this.copyStaticFiles(compilationPath, boardRuntime)
        _mainProcessPort.postMessage({ logLevel: 'info', message: 'Static files copied successfully.' })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: `Error copying static files: ${error as string}\nStopping compilation process.`,
        })
        _mainProcessPort.close()
        return
      }

      // STN: STEP5
      // Step 4: Generate C code from ST
      const generatedSTFilePath = join(sourceTargetFolderPath, 'program.st') // Assuming the ST file is named 'program.st'
      try {
        await this.handleTranspileSTtoC(
          generatedSTFilePath,
          (data, logLevel) => {
            _mainProcessPort.postMessage({ logLevel, message: data })
          },
          generateIecDebug,
        )
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
        })
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: 'Stopping compilation process.',
        })
        _mainProcessPort.close()
        return
      }

      // STN: STEP6
      // Step 5: Generate debug files
      try {
        await this.handleGenerateDebugFiles(sourceTargetFolderPath, (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        })
        if (generateIecDebug) await this.finalizeIecDebugArtifacts(sourceTargetFolderPath, projectData)
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
        })
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: 'Stopping compilation process.',
        })
        _mainProcessPort.close()
        return
      }

      buildMD5Hash = await extractBuildMD5Hash()

      // STN: STEP7
      // Step 6: Generate glue vars
      try {
        await this.handleGenerateGlueVars(sourceTargetFolderPath, (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
        })
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: 'Stopping compilation process.',
        })
        _mainProcessPort.close()
        return
      }

      // STN: STEP8
      // Step 7: Generate C/C++ blocks header file
      try {
        await this.handleGenerateCBlocksHeader(projectData, sourceTargetFolderPath, (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
        })
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: 'Stopping compilation process.',
        })
        _mainProcessPort.close()
        return
      }

      // STN: STEP9
      // Step 8: Generate C/C++ blocks code file
      try {
        await this.handleGenerateCBlocksCode(projectData, compilationPath, boardRuntime, (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
        })
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: 'Stopping compilation process.',
        })
        _mainProcessPort.close()
        return
      }
    }

    // STN: STEP10
    //Step 10: Handle defines.h file generation
    try {
      if (buildMD5Hash === null) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: 'Build MD5 hash is null, cannot generate defines.h file.',
        })
        _mainProcessPort.close()
        return
      }
      await this.handleGenerateDefinitionsFile({
        projectPath: normalizedProjectPath,
        boardTarget,
        buildMD5Hash,
        _handleOutputData: (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        },
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
      })
    }

    // STN: STEP11
    // Step 11: Execute build.bat and stream output
    try {
      // Nutzung der existierenden Variable compilationPath
      // compilationPath = .../ProjektOrdner/build/<selected board target>
      const batFilePath = join(compilationPath, 'build.bat')

      _mainProcessPort.postMessage({ logLevel: 'info', message: `Executing build script: ${batFilePath}` })

      await new Promise<void>((resolve, reject) => {
        // cwd: compilationPath setzt das Arbeitsverzeichnis direkt in den Build-Ordner
        const buildProcess = spawn(batFilePath, [], {
          cwd: compilationPath,
          shell: true,
        })

        // Standard-Output an Frontend senden
        buildProcess.stdout.on('data', (data: Buffer) => {
          const message = data.toString().trim()
          if (message) {
            _mainProcessPort.postMessage({ logLevel: 'info', message })
          }
        })

        // Error-Output an Frontend senden
        buildProcess.stderr.on('data', (data: Buffer) => {
          const message = data.toString().trim()
          if (message) {
            // Optional: Wenn zu viele rote Infos kommen, hier auf 'info' stellen
            _mainProcessPort.postMessage({ logLevel: 'error', message })
          }
        })

        // Prozess beendet
        buildProcess.on('close', (code) => {
          if (code === 0) {
            _mainProcessPort.postMessage({ logLevel: 'info', message: 'BUILD FINISHED SUCCESSFULLY.' })
            resolve()
          } else {
            reject(new Error(`Build script exited with code ${code}`))
          }
        })

        // Prozess konnte nicht gestartet werden
        buildProcess.on('error', (err) => {
          reject(err)
        })
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
      })
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: 'Stopping process due to build.bat failure.',
      })
      _mainProcessPort.close()
      return
    }

    if (isEurosonicCompiler(boardRuntime)) {
      const binaryPath = join(compilationPath, 'build', 'output', 'OPEN_PLC.bin')
      try {
        await this.validateBinaryForBoard(boardTarget, binaryPath, (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: 'Stopping process because OPEN_PLC.bin does not fit the selected target.',
        })
        _mainProcessPort.close()
        return
      }
    }

    // STN: PRE-STEP 12 - Statische IP aus configuration.json ermitteln
    let targetUploadIp = runtimeIpAddress // Fallback auf die übergebene IP

    try {
      // 1. Pfad zur Konfigurationsdatei bauen
      const devicesDirectoryPath = join(normalizedProjectPath, 'devices')
      const devicesConfigurationFilePath = join(devicesDirectoryPath, 'configuration.json')

      // 2. Datei lesen (wir nutzen den generischen Typ DeviceConfiguration, der oben importiert ist)
      // Falls der Typ DeviceConfiguration Probleme macht, kannst du <any> verwenden.
      const deviceConfig = await CompilerModule.readJSONFile<DeviceConfiguration>(devicesConfigurationFilePath)

      // 3. Statische IP extrahieren
      // Pfad gemäß deiner JSON: communicationConfiguration -> modbusTCP -> tcpStaticHostConfiguration -> ipAddress
      const staticIpConfig = deviceConfig.communicationConfiguration?.modbusTCP?.tcpStaticHostConfiguration?.ipAddress

      // 4. Validieren und zuweisen
      if (staticIpConfig && staticIpConfig.trim() !== '' && staticIpConfig !== '0.0.0.0') {
        targetUploadIp = staticIpConfig

        _mainProcessPort.postMessage({
          logLevel: 'info',
          message: `Using configured Static IP from configuration.json: ${targetUploadIp}`,
        })
      } else {
        _mainProcessPort.postMessage({
          logLevel: 'info',
          message: `No static IP configured in configuration.json. Using runtime IP: ${targetUploadIp}`,
        })
      }
    } catch (configError) {
      // Falls die Datei nicht gelesen werden kann (z.B. Rechteprobleme), machen wir einfach mit der Standard-IP weiter
      _mainProcessPort.postMessage({
        logLevel: 'warning',
        message: `Could not read configuration.json, continuing with runtime IP.`,
      })
    }

    // STN: STEP12
    // Step 12: Upload program to board if necessary
    if (!compileOnly) {
      _mainProcessPort.postMessage({ logLevel: 'info', message: 'Uploading program to board...' })
      try {
        await this.handleUploadProgram({
          projectPath: normalizedProjectPath,
          boardTarget,
          arduinoPlatform: halsContent[boardTarget]['platform'],
          compilationPath,
          runtimeIpAddress: targetUploadIp,
          handleOutputData: (data, logLevel) => {
            _mainProcessPort.postMessage({ logLevel, message: data })
          },
        })
      } catch (error) {
        _mainProcessPort.postMessage({
          logLevel: 'error',
          message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
        })
        _mainProcessPort.close()
        return
      }
    }

    _mainProcessPort.postMessage({ compilationSucceeded: true })

    // -- Final message --
    _mainProcessPort.postMessage({
      message:
        '-------------------------------------------------------------------------------------------------------------\n',
    })

    // INFO: This step is under development.
    setTimeout(() => {
      _mainProcessPort.close()
    }, 25)
  }

  async compileForDebugger(
    args: Array<string | boolean | null | ProjectState['data']>,
    _mainProcessPort: MessagePortMain,
  ): Promise<void> {
    _mainProcessPort.start()

    _mainProcessPort.postMessage({ logLevel: 'info', message: 'Starting debug compilation process...' })

    const [projectPath, boardTarget, projectData, requestedIecDebug = false] = args as [
      string,
      string,
      ProjectState['data'],
      boolean?,
    ]
    const boardRuntime = await this.#getBoardRuntime(boardTarget)
    const generateIecDebug = requestedIecDebug && isEurosonicCompiler(boardRuntime)
    const normalizedProjectPath = projectPath.replace('project.json', '')
    const compilationPath = join(normalizedProjectPath, 'build', boardTarget)
    const sourceTargetFolderPath = join(compilationPath, 'src')

    _mainProcessPort.postMessage({
      logLevel: 'info',
      message: `Compiling for debugger - project: ${projectPath}, board: ${boardTarget}`,
    })

    if (!this.validateFbdVariables(projectData, _mainProcessPort, 'Stopping debug compilation process.')) return

    try {
      const iec2cCheckResult = await this.checkIec2cAvailability()
      _mainProcessPort.postMessage({
        message: `IEC2C available at version ${iec2cCheckResult.data}`,
      })
    } catch (_error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: `${String(_error)}\nStopping debug compilation process.`,
      })
      _mainProcessPort.close()
      return
    }

    try {
      await this.createBasicDirectories(normalizedProjectPath, boardTarget)
      await this.removeIecDebugMetadata(sourceTargetFolderPath)
      _mainProcessPort.postMessage({
        logLevel: 'info',
        message: 'Directories for compilation source files created.',
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: `${String(error)}\nStopping debug compilation process.`,
      })
      _mainProcessPort.close()
      return
    }

    try {
      const projectDataForDebug = generateIecDebug
        ? await this.prepareIecDebugSources(sourceTargetFolderPath, projectData)
        : projectData
      const generateXMLResult = await this.handleGenerateXMLfromJSON(sourceTargetFolderPath, projectDataForDebug)
      _mainProcessPort.postMessage({
        logLevel: 'info',
        message: `Generated XML from JSON at: ${generateXMLResult.data?.xmlPath as string}`,
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: `Error generating XML from JSON: ${error as string}\nStopping debug compilation process.`,
      })
      _mainProcessPort.close()
      return
    }

    const generatedXMLFilePath = join(sourceTargetFolderPath, 'plc.xml')
    try {
      await this.handleTranspileXMLtoST(generatedXMLFilePath, (data, logLevel) => {
        _mainProcessPort.postMessage({ logLevel, message: data })
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: `Error transpiling XML to ST: ${error as string}\nStopping debug compilation process.`,
      })
      _mainProcessPort.close()
      return
    }

    try {
      await this.copyStaticFiles(compilationPath, boardRuntime)
      _mainProcessPort.postMessage({ logLevel: 'info', message: 'Static files copied successfully.' })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: `Error copying static files: ${error as string}\nStopping debug compilation process.`,
      })
      _mainProcessPort.close()
      return
    }

    const generatedSTFilePath = join(sourceTargetFolderPath, 'program.st')
    try {
      await this.handleTranspileSTtoC(
        generatedSTFilePath,
        (data, logLevel) => {
          _mainProcessPort.postMessage({ logLevel, message: data })
        },
        generateIecDebug,
      )
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
      })
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: 'Stopping debug compilation process.',
      })
      _mainProcessPort.close()
      return
    }

    try {
      await this.handleGenerateDebugFiles(sourceTargetFolderPath, (data, logLevel) => {
        _mainProcessPort.postMessage({ logLevel, message: data })
      })
      if (generateIecDebug) await this.finalizeIecDebugArtifacts(sourceTargetFolderPath, projectData)
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
      })
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: 'Stopping debug compilation process.',
      })
      _mainProcessPort.close()
      return
    }

    try {
      await this.handleGenerateGlueVars(sourceTargetFolderPath, (data, logLevel) => {
        _mainProcessPort.postMessage({ logLevel, message: data })
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
      })
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: 'Stopping debug compilation process.',
      })
      _mainProcessPort.close()
      return
    }

    // Generate C/C++ blocks header file
    try {
      await this.handleGenerateCBlocksHeader(projectData, sourceTargetFolderPath, (data, logLevel) => {
        _mainProcessPort.postMessage({ logLevel, message: data })
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
      })
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: 'Stopping debug compilation process.',
      })
      _mainProcessPort.close()
      return
    }

    // Generate C/C++ blocks code file
    try {
      await this.handleGenerateCBlocksCode(projectData, compilationPath, boardRuntime, (data, logLevel) => {
        _mainProcessPort.postMessage({ logLevel, message: data })
      })
    } catch (error) {
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error),
      })
      _mainProcessPort.postMessage({
        logLevel: 'error',
        message: 'Stopping debug compilation process.',
      })
      _mainProcessPort.close()
      return
    }

    _mainProcessPort.postMessage({
      logLevel: 'info',
      message: 'Debug compilation completed successfully.',
    })
    _mainProcessPort.postMessage({ compilationSucceeded: true })
    _mainProcessPort.postMessage({
      message:
        '-------------------------------------------------------------------------------------------------------------\n',
    })
    setTimeout(() => {
      _mainProcessPort.close()
    }, 25)
  }
}
export { CompilerModule }
