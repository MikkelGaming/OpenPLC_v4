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
