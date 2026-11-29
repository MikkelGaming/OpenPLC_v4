import type * as Monaco from 'monaco-editor'

import type { RootState } from '../store'
import { projectSymbolContext } from './project-symbol-context'
import { navigateProjectSymbol } from './project-symbol-navigation'
import { completeProjectSymbols, resolveProjectSymbol, symbolAccess, type SymbolTarget } from './project-symbols'

/** F12 is already owned by the application's perspective switch. */
export function registerProjectDefinitionAction(api: typeof Monaco, editor: Monaco.editor.IStandaloneCodeEditor) {
  return editor.addAction({
    id: 'openplc.goToDefinition',
    label: 'Go to PLC Definition',
    keybindings: [api.KeyMod.CtrlCmd | api.KeyCode.F12],
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.1,
    // Monaco registers this as an Action2 command, not an editor.getAction entry.
    run: () => editor.trigger('openplc', 'editor.action.revealDefinition', {}),
  })
}

/** Each registration owns exactly one source model. No suggestions leak across open POUs. */
export function registerProjectSymbols(
  api: typeof Monaco,
  source: Monaco.editor.ITextModel,
  pouName: string,
  language: 'st' | 'il' | 'cpp',
  getState: () => RootState,
  declarations = false,
) {
  const mirrors = new Map<string, { model: Monaco.editor.ITextModel; target: SymbolTarget }>()
  const owns = (model: Monaco.editor.ITextModel) => model === source
  const cpp = language === 'cpp'
  const completion = api.languages.registerCompletionItemProvider(language, {
    triggerCharacters: ['.'],
    provideCompletionItems(model, position) {
      if (!owns(model)) return { suggestions: [] }
      const access = symbolAccess(model.getValue(), model.getOffsetAt(position), cpp)
      if (access === undefined) return { suggestions: [] }
      const word = model.getWordUntilPosition(position)
      const range = new api.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
      return {
        suggestions: completeProjectSymbols(projectSymbolContext(getState()), pouName, access, cpp)
          .filter((s) => declarations || s.kind !== 'function')
          .map((s) => ({
            label: s.name,
            insertText: s.name,
            detail: s.detail,
            documentation: s.documentation,
            kind:
              s.kind === 'module'
                ? api.languages.CompletionItemKind.Module
                : s.kind === 'type'
                  ? api.languages.CompletionItemKind.Struct
                  : s.kind === 'function'
                    ? api.languages.CompletionItemKind.Function
                    : api.languages.CompletionItemKind.Variable,
            range,
          })),
      }
    },
  })
  const definition = api.languages.registerDefinitionProvider(language, {
    provideDefinition(model, position) {
      if (!owns(model)) return null
      const access = symbolAccess(model.getValue(), model.getOffsetAt(position), cpp, true)
      if (!access) return null
      const symbol = resolveProjectSymbol(projectSymbolContext(getState()), pouName, access, cpp)
      if (!symbol) return null
      const key = JSON.stringify(symbol.target)
      let mirror = mirrors.get(key)
      const preview = `${symbol.name} : ${symbol.detail};\n${symbol.documentation ? `(* ${symbol.documentation} *)` : ''}`
      if (!mirror) {
        const uri = api.Uri.from({
          scheme: 'openplc-definition',
          path: `/${encodeURIComponent(source.uri.toString())}/${encodeURIComponent(key)}.st`,
        })
        mirror = { model: api.editor.createModel(preview, 'st', uri), target: symbol.target }
        mirrors.set(key, mirror)
      } else if (mirror.model.getValue() !== preview) mirror.model.setValue(preview)
      return { uri: mirror.model.uri, range: new api.Range(1, 1, 1, symbol.name.length + 1) }
    },
  })
  // As in upstream, provider lookup is pure. Only the editor opener navigates.
  const opener = api.editor.registerEditorOpener({
    openCodeEditor(_editor, resource) {
      const mirror = [...mirrors.values()].find((m) => m.model.uri.toString() === resource.toString())
      return mirror ? navigateProjectSymbol(getState, mirror.target) : false
    },
  })
  return {
    dispose() {
      completion.dispose()
      definition.dispose()
      opener.dispose()
      for (const item of mirrors.values()) item.model.dispose()
      mirrors.clear()
    },
  }
}
