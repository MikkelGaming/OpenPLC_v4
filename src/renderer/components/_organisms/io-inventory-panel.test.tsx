/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import { IoInventoryPanel } from './io-inventory-panel'

const mockSetLayout = jest.fn()
const mockState = {
  project: {
    meta: { path: '/unsaved-project' },
    data: { configuration: { resource: { globalVariables: [] } }, pous: [] },
  },
  deviceDefinitions: { configuration: { deviceBoard: 'Eurosonic_Gen2_8KW', runtimeIpAddress: '192.168.200.159' } },
  deviceActions: { setIoLayout: mockSetLayout },
  editors: [],
  editor: { meta: { name: 'unsaved' } },
}
jest.mock('@root/renderer/store', () => ({
  useOpenPLCStore: (select: (state: typeof mockState) => unknown) => select(mockState),
  openPLCStoreBase: { getState: () => mockState },
}))
jest.mock('@root/renderer/components/_molecules/modal', () => ({
  Modal: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role='dialog'>{children}</div> : null,
  ModalContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ModalTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}))
jest.mock('@root/renderer/utils/io-observation', () => ({
  beginIoObservation: () => 1,
  cancelIoObservation: jest.fn(),
  clearIoObservation: jest.fn(),
  finishIoObservation: jest.fn(),
  getIoObservation: () => undefined,
}))
const read = jest.fn()
const rescan = jest.fn()
const inventory = () => ({
  host: '192.168.200.159',
  readAt: Date.now(),
  verified: true,
  modules: Array.from({ length: 7 }, (_, i) => ({
    slot: i + 1,
    type: i === 1 ? 1 : 0,
  })),
})
beforeEach(() => {
  jest.clearAllMocks()
  Object.defineProperty(window, 'bridge', {
    configurable: true,
    value: { readIoInventory: read, rescanIoHardware: rescan },
  })
  read.mockResolvedValue({ success: true, inventory: inventory() })
  rescan.mockResolvedValue({ success: true, inventory: inventory(), addedSlots: [2], plcOnlySlots: [2] })
})
it('offers one hardware button; opening and cancelling never sends a command', () => {
  render(<IoInventoryPanel />)
  expect(screen.queryByText('Scan and activate…')).toBeNull()
  fireEvent.click(screen.getByText('Read hardware…'))
  expect(screen.getByRole('dialog').textContent).toContain('current PLC output values')
  fireEvent.click(screen.getByText('Cancel'))
  expect(read).not.toHaveBeenCalled()
  expect(rescan).not.toHaveBeenCalled()
  expect(mockSetLayout).not.toHaveBeenCalled()
})
it('keeps reading separate from activation and preserves project state', async () => {
  const before = JSON.stringify(mockState)
  render(<IoInventoryPanel />)
  fireEvent.click(screen.getByText('Read hardware…'))
  fireEvent.click(screen.getByText('Read inventory only'))
  await waitFor(() => expect(read).toHaveBeenCalledWith('192.168.200.159'))
  await screen.findByText(/verified inventory/)
  expect(rescan).not.toHaveBeenCalled()
  expect(mockSetLayout).not.toHaveBeenCalled()
  expect(JSON.stringify(mockState)).toBe(before)
})
it('activates only after explicit selection and displays the PLC-only slots', async () => {
  render(<IoInventoryPanel />)
  fireEvent.click(screen.getByText('Read hardware…'))
  fireEvent.click(screen.getByText('Scan and activate'))
  await screen.findByText(/Activated slots: 2/)
  expect(rescan).toHaveBeenCalledTimes(1)
  expect(read).not.toHaveBeenCalled()
  expect(mockSetLayout).not.toHaveBeenCalled()
  expect(screen.getByText(/Activated slots/).textContent).toContain('requires a generator restart')
})
it('blocks overlapping actions and invalidates an old snapshot on activation failure', async () => {
  render(<IoInventoryPanel />)
  fireEvent.click(screen.getByText('Read hardware…'))
  fireEvent.click(screen.getByText('Read inventory only'))
  await screen.findByText(/verified inventory/)
  let finish!: (value: unknown) => void
  rescan.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  fireEvent.click(screen.getByText('Read hardware…'))
  fireEvent.click(screen.getByText('Scan and activate'))
  expect(screen.getByText('Reading…').hasAttribute('disabled')).toBe(true)
  expect(screen.getByLabelText('IO generator IP').hasAttribute('disabled')).toBe(true)
  await act(async () => {
    finish({ success: false, error: 'No scan support' })
    await Promise.resolve()
  })
  await screen.findByText(/No scan support/)
  expect(screen.getByText('Use detected layout…').hasAttribute('disabled')).toBe(true)
  expect(mockSetLayout).not.toHaveBeenCalled()
})

async function readInventory() {
  fireEvent.click(screen.getByText('Read hardware…'))
  fireEvent.click(screen.getByText('Read inventory only'))
  await screen.findByText(/verified inventory/)
}

it('shows AO, DIO, AI, empty and unknown slots without inventing channels', async () => {
  const snapshot = inventory()
  snapshot.modules = [3, 1, 2, 0, 42, 0, 0].map((type, i) => ({ slot: i + 1, type }))
  read.mockResolvedValue({ success: true, inventory: snapshot })
  render(<IoInventoryPanel />)
  await readInventory()
  const rows = screen.getAllByRole('row').slice(1)
  expect(rows).toHaveLength(7)
  const names = ['ESX_AO4C_01', 'ESX_DIO8C_01', 'ESX_AI4C_01', 'Empty', 'Unknown type 42', 'Empty', 'Empty']
  rows.forEach((row, i) => expect(within(row).getAllByRole('cell')[2].textContent).toBe(names[i]))
  fireEvent.click(screen.getByLabelText('Show slot 2'))
  expect(screen.getByText('Ch 1: %IX120.0 / %QX120.0')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Show slot 5'))
  expect(screen.queryByText(/Ch 1:/)).toBeNull()
})

it('adopts only after confirmation, storing slot/type without changing project code', async () => {
  const before = JSON.stringify(mockState)
  render(<IoInventoryPanel />)
  await readInventory()
  fireEvent.click(screen.getByText('Use detected layout…'))
  fireEvent.click(screen.getByText('Cancel'))
  expect(mockSetLayout).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Use detected layout…'))
  fireEvent.click(screen.getByText('Use layout'))
  expect(mockSetLayout).toHaveBeenCalledTimes(1)
  expect(mockSetLayout).toHaveBeenCalledWith(inventory().modules)
  expect(JSON.stringify(mockState)).toBe(before)
  expect(read).toHaveBeenCalledTimes(1)
  expect(rescan).not.toHaveBeenCalled()
})

it('invalidates inventory when the target IP changes without starting another read', async () => {
  render(<IoInventoryPanel />)
  await readInventory()
  fireEvent.change(screen.getByLabelText('IO generator IP'), { target: { value: '192.168.200.240' } })
  expect(screen.getByText('Use detected layout…').hasAttribute('disabled')).toBe(true)
  expect(screen.getByText(/No hardware read yet/)).toBeTruthy()
  expect(read).toHaveBeenCalledTimes(1)
  expect(rescan).not.toHaveBeenCalled()
})

it('does not allow adopting an ambiguous all-zero read', async () => {
  read.mockResolvedValue({
    success: true,
    inventory: {
      ...inventory(),
      verified: false,
      modules: Array.from({ length: 7 }, (_, i) => ({ slot: i + 1, type: 0 })),
    },
  })
  render(<IoInventoryPanel />)
  fireEvent.click(screen.getByText('Read hardware…'))
  fireEvent.click(screen.getByText('Read inventory only'))
  await screen.findByText(/empty hardware and unsupported firmware cannot be distinguished/)
  expect(screen.getByText('Use detected layout…').hasAttribute('disabled')).toBe(true)
})

it('expires snapshots after 30 seconds without polling or allowing a pending adoption', async () => {
  jest.useFakeTimers()
  try {
    const view = render(<IoInventoryPanel />)
    await readInventory()
    fireEvent.click(screen.getByText('Use detected layout…'))
    act(() => jest.advanceTimersByTime(31000))
    expect(screen.getByText(/snapshot expired/)).toBeTruthy()
    expect(screen.getByText('Use layout').hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByText('Use layout'))
    expect(mockSetLayout).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(rescan).not.toHaveBeenCalled()
    view.unmount()
  } finally {
    jest.useRealTimers()
  }
})

it('keeps old rows but disables adoption after a failed inventory-only refresh', async () => {
  render(<IoInventoryPanel />)
  await readInventory()
  read.mockResolvedValue({ success: false, error: 'Inventory read timeout' })
  fireEvent.click(screen.getByText('Read hardware…'))
  fireEvent.click(screen.getByText('Read inventory only'))
  await screen.findByText(/IO operation failed: Inventory read timeout/)
  expect(screen.getByText('ESX_DIO8C_01')).toBeTruthy()
  expect(screen.getAllByText('Not verified')).toHaveLength(7)
  expect(screen.getByText('Use detected layout…').hasAttribute('disabled')).toBe(true)
  expect(mockSetLayout).not.toHaveBeenCalled()
  expect(rescan).not.toHaveBeenCalled()
})

it('ignores a late inventory response after switching projects', async () => {
  let finish!: (value: unknown) => void
  read.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const originalPath = mockState.project.meta.path
  const view = render(<IoInventoryPanel />)
  try {
    fireEvent.click(screen.getByText('Read hardware…'))
    fireEvent.click(screen.getByText('Read inventory only'))
    expect(read).toHaveBeenCalledTimes(1)
    mockState.project.meta.path = '/other-project'
    view.rerender(<IoInventoryPanel />)
    await act(async () => {
      finish({ success: true, inventory: inventory() })
      await Promise.resolve()
    })
    expect(screen.getByText(/No hardware read yet/)).toBeTruthy()
    expect(screen.getByText('Use detected layout…').hasAttribute('disabled')).toBe(true)
    expect(mockSetLayout).not.toHaveBeenCalled()
    expect(rescan).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    mockState.project.meta.path = originalPath
  }
})
