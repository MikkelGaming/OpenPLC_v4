import type * as Monaco from 'monaco-editor'

import type { RootState } from '../store'
import { projectSymbolContext } from './project-symbol-context'
import { navigateProjectSymbol } from './project-symbol-navigation'
import { registerProjectDefinitionAction, registerProjectSymbols } from './project-symbol-provider'

function fixture() {
  const variable = {
    name: 'Lamp',
    class: 'local',
    type: { definition: 'base-type', value: 'bool' },
    location: '%QX120.6',
    documentation: '',
  }
  const state = {
    project: {
      data: {
        pous: [
          {
            type: 'program',
            data: {
              name: 'Main',
              variables: [variable],
              language: 'st',
              body: { language: 'st', value: '' },
              documentation: '',
            },
          },
        ],
        dataTypes: [],
        globalVariableLists: [{ name: 'GVL_IO', documentation: '', variables: [variable] }],
        configuration: { resource: { globalVariables: [], tasks: [], instances: [] } },
      },
    },
    editor: {
      type: 'plc-textual',
      meta: { name: 'Main' },
      variable: { display: 'code', code: 'VAR\nDraft : BOOL;\nEND_VAR' },
    },
    editors: [],
    libraries: { system: [], user: [] },
    sharedWorkspaceActions: {
      openFile: jest.fn(() => {
        state.editor.variable.code = 'stale project text'
      }),
    },
    editorActions: {
      selectGlobalVariableList: jest.fn(),
      updateModelVariables: jest.fn((value: { code: string }) => {
        state.editor.variable.code = value.code
      }),
      updateModelStructure: jest.fn(),
    },
  }
  return state as unknown as RootState
}

describe('project symbol integration', () => {
  it('dispatches the Monaco Action2 definition command without requiring getAction', () => {
    const trigger = jest.fn()
    let action!: Monaco.editor.IActionDescriptor
    const editor = {
      trigger,
      addAction: (value: Monaco.editor.IActionDescriptor) => {
        action = value
        return { dispose: jest.fn() }
      },
    } as unknown as Monaco.editor.IStandaloneCodeEditor
    registerProjectDefinitionAction(
      { KeyMod: { CtrlCmd: 2048 }, KeyCode: { F12: 70 } } as unknown as typeof Monaco,
      editor,
    )
    void action.run(editor)
    expect(trigger).toHaveBeenCalledWith('openplc', 'editor.action.revealDefinition', {})
    expect(action.keybindings).toEqual([2048 | 70])
  })
  it('reads live and inactive declarations without changing or saving the project', () => {
    const state = fixture()
    const before = JSON.stringify(state.project)
    const context = projectSymbolContext(state)
    expect(context.pous[0].data.variables.map((v) => v.name)).toEqual(['Draft'])
    expect(JSON.stringify(state.project)).toBe(before)
    const model = structuredClone(state.editor)
    state.editors = [model]
    state.editor = { type: 'available', meta: { name: '' } }
    expect(projectSymbolContext(state).pous[0].data.variables[0].name).toBe('Draft')
    state.project.data.globalVariableLists![0].variablesText = 'VAR_GLOBAL\nBroken'
    expect(projectSymbolContext(state).globalVariableLists![0].variables).toEqual([])
  })

  it('keeps the declaration draft when existing openFile restores older project text', () => {
    const state = fixture()
    const raf = jest.fn()
    const previous = global.window
    Object.defineProperty(global, 'window', { configurable: true, value: { requestAnimationFrame: raf } })
    try {
      expect(navigateProjectSymbol(() => state, { kind: 'pou', name: 'Main', member: 'Draft' })).toBe(true)
      expect(
        state.editor.type === 'plc-textual' && state.editor.variable.display === 'code' && state.editor.variable.code,
      ).toContain('Draft')
      expect(state.editorActions.updateModelVariables).toHaveBeenLastCalledWith({
        display: 'code',
        code: 'VAR\nDraft : BOOL;\nEND_VAR',
      })
      expect(navigateProjectSymbol(() => state, { kind: 'pou', name: 'Missing' })).toBe(false)
    } finally {
      Object.defineProperty(global, 'window', { configurable: true, value: previous })
    }
  })

  it('scopes providers to their source, resolves previews without navigation, and disposes mirrors', () => {
    const state = fixture()
    const source = {
      uri: { toString: () => 'file:///Main.st' },
      getValue: () => 'GVL_IO.Lamp',
      getOffsetAt: () => 9,
      getWordUntilPosition: () => ({ startColumn: 8, endColumn: 12 }),
    } as unknown as Monaco.editor.ITextModel
    let completion!: Monaco.languages.CompletionItemProvider
    let definition!: Monaco.languages.DefinitionProvider
    let opener!: Monaco.editor.ICodeEditorOpener
    const disposed = jest.fn()
    const modelDisposed = jest.fn()
    const api = {
      Range: class {
        constructor(
          public startLineNumber: number,
          public startColumn: number,
          public endLineNumber: number,
          public endColumn: number,
        ) {}
      },
      Uri: { from: (data: object) => ({ toString: () => JSON.stringify(data) }) },
      languages: {
        CompletionItemKind: { Module: 1, Struct: 2, Function: 3, Variable: 4 },
        registerCompletionItemProvider: (_language: string, provider: Monaco.languages.CompletionItemProvider) => {
          completion = provider
          return { dispose: disposed }
        },
        registerDefinitionProvider: (_language: string, provider: Monaco.languages.DefinitionProvider) => {
          definition = provider
          return { dispose: disposed }
        },
      },
      editor: {
        createModel: (text: string, _language: string, uri: Monaco.Uri) => ({
          uri,
          getValue: () => text,
          setValue: jest.fn(),
          dispose: modelDisposed,
        }),
        registerEditorOpener: (value: Monaco.editor.ICodeEditorOpener) => {
          opener = value
          return { dispose: disposed }
        },
      },
    } as unknown as typeof Monaco
    const registered = registerProjectSymbols(api, source, 'Main', 'st', () => state)
    const position = { lineNumber: 1, column: 10 } as Monaco.Position
    const token = {} as Monaco.CancellationToken
    const context = {} as Monaco.languages.CompletionContext
    expect(completion.provideCompletionItems({} as Monaco.editor.ITextModel, position, context, token)).toEqual({
      suggestions: [],
    })
    expect(definition.provideDefinition({} as Monaco.editor.ITextModel, position, token)).toBeNull()
    const suggestions = completion.provideCompletionItems(
      source,
      position,
      context,
      token,
    ) as Monaco.languages.CompletionList
    expect(suggestions.suggestions[0].label).toBe('Lamp')
    const location = definition.provideDefinition(source, position, token) as Monaco.languages.Location
    expect(location.uri.toString()).toContain('openplc-definition')
    expect(state.sharedWorkspaceActions.openFile).not.toHaveBeenCalled()
    expect(opener.openCodeEditor({} as Monaco.editor.ICodeEditor, { toString: () => 'unowned' } as Monaco.Uri)).toBe(
      false,
    )
    registered.dispose()
    expect(disposed).toHaveBeenCalledTimes(3)
    expect(modelDisposed).toHaveBeenCalledTimes(1)
  })
})
