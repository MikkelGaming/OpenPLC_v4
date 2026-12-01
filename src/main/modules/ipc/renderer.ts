/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */
import type { PrintService } from '@root/main/services/print-service'
import type { CodexAction, CodexResult, CodexSendRequest, CodexState } from '@root/types/IPC/codex'
import type { CodexBuildRequest, CodexBuildResult } from '@root/types/IPC/codex-build'
import type { CodexDebugExecute, CodexDebugResult } from '@root/types/IPC/codex-debug-control'
import type { McpCapture, McpRequest, McpState } from '@root/types/IPC/mcp'
import { CreatePouFileProps, PouServiceResponse } from '@root/types/IPC/pou-service'
import type { PrintRequest } from '@root/types/IPC/print'
import {
  CreateProjectFileProps,
  IProjectServiceResponse,
  SaveProjectAsResponse,
  SaveProjectRequest,
} from '@root/types/IPC/project-service'
import { DeviceConfiguration, DevicePin } from '@root/types/PLC/devices'
import type {
  IecDebugBreakpoint,
  IecDebugFrame,
  IecDebugMetadata,
  IecDebugResumeMode,
  IecDebugStatus,
  IecDebugVariableBatchValue,
  IecDebugVariableRequest,
  IecDebugVariableValue,
} from '@root/types/PLC/iec-debug'
import type { IoRescanResult, IoScanResult } from '@root/types/PLC/io-inventory'
import type { PlcAiSettings } from '@root/types/plc-operations/ai-settings'
import type { PlcBuildRequest, PlcBuildResult } from '@root/types/plc-operations/build'
import type { PlcDebugExecute, PlcDebugResult } from '@root/types/plc-operations/debugger'
import { ipcRenderer, IpcRendererEvent } from 'electron'

import { ProjectState } from '../../../renderer/store/slices'
import { PLCPou, PLCProject } from '../../../types/PLC/open-plc'

type IpcRendererCallbacks = (_event: IpcRendererEvent, ...args: any) => void

type IDataToWrite = {
  projectPath: string
  content: {
    projectData: PLCProject
    pous: PLCPou[]
    deviceConfiguration: DeviceConfiguration
    devicePinMapping: DevicePin[]
  }
}

export type ISaveDataResponse = {
  success: boolean
  reason: {
    title: string
    description: string
  }
}

/**
 * A bridge for communication between the renderer process and the main process in an Electron application.
 * Provides various methods for handling project creation, opening, saving, and other operations.
 */
const rendererProcessBridge = {
  mcpState: (): Promise<McpState> => ipcRenderer.invoke('mcp:state'),
  mcpEnable: (path: string, settings?: PlcAiSettings): Promise<McpState> => ipcRenderer.invoke('mcp:enable', path, settings),
  mcpConfigure: (settings: PlcAiSettings): Promise<void> => ipcRenderer.invoke('mcp:configure', settings),
  mcpStop: (): Promise<McpState> => ipcRenderer.invoke('mcp:stop'),
  mcpCaptureResult: (id: string, capture: McpCapture | null): Promise<void> => ipcRenderer.invoke('mcp:capture-result', id, capture),
  mcpClaim: (id: string): Promise<McpRequest> => ipcRenderer.invoke('mcp:claim', id),
  mcpComplete: (id: string, success: boolean, value: unknown): Promise<void> => ipcRenderer.invoke('mcp:complete', id, success, value),
  mcpCancel: (id: string): Promise<void> => ipcRenderer.invoke('mcp:cancel', id),
  mcpCompile: (id: string, request: PlcBuildRequest): Promise<PlcBuildResult> => ipcRenderer.invoke('mcp:compile', id, request),
  mcpDebug: (id: string, request: PlcDebugExecute): Promise<PlcDebugResult> => ipcRenderer.invoke('mcp:debug', id, request),
  mcpDebugClose: (): Promise<void> => ipcRenderer.invoke('mcp:debug-close'),
  onMcpState: (callback: (state: McpState) => void) => {
    const listener = (_event: IpcRendererEvent, state: McpState) => callback(state)
    ipcRenderer.on('mcp:state', listener)
    return () => { ipcRenderer.removeListener('mcp:state', listener) }
  },
  onMcpCapture: (callback: (id: string) => void) => {
    const listener = (_event: IpcRendererEvent, id: string) => callback(id)
    ipcRenderer.on('mcp:capture', listener)
    return () => { ipcRenderer.removeListener('mcp:capture', listener) }
  },
  codexCompile: (request: CodexBuildRequest): Promise<CodexBuildResult> => ipcRenderer.invoke('codex:compile', request),
  codexGetState: (): Promise<CodexState> => ipcRenderer.invoke('codex:state'),
  codexSetProject: (path: string | null): Promise<CodexResult> => ipcRenderer.invoke('codex:project', path),
  codexAction: (action: CodexAction): Promise<CodexResult> => ipcRenderer.invoke('codex:action', action),
  codexSend: (request: CodexSendRequest): Promise<CodexResult> => ipcRenderer.invoke('codex:send', request),
  codexDebugExecute: (request: CodexDebugExecute): Promise<CodexDebugResult> =>
    ipcRenderer.invoke('codex:debug-execute', request),
  codexDebugClose: (): Promise<void> => ipcRenderer.invoke('codex:debug-close'),
  codexSelectRuntime: (): Promise<CodexResult> => ipcRenderer.invoke('codex:select-runtime'),
  onCodexState: (callback: (state: CodexState) => void) => {
    const listener = (_event: IpcRendererEvent, state: CodexState) => callback(state)
    ipcRenderer.on('codex:state', listener)
    return () => {
      ipcRenderer.removeListener('codex:state', listener)
    }
  },
  rescanIoHardware: (host: string): Promise<IoRescanResult> => ipcRenderer.invoke('device:io-rescan', host),
  readIoInventory: (host: string): Promise<IoScanResult> => ipcRenderer.invoke('device:io-inventory', host),
  previewPrint: (request: PrintRequest): ReturnType<PrintService['preview']> =>
    ipcRenderer.invoke('print:preview', request),
  exportPrintPdf: (): ReturnType<PrintService['exportPdf']> => ipcRenderer.invoke('print:export-pdf'),
  printDocument: (): ReturnType<PrintService['print']> => ipcRenderer.invoke('print:printer'),
  onPrintRequest: (callback: () => void) => {
    ipcRenderer.on('print:open', callback)
    return () => {
      ipcRenderer.removeListener('print:open', callback)
    }
  },
  // ===================== PROJECT METHODS =====================
  aboutAccelerator: (callback: IpcRendererCallbacks) => ipcRenderer.on('website:about-accelerator', callback),
  aboutModalAccelerator: (callback: IpcRendererCallbacks) => ipcRenderer.on('about:open-accelerator', callback),
  closeProjectAccelerator: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('workspace:close-project-accelerator', callback),
  closeTabAccelerator: (callback: IpcRendererCallbacks) => ipcRenderer.on('workspace:close-tab-accelerator', callback),
  createProject: (data: CreateProjectFileProps): Promise<IProjectServiceResponse> =>
    ipcRenderer.invoke('project:create', data),
  createProjectAccelerator: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('project:create-accelerator', (_event) => callback(_event)),
  deleteFileAccelerator: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('workspace:delete-file-accelerator', callback),
  findInProjectAccelerator: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('project:find-in-project-accelerator', callback),
  handleOpenProjectRequest: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('project:open-project-request', (_event) => callback(_event)),
  openProject: (): Promise<IProjectServiceResponse> => ipcRenderer.invoke('project:open'),
  openProjectByPath: (projectPath: string): Promise<IProjectServiceResponse> =>
    ipcRenderer.invoke('project:open-by-path', projectPath),
  openRecentAccelerator: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('project:open-recent-accelerator', (_event, val: IProjectServiceResponse) => callback(_event, val)),
  pathPicker: (): Promise<{ success: boolean; error?: { title: string; description: string }; path?: string }> =>
    ipcRenderer.invoke('project:path-picker'),
  removeCloseProjectListener: () => ipcRenderer.removeAllListeners('workspace:close-project-accelerator'),
  removeCloseTabListener: () => ipcRenderer.removeAllListeners('workspace:close-tab-accelerator'),
  removeCreateProjectAccelerator: () => ipcRenderer.removeAllListeners('project:create-accelerator'),
  removeDeleteFileListener: () => ipcRenderer.removeAllListeners('workspace:delete-file-accelerator'),
  removeOpenProjectAccelerator: () => ipcRenderer.removeAllListeners('project:open-project-request'),
  removeOpenRecentListener: () => ipcRenderer.removeAllListeners('project:open-recent-accelerator'),
  removeSaveFileAccelerator: () => ipcRenderer.removeAllListeners('project:save-file-accelerator'),
  removeSaveProjectAccelerator: () => ipcRenderer.removeAllListeners('project:save-accelerator'),
  saveFile: (filePath: string, content: unknown): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('project:save-file', filePath, content),
  saveFileAccelerator: (callback: IpcRendererCallbacks) => ipcRenderer.on('project:save-file-accelerator', callback),
  saveProject: (dataToWrite: IDataToWrite): Promise<ISaveDataResponse> =>
    ipcRenderer.invoke('project:save', dataToWrite),
  saveProjectAs: (data: SaveProjectRequest): Promise<SaveProjectAsResponse> =>
    ipcRenderer.invoke('project:save-as', data),
  saveProjectAsAccelerator: (callback: IpcRendererCallbacks) => {
    ipcRenderer.on('project:save-as-accelerator', callback)
    return () => {
      ipcRenderer.removeListener('project:save-as-accelerator', callback)
    }
  },
  saveProjectAccelerator: (callback: IpcRendererCallbacks) => ipcRenderer.on('project:save-accelerator', callback),
  switchPerspective: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('workspace:switch-perspective-accelerator', callback),

  // ===================== POU METHODS =====================
  createPouFile: (props: CreatePouFileProps): Promise<PouServiceResponse> => ipcRenderer.invoke('pou:create', props),
  deletePouFile: (filePath: string): Promise<PouServiceResponse> => ipcRenderer.invoke('pou:delete', filePath),
  renamePouFile: (data: {
    filePath: string
    newFileName: string
    fileContent?: unknown
  }): Promise<PouServiceResponse> => ipcRenderer.invoke('pou:rename', data),

  // ===================== EDIT METHODS =====================
  handleUndoRequest: (callback: IpcRendererCallbacks) => ipcRenderer.on('edit:undo-request', callback),
  removeUndoRequestListener: () => ipcRenderer.removeAllListeners('edit:undo-request'),
  handleRedoRequest: (callback: IpcRendererCallbacks) => ipcRenderer.on('edit:redo-request', callback),
  removeRedoRequestListener: () => ipcRenderer.removeAllListeners('edit:redo-request'),

  // ===================== APP & SYSTEM METHODS =====================
  darwinAppIsClosing: (callback: IpcRendererCallbacks) => ipcRenderer.on('app:darwin-is-closing', callback),
  getRecent: (): Promise<string[]> => ipcRenderer.invoke('app:store-get'),
  getStoreValue: (key: string) => ipcRenderer.invoke('app:store-get', key),
  getSystemInfo: (): Promise<{
    OS: 'linux' | 'darwin' | 'win32' | ''
    architecture: 'x64' | 'arm' | ''
    prefersDarkMode: boolean
    isWindowMaximized: boolean
  }> => ipcRenderer.invoke('system:get-system-info'),
  handleQuitApp: () => ipcRenderer.send('app:quit'),
  openExternalLinkAccelerator: (link: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('open-external-link', link),
  quitAppRequest: (callback: IpcRendererCallbacks) => ipcRenderer.on('app:quit-accelerator', callback),
  removeQuitAppListener: () => ipcRenderer.removeAllListeners('app:quit-accelerator'),
  retrieveRecent: (): Promise<{ name: string; path: string; lastOpenedAt: string; createdAt: string }[]> =>
    ipcRenderer.invoke('app:store-retrieve-recent'),
  setStoreValue: (key: string, val: string) => ipcRenderer.send('app:store-set', key, val),

  // ===================== WINDOW CONTROLS =====================
  closeWindow: () => ipcRenderer.send('window-controls:closed'),
  handleCloseOrHideWindow: () => ipcRenderer.send('window-controls:close'),
  handleCloseOrHideWindowAccelerator: () =>
    ipcRenderer.on('window-controls:request-close', () => ipcRenderer.send('window-controls:close')),
  hideWindow: () => ipcRenderer.send('window-controls:hide'),
  isMaximizedWindow: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('window-controls:toggle-maximized', (_event) => callback(_event)),
  maximizeWindow: () => ipcRenderer.send('window-controls:maximize'),
  minimizeWindow: () => ipcRenderer.send('window-controls:minimize'),
  rebuildMenu: () => ipcRenderer.send('window:rebuild-menu'),
  reloadWindow: () => ipcRenderer.send('window:reload'),
  removeHandleCloseOrHideWindowAccelerator: () => ipcRenderer.removeAllListeners('window-controls:request-close'),
  windowIsClosing: (callback: IpcRendererCallbacks) => ipcRenderer.on('window-controls:is-closing', callback),

  // ===================== THEME =====================
  handleUpdateTheme: (callback: IpcRendererCallbacks) => ipcRenderer.on('system:update-theme', callback),
  winHandleUpdateTheme: () => ipcRenderer.send('system:update-theme'),

  // ===================== COMPILER/BUILD METHODS =====================
  // !! Deprecated: This method is an outdated implementation and should be substituted.
  exportProjectXml: async (
    pathToUserProject: string,
    dataToCreateXml: ProjectState['data'],
    parseTo: 'old-editor' | 'codesys',
  ): Promise<{ success: boolean; message: string }> =>
    ipcRenderer.invoke('compiler:export-project-xml', pathToUserProject, dataToCreateXml, parseTo),
  // =================== Work in Progress ===================
  // This method is a placeholder for running the compile program.
  runCompileProgram: (
    compileProgramArgs: Array<string | boolean | null | ProjectState['data']>,
    callback: (args: any) => void,
  ) => {
    // Create a MessageChannel to communicate between the renderer and main process
    const { port1: rendererProcessPort, port2: mainProcessPort } = new MessageChannel()
    // Send to the main process a message to run the compile program
    // The main process will handle the compilation and send the result back through the port
    ipcRenderer.postMessage('compiler:run-compile-program', compileProgramArgs, [mainProcessPort])
    rendererProcessPort.onmessage = (event) => callback(event.data)
    rendererProcessPort.addEventListener('close', () =>
      callback({
        closePort: true,
      }),
    )
    // rendererProcessPort.start()
    // Set up the renderer process port to listen for messages from the main process
  },

  runDebugCompilation: (compileArgs: Array<string | boolean | ProjectState['data']>, callback: (args: any) => void) => {
    const { port1: rendererProcessPort, port2: mainProcessPort } = new MessageChannel()
    ipcRenderer.postMessage('compiler:run-debug-compilation', compileArgs, [mainProcessPort])
    rendererProcessPort.onmessage = (event) => callback(event.data)
    rendererProcessPort.addEventListener('close', () =>
      callback({
        closePort: true,
      }),
    )
  },

  // !! Deprecated: These methods are an outdated implementation and should be removed.
  compileRequest: (xmlPath: string, callback: (args: any) => void) => {
    const { port1: rendererProcessPort, port2: mainProcessPort } = new MessageChannel()
    ipcRenderer.postMessage('compiler:build-st-program', xmlPath, [mainProcessPort])
    rendererProcessPort.onmessage = (event) => callback(event.data)
    rendererProcessPort.addEventListener('close', () => console.log('Port closed'))
  },
  createBuildDirectory: async (pathToUserProject: string): Promise<{ success: boolean; message: string }> =>
    ipcRenderer.invoke('compiler:create-build-directory', pathToUserProject),
  createXmlFileToBuild: async (
    pathToUserProject: string,
    dataToCreateXml: ProjectState['data'],
  ): Promise<{ success: boolean; message: string }> =>
    ipcRenderer.invoke('compiler:build-xml-file', pathToUserProject, dataToCreateXml),
  exportProjectRequest: (callback: IpcRendererCallbacks) =>
    ipcRenderer.on('compiler:export-project-request', (_event, value) => callback(_event, value)),
  generateCFilesRequest: (pathToStProgram: string, callback: (args: any) => void) => {
    const { port1: rendererProcessPort, port2: mainProcessPort } = new MessageChannel()
    ipcRenderer.postMessage('compiler:generate-c-files', pathToStProgram, [mainProcessPort])
    rendererProcessPort.onmessage = (event) => callback(event.data)
    rendererProcessPort.addEventListener('close', () => console.log('Port closed'))
  },
  removeExportProjectListener: () => ipcRenderer.removeAllListeners('compiler:export-project-request'),
  setupCompilerEnvironment: (callback: (args: any) => void) => {
    const { port1: rendererProcessPort, port2: mainProcessPort } = new MessageChannel()
    ipcRenderer.postMessage('compiler:setup-environment', '', [mainProcessPort])
    rendererProcessPort.onmessage = (event) => callback(event.data)
    rendererProcessPort.addEventListener('close', () => console.log('Port closed'))
  },

  // ===================== HARDWARE METHODS =====================
  getAvailableBoards: (): Promise<
    Map<
      string,
      {
        compiler: 'arduino-cli' | 'openplc-compiler'
        core: string
        preview: string
        specs: {
          CPU: string
          RAM: string
          Flash: string
          DigitalPins: string
          AnalogPins: string
          PWMPins: string
          WiFi: string
          Bluetooth: string
          Ethernet: string
        }
        isCoreInstalled: boolean
        pins: {
          defaultAin?: string[]
          defaultAout?: string[]
          defaultDin?: string[]
          defaultDout?: string[]
        }
      }
    >
  > => ipcRenderer.invoke('hardware:get-available-boards'),
  getAvailableCommunicationPorts: (): Promise<{ name: string; address: string }[]> =>
    ipcRenderer.invoke('hardware:get-available-communication-ports'),
  refreshAvailableBoards: (): Promise<{ board: string; version: string }[]> =>
    ipcRenderer.invoke('hardware:refresh-available-boards'),
  refreshCommunicationPorts: (): Promise<{ name: string; address: string }[]> =>
    ipcRenderer.invoke('hardware:refresh-communication-ports'),

  // ===================== UTILITY METHODS =====================
  getPreviewImage: (image: string): Promise<string> => ipcRenderer.invoke('util:get-preview-image', image),
  log: (level: 'info' | 'error', message: string) => ipcRenderer.send('util:log', { level, message }),
  readDebugFile: (
    projectPath: string,
    boardTarget: string,
  ): Promise<{ success: boolean; content?: string; error?: string }> =>
    ipcRenderer.invoke('util:read-debug-file', projectPath, boardTarget),

  debuggerVerifyMd5: (
    connectionType: 'tcp' | 'rtu' | 'websocket',
    connectionParams: {
      ipAddress?: string
      port?: string
      baudRate?: number
      slaveId?: number
      jwtToken?: string
    },
    expectedMd5: string,
    eurosonic?: boolean,
  ): Promise<{ success: boolean; match?: boolean; targetMd5?: string; error?: string; diagnostic?: string }> =>
    ipcRenderer.invoke('debugger:verify-md5', connectionType, connectionParams, expectedMd5, eurosonic),

  debuggerReadProgramStMd5: (
    projectPath: string,
    boardTarget: string,
  ): Promise<{ success: boolean; md5?: string; error?: string }> =>
    ipcRenderer.invoke('debugger:read-program-st-md5', projectPath, boardTarget),

  debuggerGetVariablesList: (
    variableIndexes: number[],
  ): Promise<{
    success: boolean
    tick?: number
    lastIndex?: number
    data?: number[]
    error?: string
    needsReconnect?: boolean
  }> => ipcRenderer.invoke('debugger:get-variables-list', variableIndexes),

  debuggerSetVariable: (
    variableIndex: number,
    force: boolean,
    valueBuffer?: Uint8Array,
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('debugger:set-variable', variableIndex, force, valueBuffer),

  debuggerConnect: (
    connectionType: 'tcp' | 'rtu' | 'websocket',
    connectionParams: {
      ipAddress?: string
      port?: string
      baudRate?: number
      slaveId?: number
      jwtToken?: string
    },
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('debugger:connect', connectionType, connectionParams),

  debuggerDisconnect: (): Promise<{ success: boolean }> => ipcRenderer.invoke('debugger:disconnect'),

  debuggerReadIecMetadata: (
    projectPath: string,
    boardTarget: string,
  ): Promise<{ success: boolean; data?: IecDebugMetadata; error?: string }> =>
    ipcRenderer.invoke('debugger:read-iec-metadata', projectPath, boardTarget),

  debuggerGetIecCapabilities: (): Promise<{ success: boolean; data?: number; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-capabilities'),

  debuggerGetIecStatus: (): Promise<{ success: boolean; data?: IecDebugStatus; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-status'),

  debuggerSetIecBreakpoint: (statementId: number, enabled: boolean): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-set-breakpoint', statementId, enabled),

  debuggerSetIecBreakpointEx: (
    breakpoint: IecDebugBreakpoint,
    enabled: boolean,
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-set-breakpoint-ex', breakpoint, enabled),

  debuggerClearIecBreakpoints: (): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-clear-breakpoints'),

  debuggerResumeIec: (mode: IecDebugResumeMode): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-resume', mode),

  debuggerGetIecCallStack: (): Promise<{ success: boolean; data?: IecDebugFrame[]; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-call-stack'),

  debuggerReadIecVariable: (
    id: number,
    type: number,
  ): Promise<{ success: boolean; data?: IecDebugVariableValue; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-read-variable', id, type),

  debuggerReadIecVariables: (
    variables: IecDebugVariableRequest[],
  ): Promise<{ success: boolean; data?: IecDebugVariableBatchValue[]; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-read-variables', variables),

  debuggerModifyIecVariable: (
    operation: 'write' | 'force' | 'unforce',
    id: number,
    type: number,
    value?: Uint8Array,
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('debugger:iec-modify-variable', operation, id, type, value),

  // ===================== RUNTIME API METHODS =====================
  runtimeGetUsersInfo: (ipAddress: string): Promise<{ hasUsers: boolean; error?: string }> =>
    ipcRenderer.invoke('runtime:get-users-info', ipAddress),
  runtimeCreateUser: (
    ipAddress: string,
    username: string,
    password: string,
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('runtime:create-user', ipAddress, username, password),
  runtimeLogin: (
    ipAddress: string,
    username: string,
    password: string,
  ): Promise<{ success: boolean; accessToken?: string; error?: string }> =>
    ipcRenderer.invoke('runtime:login', ipAddress, username, password),
  runtimeGetStatus: (
    ipAddress: string,
    jwtToken: string,
  ): Promise<{ success: boolean; status?: string; error?: string }> =>
    ipcRenderer.invoke('runtime:get-status', ipAddress, jwtToken),
  runtimeStartPlc: (ipAddress: string, jwtToken: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('runtime:start-plc', ipAddress, jwtToken),
  runtimeStopPlc: (ipAddress: string, jwtToken: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('runtime:stop-plc', ipAddress, jwtToken),
  runtimeGetCompilationStatus: (
    ipAddress: string,
    jwtToken: string,
  ): Promise<{
    success: boolean
    data?: { status: string; logs: string[]; exit_code: number | null }
    error?: string
  }> => ipcRenderer.invoke('runtime:get-compilation-status', ipAddress, jwtToken),
  runtimeGetLogs: (ipAddress: string, jwtToken: string): Promise<{ success: boolean; logs?: string; error?: string }> =>
    ipcRenderer.invoke('runtime:get-logs', ipAddress, jwtToken),
  runtimeClearCredentials: (): Promise<{ success: boolean }> => ipcRenderer.invoke('runtime:clear-credentials'),
  onRuntimeTokenRefreshed: (callback: (_event: IpcRendererEvent, newToken: string) => void) => {
    ipcRenderer.on('runtime:token-refreshed', callback)
    return () => ipcRenderer.removeListener('runtime:token-refreshed', callback)
  },
}
export default rendererProcessBridge
