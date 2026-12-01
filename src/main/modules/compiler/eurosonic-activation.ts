import { ModbusTcpClient } from '../modbus/modbus-client'
import { validateEurosonicPlcBinary } from './eurosonic-plc-binary'

export function getEurosonicProgramMd5(binary: Buffer): string {
  const validation = validateEurosonicPlcBinary(binary)
  if (!validation.valid) throw new Error(validation.reason)
  // Firmware header: byte 64 is the debug flag, followed by the program MD5.
  // This is the project identity, not the payload checksum at bytes 48..63.
  const md5 = binary.subarray(65, 97).toString('ascii')
  if (!/^[a-fA-F0-9]{32}$/.test(md5)) throw new Error('PLC binary has no valid program MD5.')
  return md5.toLowerCase()
}

export async function requestEurosonicControl(host: string, command: 'plcstop' | 'plcstart', timeoutMs: number) {
  const response = await fetch(`http://${host}/api/${command}`, { signal: AbortSignal.timeout(timeoutMs) })
  // Older firmware has an incorrect Content-Length on plcstop. Only consume
  // the status; waiting for that response body would incorrectly time out.
  await response.body?.cancel()
  if (!response.ok) throw new Error(`/${command} failed (HTTP ${response.status}).`)
}

const faultReasons = [
  'Stack overflow',
  'Cycle deadline exceeded',
  'CPU fault',
  'Hardware watchdog reset',
  'Memory allocation failed',
]

export async function readEurosonicDiagnostic(host: string): Promise<string | undefined> {
  try {
    const response = await fetch(new URL('/api/plcdiagnostics', `http://${host}`), {
      signal: AbortSignal.timeout(1000),
      redirect: 'error',
    })
    if (!response.ok) return
    const result: unknown = await response.json()
    if (!result || typeof result !== 'object') return
    const { mode, fault } = result as Record<string, unknown>
    if (!Number.isInteger(mode) || !fault || typeof fault !== 'object') return
    const { reason: code, task, limitMs, pc, build, pending } = fault as Record<string, unknown>
    if (typeof code !== 'number' || !Number.isInteger(code)) return
    const reason = faultReasons[code - 1]
    if (!reason) return

    const details: string[] = []
    if (typeof task === 'string' && /^[a-zA-Z0-9_-]{1,23}$/.test(task)) details.push(`task ${task}`)
    if (code === 2 && typeof limitMs === 'number' && Number.isInteger(limitMs) && limitMs > 0)
      details.push(`cycle limit ${limitMs} ms`)
    if (typeof pc === 'string' && /^[a-f0-9]{8}$/.test(pc) && pc !== '00000000') details.push(`PC 0x${pc}`)
    if (typeof build === 'string' && /^[a-f0-9]{32}$/.test(build) && !/^0+$/.test(build))
      details.push(`PLC build ${build}`)
    if (pending === true) details.push('saved in RTC, LittleFS archive pending')
    const state = mode === 0x10 ? 'Generator in SafeOp. ' : ''
    return `${state}Last generator fault: ${reason}${details.length ? ` (${details.join(', ')})` : ''}.`
  } catch {
    // A controller with earlier firmware can respond without a diagnostics API.
    return undefined
  }
}

export async function verifyEurosonicActivation(host: string, expectedMd5: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let detail = 'Target did not respond.'
  while (Date.now() < deadline) {
    const client = new ModbusTcpClient({ host, port: 502, timeout: Math.min(1000, deadline - Date.now()) })
    try {
      await client.connect()
      const actualMd5 = (await client.getMd5Hash()).toLowerCase()
      if (actualMd5 === expectedMd5.toLowerCase()) return
      detail = `Target program: ${actualMd5}; expected: ${expectedMd5}.`
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
    } finally {
      client.disconnect()
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(500, deadline - Date.now()))))
  }
  throw new Error(
    `PLC program activation was not confirmed. The transfer completed, but the target did not report the new program. ${detail} Check generator firmware and PLC task/stack diagnostics. No automatic retry was started.`,
  )
}
