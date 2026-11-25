// SPDX-License-Identifier: GPL-3.0-or-later
// Navigation activation pattern adapted from OpenPLC v4.3.0 lsp-shared/navigation.ts.
// Copyright (C) 2026 Autonomy / OpenPLC Project
import type { RootState } from '../store'
import type { SymbolTarget } from './project-symbols'

/** Called only by an actual navigation action, never while resolving a hover/preview. */
export function navigateProjectSymbol(getState: () => RootState, target: SymbolTarget): boolean {
  const state = getState()
  const project = state.project.data
  const destinationName = target.kind === 'gvl' || target.kind === 'resource' ? 'Resource' : target.name
  const existing =
    state.editor.meta.name === destinationName
      ? state.editor
      : state.editors.find((e) => e.meta.name === destinationName)
  const draft =
    existing && 'variable' in existing && existing.variable.display === 'code' ? existing.variable.code : undefined
  if (target.kind === 'gvl' || target.kind === 'resource') {
    if (target.kind === 'gvl' && !project.globalVariableLists?.some((l) => l.name === target.name)) return false
    state.sharedWorkspaceActions.openFile({
      name: 'Resource',
      path: '/project.json',
      elementType: { type: 'resource' },
    })
    getState().editorActions.selectGlobalVariableList(target.kind === 'gvl' ? target.name : undefined)
    const model = getState().editor
    if (target.kind === 'resource' && model.type === 'plc-resource' && model.variable.display === 'table') {
      const row = project.configuration.resource.globalVariables.findIndex((v) => v.name === target.member)
      getState().editorActions.updateModelVariables({ display: 'table', selectedRow: row })
    }
  } else if (target.kind === 'datatype') {
    const type = project.dataTypes.find((t) => t.name === target.name)
    if (!type) return false
    state.sharedWorkspaceActions.openFile({
      name: type.name,
      path: '/project.json',
      elementType: { type: 'data-type', derivation: type.derivation },
    })
    const model = getState().editor
    if (model.type === 'plc-datatype' && model.structure.display !== 'code' && type.derivation === 'structure')
      getState().editorActions.updateModelStructure({
        selectedRow: type.variable.findIndex((v) => v.name === target.member),
      })
  } else {
    const pou = project.pous.find((p) => p.data.name === target.name)
    if (!pou) return false
    state.sharedWorkspaceActions.openFile({
      name: pou.data.name,
      path: `/pous/${pou.type === 'program' ? 'programs' : pou.type === 'function' ? 'functions' : 'function-blocks'}/${pou.data.name}.json`,
      elementType: { type: pou.type, language: pou.data.language },
    })
    const model = getState().editor
    if (
      target.member &&
      (model.type === 'plc-textual' || model.type === 'plc-graphical') &&
      model.variable.display === 'table'
    )
      getState().editorActions.updateModelVariables({
        display: 'table',
        classFilter: 'All',
        selectedRow: pou.data.variables.findIndex((v) => v.name === target.member),
      })
  }
  if (draft !== undefined) getState().editorActions.updateModelVariables({ display: 'code', code: draft })
  // A declaration already open in code mode keeps its draft and view. Focus the
  // matching declaration after the destination has mounted, without replacing it.
  window.requestAnimationFrame(() =>
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent('openplc-symbol-navigation', { detail: target }))
      if (target.kind === 'gvl' && target.member) {
        const label = `name ${target.name}.${target.member}`
        const input = Array.from(document.querySelectorAll<HTMLInputElement>('input[aria-label]')).find(
          (el) => el.getAttribute('aria-label') === label,
        )
        input?.scrollIntoView({ block: 'nearest' })
        input?.focus()
      }
    }),
  )
  return true
}
