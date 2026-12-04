import { asc, eq } from 'drizzle-orm'
import type { z } from 'zod'
import { db } from '../../db/index.js'
import { offers, settings } from '../../db/schema.js'
import { audit } from '../../lib/audit.js'
import type { UserRow } from '../../lib/auth.js'
import { forbidden } from '../../lib/errors.js'
import { SETTINGS } from '../../shared/seed.js'
import type { Settings } from '../../shared/types.js'
import type { offerInput, settingsPatch } from '../../shared/schemas.js'

// The shop's real details double as defaults, so a fresh database (no demo seed) still bills correctly.
export async function getSettings(): Promise<Settings> {
  const [row] = await db.select().from(settings)
  if (!row) return SETTINGS
  const { id: _id, ...s } = row
  return s
}

export async function updateSettings(by: UserRow, patch: z.infer<typeof settingsPatch>) {
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(settings).values({ ...SETTINGS, ...patch, id: 1 })
      .onConflictDoUpdate({ target: settings.id, set: patch }).returning()
    await audit(tx, { userId: by.id, action: 'Settings updated', detail: Object.keys(patch).join(', '), entity: 'settings' })
    const { id: _id, ...s } = row!
    return s
  })
}

export const listOffers = () => db.select().from(offers).orderBy(asc(offers.code))

// Inventory staff get the route only for the dead-stock panel's clearance button. Without Settings access they may
// switch that one offer on or off at up to 30% off, never change other offers (an inventory user could otherwise
// make FESTIVE500 100% off).
const CLEARANCE = { code: 'CLEAR30', maxPct: 30 }
const isClearance = (code: string, input: z.infer<typeof offerInput>) =>
  code === CLEARANCE.code && input.type === 'percent' && input.value <= CLEARANCE.maxPct

export async function upsertOffer(by: UserRow, code: string, input: z.infer<typeof offerInput>) {
  if (!by.modules.includes('settings') && !isClearance(code, input)) throw forbidden('Only staff with Settings access can change this offer')
  return db.transaction(async (tx) => {
    const [existing] = await tx.select({ code: offers.code }).from(offers).where(eq(offers.code, code))
    const [offer] = await tx.insert(offers).values({ code, ...input })
      .onConflictDoUpdate({ target: offers.code, set: input }).returning()
    const detail = `${code} · ${input.type === 'percent' ? `${input.value}%` : `₹${input.value}`}${input.active ? '' : ' (inactive)'}`
    await audit(tx, { userId: by.id, action: existing ? 'Offer updated' : 'Offer created', detail, entity: 'offer', entityId: code })
    return { offer: offer!, created: !existing }
  })
}
