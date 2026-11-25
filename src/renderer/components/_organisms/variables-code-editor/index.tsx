import Editor, { OnMount } from '@monaco-editor/react'
import { openPLCStoreBase } from '@root/renderer/store'
import { registerProjectDefinitionAction, registerProjectSymbols } from '@root/renderer/utils/project-symbol-provider'
import { type editor as MonacoEditor } from 'monaco-editor'
import { useEffect, useRef, useState } from 'react'

interface VariablesCodeEditorProps {
  code: string
  onCodeChange: (code: string) => void
  shouldUseDarkMode: boolean
  readOnly?: boolean
  symbolScope?: string
}

const VariablesCodeEditor = ({
  code,
  onCodeChange,
  shouldUseDarkMode,
  readOnly = false,
  symbolScope,
}: VariablesCodeEditorProps) => {
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [height, setHeight] = useState(1000)
  const [width, setWidth] = useState(1000)
  const [api, setApi] = useState<Parameters<OnMount>[1]>()
  useEffect(() => {
    const model = editorRef.current?.getModel()
    if (!api || !model || !symbolScope) return
    const registration = registerProjectSymbols(api, model, symbolScope, 'st', openPLCStoreBase.getState, true)
    const action = registerProjectDefinitionAction(api, editorRef.current!)
    return () => {
      registration.dispose()
      action.dispose()
    }
  }, [api, symbolScope])

  useEffect(() => {
    const navigate = (event: Event) => {
      const target = (event as CustomEvent<{ member?: string; name: string }>).detail
      const editor = editorRef.current
      const model = editor?.getModel()
      if (!editor || !model) return
      const name = target.member ?? target.name
      const line = model
        .getLinesContent()
        .findIndex((text) => new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text))
      if (line < 0) return
      editor.setPosition({ lineNumber: line + 1, column: 1 })
      editor.revealLineInCenter(line + 1)
      editor.focus()
    }
    window.addEventListener('openplc-symbol-navigation', navigate)
    return () => window.removeEventListener('openplc-symbol-navigation', navigate)
  }, [])

  const handleEditorDidMount: OnMount = (editor, monaco) => {
    editorRef.current = editor
    setApi(monaco)
    editor.layout()
  }

  // Workaround to dynamically adjust the editor layout on container resize.
  // This issue occurs in older Electron/Chromium versions that don't properly handle layout updates.
  // Updating Electron may fix the issue by including a newer Chromium with improved resize handling.

  // https://issues.chromium.org/issues/391393420

  useEffect(() => {
    if (!containerRef.current) return

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect
        setWidth(width)
        setHeight(height)
        editorRef.current?.layout({ width, height })
      }
    })

    resizeObserver.observe(containerRef.current)

    return () => resizeObserver.disconnect()
  }, [])

  return (
    <div
      ref={containerRef}
      aria-label='Variable Code Editor Container'
      className='nokey h-full w-full'
      style={{ overflow: 'hidden' }}
    >
      <Editor
        height={height}
        width={width}
        language='st'
        defaultValue={''}
        value={code}
        onMount={handleEditorDidMount}
        onChange={(value) => onCodeChange(value ?? '')}
        options={{
          readOnly,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          wordWrap: 'on',
          fontSize: 14,
          tabSize: 2,
        }}
        theme={shouldUseDarkMode ? 'openplc-dark' : 'openplc-light'}
      />
    </div>
  )
}

export { VariablesCodeEditor }
