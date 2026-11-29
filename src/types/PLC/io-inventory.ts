import { z } from 'zod'

export const ioSlotSchema = z.object({
  slot: z.number().int().min(1).max(7),
  type: z.number().int().min(0).max(63),
})

// Keep the optional metadata in saved layouts from older editor builds.
export const ioModuleSchema = ioSlotSchema.extend({
  ident: z.number().int().min(0).max(0xffffffff).optional(),
  registerCount: z.number().int().min(0).max(65535).optional(),
})
export const ioLayoutSchema = z
  .array(ioModuleSchema)
  .length(7)
  .refine((items) => new Set(items.map((i) => i.slot)).size === 7, 'Duplicate slot')
export type IoModule = z.infer<typeof ioModuleSchema>
export type DetectedIoModule = z.infer<typeof ioSlotSchema>
export type IoInventory = { host: string; readAt: number; modules: DetectedIoModule[]; verified: boolean }
export type IoScanResult = { success: true; inventory: IoInventory } | { success: false; error: string }

export function moduleName(type: number): string {
  return ['Empty', 'ESX_DIO8C_01', 'ESX_AI4C_01', 'ESX_AO4C_01'][type] ?? `Unknown type ${type}`
}
export function decodeIoModule(slot: number, type: number): DetectedIoModule {
  return ioSlotSchema.parse({ slot, type })
}
export function compareIoModule(
  expected: IoModule | undefined,
  actual: DetectedIoModule | undefined,
  fresh: boolean,
): string {
  if (!fresh || !actual) return 'Not verified'
  if (!expected) return 'Not configured'
  if (!expected.type && actual.type) return 'Additional module'
  if (expected.type && !actual.type) return 'Module missing'
  if (expected.type !== actual.type) return 'Different module'
  return 'Match'
}
export function ioChannels(slot: number, type: number): { channel: number; input?: string; output?: string }[] {
  const digital = 100 + (slot - 1) * 20
  const analog = 1000 + (slot - 1) * 100
  if (type === 1)
    return Array.from({ length: 8 }, (_, i) => ({
      channel: i + 1,
      input: `%IX${digital}.${i}`,
      output: `%QX${digital}.${i}`,
    }))
  if (type === 2 || type === 3)
    return Array.from({ length: 4 }, (_, i) => ({
      channel: i + 1,
      input: `%IW${analog + i}`,
      ...(type === 3 ? { output: `%QW${analog + i}` } : {}),
    }))
  return []
}

export type IoRescanResult =
  | { success: true; inventory: IoInventory; addedSlots: number[]; plcOnlySlots: number[] }
  | { success: false; error: string }
