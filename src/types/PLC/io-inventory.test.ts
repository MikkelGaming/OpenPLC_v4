import { defaultDeviceConfiguration } from '@root/renderer/store/slices/device/data'

import { deviceConfigurationSchema } from './devices/configuration'
import { compareIoModule, decodeIoModule, ioChannels, ioLayoutSchema } from './io-inventory'

it('decodes one type word for each physical slot and validates both values', () => {
  expect(decodeIoModule(2, 1)).toEqual({ slot: 2, type: 1 })
  expect(decodeIoModule(1, 42)).toEqual({ slot: 1, type: 42 })
  expect(() => decodeIoModule(2, 64)).toThrow()
  expect(() => decodeIoModule(8, 1)).toThrow()
})
it('distinguishes missing, additional, changed and stale modules using the type', () => {
  const dio = decodeIoModule(2, 1)
  const empty = decodeIoModule(2, 0)
  expect(compareIoModule({ ...dio, ident: 32, registerCount: 1 }, dio, true)).toBe('Match')
  expect(compareIoModule(dio, empty, true)).toBe('Module missing')
  expect(compareIoModule(empty, dio, true)).toBe('Additional module')
  expect(compareIoModule(dio, decodeIoModule(2, 3), true)).toBe('Different module')
  expect(compareIoModule(dio, dio, false)).toBe('Not verified')
  expect(compareIoModule(undefined, dio, true)).toBe('Not configured')
})
it('maps physical channel 1 to IEC bit 0 and keeps analog words unscaled', () => {
  expect(ioChannels(2, 1)[0]).toEqual({ channel: 1, input: '%IX120.0', output: '%QX120.0' })
  expect(ioChannels(7, 1)[7].output).toBe('%QX220.7')
  expect(ioChannels(2, 2)[3]).toEqual({ channel: 4, input: '%IW1103' })
  expect(ioChannels(2, 3)[3].output).toBe('%QW1103')
  expect(ioChannels(2, 9)).toEqual([])
})
it('retains optional expected inventory through configuration serialization and accepts old projects', () => {
  const ioLayout = Array.from({ length: 7 }, (_, i) => ({ slot: i + 1, type: 0, ident: 0, registerCount: 0 }))
  const config = { ...defaultDeviceConfiguration, ioLayout }
  expect(deviceConfigurationSchema.parse(JSON.parse(JSON.stringify(config))).ioLayout).toEqual(ioLayout)
  expect(deviceConfigurationSchema.parse(defaultDeviceConfiguration).ioLayout).toBeUndefined()
  const typesOnly = ioLayout.map(({ slot, type }) => ({ slot, type }))
  expect(deviceConfigurationSchema.parse({ ...config, ioLayout: typesOnly }).ioLayout).toEqual(typesOnly)
  expect(() => ioLayoutSchema.parse([...ioLayout.slice(0, 6), ioLayout[0]])).toThrow()
})
