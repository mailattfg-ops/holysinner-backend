import { and, desc, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { auditLog } from '../../db/schema.js'
import { ACTION_MODULE } from '../../lib/access.js'
import type { UserRow } from '../../lib/auth.js'
import type { AuditEntry } from '../../shared/types.js'

// The owner sees everything; others see the actions of the modules they have (see ACTION_MODULE). An Investor
// doesn't see the share-split line: it names every holder's %, and investors see only their own share.
const PRIVATE_TO_INVESTORS = new Set(['Profit shares updated'])
const actionsFor = (viewer: UserRow) =>
  viewer.role === 'Owner' ? undefined : Object.entries(ACTION_MODULE)
    .filter(([a, m]) => viewer.modules.includes(m) && !(viewer.role === 'Investor' && PRIVATE_TO_INVESTORS.has(a))).map(([a]) => a)

export async function listActivity(viewer: UserRow, limit: number): Promise<AuditEntry[]> {
  const actions = actionsFor(viewer)
  if (actions && !actions.length) return []
  const rows = await db.select().from(auditLog).where(and(actions && inArray(auditLog.action, actions)))
    .orderBy(desc(auditLog.at), desc(auditLog.id)).limit(limit)
  return rows.map((r) => ({ id: String(r.id), date: r.at.toISOString(), userId: r.userId ?? '', action: r.action, detail: r.detail }))
}
