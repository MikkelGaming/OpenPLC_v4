import { WarningIcon } from '@root/renderer/assets/icons/interface/Warning'
import { BasicNodeData } from '@root/renderer/components/_atoms/graphical-editor/ladder/utils/types'
import { toast } from '@root/renderer/components/_features/[app]/toast/use-toast'
import { useOpenPLCStore } from '@root/renderer/store'
import { RungLadderState } from '@root/renderer/store/slices'
import { dataTypeReferences } from '@root/renderer/utils/data-type-references'
import { PLCVariable } from '@root/types/PLC'
import { PLCPou } from '@root/types/PLC/open-plc'
import { useState } from 'react'

import { Modal, ModalContent, ModalTitle } from '../../_molecules/modal'

const compareVariableTypes = (type1: PLCVariable['type'], type2: PLCVariable['type']): boolean => {
  if (type1.definition !== type2.definition) return false

  if (type1.definition === 'array' && type2.definition === 'array') {
    if (type1.value.toLowerCase() !== type2.value.toLowerCase()) return false
    if (type1.data.dimensions.length !== type2.data.dimensions.length) return false
    return type1.data.dimensions.every((dim1, idx) => dim1.dimension === type2.data.dimensions[idx].dimension)
  }

  return type1.value.toLowerCase() === type2.value.toLowerCase()
}

export type DeletePou = {
  type: 'pou'
  file: string
  path: string
  pou: PLCPou
}

export type DeleteDatatype = {
  type: 'datatype'
  file: string
  path: string
  confirmedReferences?: string
}

export type DeleteLadderRung = {
  type: 'ladder-rung'
  file: string
  path: string
  pou: PLCPou
  rung: RungLadderState
}

export type ConfirmDeleteModalProps = {
  isOpen: boolean
  data: DeletePou | DeleteDatatype | DeleteLadderRung
}

const ConfirmDeleteElementModal = ({ isOpen, data, ...rest }: ConfirmDeleteModalProps) => {
  const store = useOpenPLCStore()
  const references =
    data.type === 'datatype' ? dataTypeReferences(data.file, store.project, [...store.editors, store.editor]) : []
  const referenceKey = JSON.stringify(references)
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null)
  const {
    editor,
    projectActions: { deleteVariable },
    ladderFlowActions: { removeRung },
    editorActions: { updateModelVariables },
    modalActions: { onOpenChange, closeModal },
    sharedWorkspaceActions: { closeFile },
  } = store
  const deletePouAction = store.pouActions.delete
  const deleteDatatypeAction = store.datatypeActions.delete

  const handleDeleteLadderRung = (data: DeleteLadderRung) => {
    const { pou, rung } = data
    if (Array.isArray(rung.nodes)) {
      /**
       * Remove the variable associated with the block node
       * If the editor is a graphical editor and the variable display is set to table, update the model variables
       * If the variable is the selected row, set the selected row to -1
       *
       * !IMPORTANT: This function must be used inside of components, because the functions deleteVariable and updateModelVariables are just available at the useOpenPLCStore hook
       * -- This block of code references at project:
       *    -- src/renderer/components/_molecules/rung/body.tsx
       *    -- src/renderer/components/_molecules/menu-bar/modals/delete-confirmation-modal.tsx
       *    -- src/renderer/components/_organisms/workspace-activity-bar/ladder-toolbox.tsx
       *    -- src/renderer/components/_molecules/graphical-editor/fbd/index.tsx
       */
      const blockNodes = rung.nodes.filter((node) => node.type === 'block')

      if (blockNodes.length > 0) {
        let variables: PLCVariable[] = []
        if (pou) variables = [...pou.data.variables] as PLCVariable[]

        blockNodes.forEach((blockNode) => {
          const variableData = (blockNode.data as BasicNodeData)?.variable
          if (!variableData?.name) return

          const variableIndex = variables.findIndex((variable) => {
            if (variable.name.toLowerCase() !== variableData.name.toLowerCase()) return false
            if ('type' in variableData && variableData.type) {
              return compareVariableTypes(variable.type, variableData.type as PLCVariable['type'])
            }
            return true
          })

          if (variableIndex !== -1) {
            deleteVariable({
              rowId: variableIndex,
              scope: 'local',
              associatedPou: editor.meta.name,
            })
            variables.splice(variableIndex, 1)
          }

          if (
            editor.type === 'plc-graphical' &&
            editor.variable.display === 'table' &&
            parseInt(editor.variable.selectedRow, 10) === variableIndex
          ) {
            updateModelVariables({ display: 'table', selectedRow: -1 })
          }
        })
      }

      removeRung(editor.meta.name, rung.id)

      toast({
        title: 'Rung deleted success!',
        description: 'Your rung was successfully deleted.',
        variant: 'default',
      })
    }
  }

  const handleDeleteDatatype = async (data: DeleteDatatype) => {
    const { file: targetLabel } = data

    const res = await deleteDatatypeAction({
      ...data,
      confirmedReferences: confirmedKey === referenceKey ? referenceKey : undefined,
    })
    if (!res.success) {
      toast({
        title: res.error?.title || 'Error deleting datatype',
        description: res.error?.description || 'An error occurred while deleting the datatype. Please try again.',
        variant: 'fail',
      })
      return
    }

    closeFile(targetLabel)
    toast({
      title: 'Datatype deleted success!',
      description: `Datatype "${targetLabel}" was successfully deleted.`,
      variant: 'default',
    })
  }

  const handleDeletePou = async (data: DeletePou) => {
    const { file: targetLabel } = data

    const res = await deletePouAction(data)
    if (!res.success) {
      toast({
        title: res.error?.title || 'Error deleting POU',
        description: res.error?.description || 'An error occurred while deleting the POU. Please try again.',
        variant: 'fail',
      })
      return
    }

    closeFile(targetLabel)
    toast({
      title: 'POU deleted success!',
      description: `POU "${targetLabel}" was successfully deleted.`,
      variant: 'default',
    })
  }

  const handleDeleteElement = async (): Promise<void> => {
    try {
      switch (data.type) {
        case 'pou': {
          await handleDeletePou(data)
          break
        }
        case 'datatype': {
          await handleDeleteDatatype(data)
          break
        }
        case 'ladder-rung': {
          handleDeleteLadderRung(data)
          break
        }
        default:
          throw new Error('Unknown element type')
      }
    } catch (_error) {
      toast({
        title: 'Error deleting element',
        description: 'An error occurred while deleting the element. Please try again.',
        variant: 'fail',
      })
    }

    handleCloseModal()
  }

  const handleCloseModal = () => {
    setConfirmedKey(null)
    closeModal()
  }

  return (
    <Modal
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          handleCloseModal()
        }
        onOpenChange('confirm-delete-element', open)
      }}
      {...rest}
    >
      <ModalContent
        className={`flex max-h-[80vh] ${references.length ? 'w-[520px]' : 'w-[300px]'} select-none flex-col items-center justify-evenly overflow-y-auto rounded-lg`}
      >
        <ModalTitle className='sr-only'>Delete {data.file}</ModalTitle>
        <div className='flex select-none flex-col items-center gap-6'>
          <WarningIcon className='mr-2 mt-2 h-[73px] w-[73px]' />
          <div>
            <p className='text-m w-full text-center font-bold text-gray-600 dark:text-neutral-100'>
              Are you sure you want to delete this item?
            </p>
            {references.length > 0 && (
              <div className='mt-3 text-sm text-neutral-950 dark:text-neutral-100'>
                <p>
                  Data type "{data.file}" is still used. Deleting it leaves these references unresolved and may prevent
                  compilation.
                </p>
                <ul className='my-3 max-h-40 list-disc overflow-y-auto pl-5'>
                  {references.map((reference) => (
                    <li key={reference}>{reference}</li>
                  ))}
                </ul>
                <label className='flex items-start gap-2'>
                  <input
                    type='checkbox'
                    checked={confirmedKey === referenceKey}
                    onChange={(event) => setConfirmedKey(event.target.checked ? referenceKey : null)}
                  />
                  Delete this type despite these references
                </label>
              </div>
            )}
          </div>
          <div className='flex w-[200px] flex-col gap-1 space-y-2 text-sm'>
            <button
              onClick={() => void handleDeleteElement()}
              disabled={references.length > 0 && confirmedKey !== referenceKey}
              className='w-full rounded-lg bg-brand px-4 py-2 text-center font-medium text-white disabled:opacity-40'
            >
              Delete
            </button>
            <button
              onClick={handleCloseModal}
              className='w-full rounded-md bg-neutral-100 px-4 py-2 font-medium dark:bg-neutral-850 dark:text-neutral-100'
            >
              Cancel
            </button>
          </div>
        </div>
      </ModalContent>
    </Modal>
  )
}

export { ConfirmDeleteElementModal }
