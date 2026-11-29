/** @jest-environment node */
import { type AddressInfo, createServer, type Socket } from 'net'

import { scanIoInventory } from './io-inventory'

async function fixture(
  mode: 'normal' | 'empty' | 'exception' | 'invalid' | 'disconnect' | 'timeout',
  options: { types?: number[]; mutate?: (reply: Buffer, slot: number) => Buffer } = {},
) {
  const requests: Buffer[] = []
  const sockets: Socket[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.on('data', (req: Buffer) => {
      requests.push(req)
      if (mode === 'timeout') return
      if (mode === 'disconnect') {
        socket.destroy()
        return
      }
      const slot = req.readUInt16BE(0)
      const reply = Buffer.alloc(mode === 'exception' ? 9 : 11)
      reply.writeUInt16BE(mode === 'invalid' ? 99 : slot, 0)
      reply.writeUInt16BE(reply.length - 6, 4)
      reply[6] = 1
      reply[7] = mode === 'exception' ? 0x84 : 4
      reply[8] = 2
      if (reply.length === 11 && slot === 2 && mode !== 'empty') reply.writeUInt16BE(1, 9)
      if (options.types) reply.writeUInt16BE(options.types[slot - 1], 9)
      const frame = options.mutate?.(reply, slot) ?? reply
      socket.write(frame.subarray(0, 5) as unknown as Uint8Array)
      setTimeout(() => {
        if (!socket.destroyed) socket.write(frame.subarray(5) as unknown as Uint8Array)
      }, 2)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return { result: await scanIoInventory('127.0.0.1', (server.address() as AddressInfo).port), requests }
  } finally {
    sockets.forEach((s) => s.destroy())
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
  }
}
it('reads one type register per slot via FC04 with fragmented TCP responses and never writes outputs', async () => {
  const { result, requests } = await fixture('normal')
  expect(result.success).toBe(true)
  if (!result.success) throw new Error(result.error)
  expect(result.inventory.verified).toBe(true)
  expect(result.inventory.modules[1].type).toBe(1)
  expect(requests).toHaveLength(7)
  requests.forEach((req, i) => {
    expect(req.length).toBe(12)
    expect(req.readUInt16BE(0)).toBe(i + 1)
    expect(req.readUInt16BE(2)).toBe(0)
    expect(req.readUInt16BE(4)).toBe(6)
    expect(req[6]).toBe(1)
    expect(req[7]).toBe(4)
    expect(req.readUInt16BE(8)).toBe(1099 + i * 100)
    expect(req.readUInt16BE(10)).toBe(1)
  })
})
it('does not treat all-zero legacy registers as a verified empty inventory', async () => {
  const { result } = await fixture('empty')
  expect(result.success && result.inventory.verified).toBe(false)
})
it.each(['exception', 'invalid', 'disconnect'] as const)(
  'rejects %s without returning a partial snapshot',
  async (mode) => {
    const { result } = await fixture(mode)
    expect(result.success).toBe(false)
    if (!result.success) expect(typeof result.error).toBe('string')
  },
)
it('rejects invalid destinations before connecting', async () => {
  expect((await scanIoInventory('http://invalid')).success).toBe(false)
})

it('keeps all seven slots ordered, including AI, AO and an unknown module type', async () => {
  const types = [3, 1, 2, 0, 42, 0, 1]
  const { result } = await fixture('normal', { types })
  expect(result.success).toBe(true)
  if (!result.success) throw new Error(result.error)
  expect(result.inventory.modules).toEqual(types.map((type, i) => ({ slot: i + 1, type })))
})

it.each([
  ['protocol ID', 2, 1],
  ['unit ID', 6, 2],
  ['function code', 7, 3],
  ['byte count', 8, 4],
  ['out-of-range type', 10, 64],
  ['wrong-endian type', 9, 1],
  ['oversized MBAP length', 4, 2],
  ['undersized MBAP length', 5, 2],
] as const)('rejects %s at slot 4 without exposing earlier slots', async (_name, offset, value) => {
  const { result, requests } = await fixture('normal', {
    mutate: (reply, slot) => {
      if (slot === 4) reply[offset] = value
      return reply
    },
  })
  expect(result.success).toBe(false)
  expect(result).not.toHaveProperty('inventory')
  if (!result.success) expect(typeof result.error).toBe('string')
  expect(requests).toHaveLength(4)
})

it('rejects a legacy six-word response to the new single-register request', async () => {
  const { result } = await fixture('normal', {
    mutate: (reply) => {
      const legacy = Buffer.alloc(21)
      reply.copy(legacy as unknown as Uint8Array)
      legacy.writeUInt16BE(15, 4)
      legacy[8] = 12
      return legacy
    },
  })
  expect(result).toEqual({ success: false, error: 'Invalid inventory response' })
})

it('times out a silent peer without retrying or returning partial data', async () => {
  const { result, requests } = await fixture('timeout')
  expect(result).toEqual({ success: false, error: 'Inventory read timeout' })
  expect(requests).toHaveLength(1)
})
