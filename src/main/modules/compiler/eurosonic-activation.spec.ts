import { ModbusTcpClient } from '../modbus/modbus-client'
import {
  getEurosonicProgramMd5,
  readEurosonicDiagnostic,
  requestEurosonicControl,
  verifyEurosonicActivation,
} from './eurosonic-activation'

jest.mock('../modbus/modbus-client')

const expected = 'a'.repeat(32)
const other = 'b'.repeat(32)
const connect = jest.fn()
const disconnect = jest.fn()
const getMd5Hash = jest.fn()
const originalFetch = global.fetch

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  connect.mockReset().mockResolvedValue(undefined)
  getMd5Hash.mockReset().mockResolvedValue(expected)
  jest.mocked(ModbusTcpClient).mockImplementation(() => ({ connect, disconnect, getMd5Hash }) as never)
})

afterEach(() => {
  jest.useRealTimers()
  global.fetch = originalFetch
})

test('reads the program identity rather than the different payload checksum', () => {
  const binary = Buffer.alloc(1056)
  binary.writeUInt32LE(0xcafebabe, 8)
  binary.writeUInt32LE(32, 12)
  binary.fill(0xcc, 48, 64)
  binary.write(expected.toUpperCase(), 65, 'ascii')
  expect(getEurosonicProgramMd5(binary)).toBe(expected)
  binary.fill(0, 65, 97)
  expect(() => getEurosonicProgramMd5(binary)).toThrow('program MD5')
  expect(() => getEurosonicProgramMd5(Buffer.alloc(10))).toThrow('header')
})

test('waits for the new identity and closes every connection', async () => {
  getMd5Hash.mockResolvedValueOnce(other).mockResolvedValueOnce(expected.toUpperCase())
  const result = verifyEurosonicActivation('test-host', expected)
  await jest.advanceTimersByTimeAsync(500)
  await result
  expect(getMd5Hash).toHaveBeenCalledTimes(2)
  expect(disconnect).toHaveBeenCalledTimes(2)
})

test('reports a bounded failure when the old program remains installed', async () => {
  getMd5Hash.mockResolvedValue(other)
  const result = expect(verifyEurosonicActivation('test-host', expected, 1000)).rejects.toThrow(
    'No automatic retry was started',
  )
  await jest.advanceTimersByTimeAsync(1000)
  await result
  expect(getMd5Hash).toHaveBeenCalledTimes(2)
  expect(disconnect).toHaveBeenCalledTimes(2)
})

test('reconnects after a transient connection error during flash programming', async () => {
  connect.mockRejectedValueOnce(new Error('restarting'))
  const result = verifyEurosonicActivation('test-host', expected)
  await jest.advanceTimersByTimeAsync(500)
  await result
  expect(disconnect).toHaveBeenCalledTimes(2)
})

test('disconnects and reports persistent read errors', async () => {
  getMd5Hash.mockRejectedValue(new Error('read timeout'))
  const result = expect(verifyEurosonicActivation('test-host', expected, 1000)).rejects.toThrow('read timeout')
  await jest.advanceTimersByTimeAsync(1000)
  await result
  expect(disconnect).toHaveBeenCalledTimes(2)
})

test.each(['plcstop', 'plcstart'] as const)('rejects an HTTP failure from %s', async (command) => {
  const cancel = jest.fn().mockResolvedValue(undefined)
  global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503, body: { cancel } })
  await expect(requestEurosonicControl('test-host', command, 1000)).rejects.toThrow('HTTP 503')
  expect(cancel).toHaveBeenCalledTimes(1)
})

test('does not wait for the legacy stop response body with incorrect Content-Length', async () => {
  const cancel = jest.fn().mockResolvedValue(undefined)
  const text = jest.fn()
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, body: { cancel }, text })
  await requestEurosonicControl('test-host', 'plcstop', 1000)
  expect(text).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
})

test('reads the last generator fault even when the PLC is in SafeOp', async () => {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: () =>
      Promise.resolve({
        mode: 0x10,
        fault: { reason: 2, task: 'BACKEND_TASK', limitMs: 100, build: expected, pending: true },
      }),
  })

  await expect(readEurosonicDiagnostic('192.0.2.1')).resolves.toBe(
    `Generator in SafeOp. Last generator fault: Cycle deadline exceeded (task BACKEND_TASK, cycle limit 100 ms, PLC build ${expected}, saved in RTC, LittleFS archive pending).`,
  )
  expect(global.fetch).toHaveBeenCalledWith(new URL('http://192.0.2.1/api/plcdiagnostics'), expect.anything())
})

test('ignores missing or malformed diagnostics on old controllers', async () => {
  global.fetch = jest
    .fn()
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ mode: 0x08, fault: { reason: 100 } }),
    })
  await expect(readEurosonicDiagnostic('192.0.2.1')).resolves.toBeUndefined()
  await expect(readEurosonicDiagnostic('192.0.2.1')).resolves.toBeUndefined()
})

test('propagates control transport failures', async () => {
  global.fetch = jest.fn().mockRejectedValue(new Error('connection refused'))
  await expect(requestEurosonicControl('test-host', 'plcstop', 1000)).rejects.toThrow('connection refused')
})
