import { asc, desc, eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { db, type Tx } from '../../db/index.js'
import { creditNotes, customers, returns, saleItems, sales } from '../../db/schema.js'
import { audit } from '../../lib/audit.js'
import type { UserRow } from '../../lib/auth.js'
import { reserve } from '../../lib/counters.js'
import { AppError, notFound } from '../../lib/errors.js'
import { applyMoves, mergeQty } from '../../lib/stock.js'
import { cashRefundable, pointsToReverse, RETURN_ACTION, returnAmounts, returnsWholeBill } from '../../shared/billing.js'
import type { returnInput } from '../../shared/schemas.js'
import { toSale } from '../sales/service.js'

type ItemRow = typeof saleItems.$inferSelect
type ReturnRow = typeof returns.$inferSelect

const toReturn = (r: ReturnRow) => ({ ...r, date: r.date.toISOString() })

// Each picked line must be on the bill and not returned already. It refunds its pro-rata share of what was paid,
// and the bill's refunds together never pass its total, and add up to exactly it once the bill is fully returned.
function returnLines(items: ItemRow[], sale: { invoiceNo: string; total: number; subtotal: number }, picked: { variantId: string; qty: number }[], refundedBefore: number) {
  const lines = picked.map(({ variantId, qty }) => {
    const item = items.find((i) => i.variantId === variantId)
    if (!item) throw new AppError('not_on_bill', `${variantId} is not on bill ${sale.invoiceNo}`)
    const left = item.qty - item.returnedQty
    if (qty > left) throw new AppError('over_return', left ? `Only ${left} of ${variantId} can still be returned` : `${variantId} was already returned`)
    return { item, variantId, qty }
  })
  const amounts = returnAmounts(lines.map((l) => ({ price: l.item.price, qty: l.qty })), sale, refundedBefore, returnsWholeBill(items, picked))
  return lines.map((l, i) => ({ ...l, amount: amounts[i]! }))
}

// An exchange issues a credit note too: the POS applies it to the replacement bill, and anything left stays on it.
const ISSUES_NOTE: Record<z.infer<typeof returnInput>['mode'], boolean> = { refund: false, exchange: true, 'credit-note': true }

// One return = one transaction: stock back to the bill's channel, returned qty and status on the bill, the bill's
// loyalty points taken back pro-rata, the credit note (if any), the return row and the audit row.
// Lock order: counters → bill → variants → customer (checkout also locks variants before the customer).
export function processReturn(by: UserRow, input: z.infer<typeof returnInput>) {
  return db.transaction(async (tx) => {
    const id = `r${await reserve(tx, 'return')}`
    const creditNoteNo = ISSUES_NOTE[input.mode] ? `CN-${await reserve(tx, 'cn')}` : null
    const [sale] = await tx.select().from(sales).where(eq(sales.id, input.saleId)).for('update')
    if (!sale) throw notFound('Bill')
    const items = await tx.select().from(saleItems).where(eq(saleItems.saleId, sale.id)).orderBy(asc(saleItems.id)).for('update')
    // The bill row is locked above, so two returns of the same bill can't both count the same earlier refunds.
    const earlier = await tx.select({ mode: returns.mode, amount: returns.amount }).from(returns).where(eq(returns.saleId, sale.id))
    const refunded = earlier.reduce((t, r) => t + r.amount, 0)
    const lines = returnLines(items, sale, mergeQty(input.items), refunded)
    const amount = lines.reduce((t, l) => t + l.amount, 0)
    const cashLeft = cashRefundable(sale, earlier)
    if (input.mode === 'refund' && amount > cashLeft) {
      throw new AppError('refund_limit', `Only ₹${cashLeft} of this bill was paid by cash, UPI or card and can be refunded. It was paid with a credit note, so return it as a credit note or an exchange.`)
    }

    const stock = await applyMoves(tx, by.id, lines.map((l) => ({ variantId: l.variantId, channel: sale.channel, qty: l.qty, kind: 'return' as const, refId: id })))
    for (const l of lines) {
      await tx.update(saleItems).set({ returnedQty: sql`${saleItems.returnedQty} + ${l.qty}` }).where(eq(saleItems.id, l.item.id))
      l.item.returnedQty += l.qty
    }
    const status = items.every((i) => i.returnedQty >= i.qty) ? 'returned' : 'partial-return'
    const [updatedSale] = await tx.update(sales).set({ status }).where(eq(sales.id, sale.id)).returning()
    const customer = await takeBackPoints(tx, sale, refunded, amount)
    const [creditNote] = creditNoteNo
      ? await tx.insert(creditNotes).values({ no: creditNoteNo, customerId: sale.customerId, amount, balance: amount }).returning()
      : []
    const [row] = await tx.insert(returns).values({
      id, saleId: sale.id, items: lines.map(({ variantId, qty, amount: a }) => ({ variantId, qty, amount: a })),
      mode: input.mode, amount, creditNoteNo, reason: input.reason, userId: by.id,
    }).returning()
    await audit(tx, { userId: by.id, action: RETURN_ACTION[input.mode], detail: `${sale.invoiceNo} · ₹${amount}${creditNoteNo ? ` · ${creditNoteNo}` : ''}`, entity: 'return', entityId: id })
    return { return: toReturn(row!), sale: toSale(updatedSale!, items), variants: [...stock.values()], creditNote, customer }
  })
}

// Points already spent can't be taken back: the balance stops at 0 (at most the 1% the bill earned is kept).
async function takeBackPoints(tx: Tx, sale: { customerId: string | null; total: number; pointsEarned: number }, refundedBefore: number, refundedNow: number) {
  const points = pointsToReverse(sale, refundedBefore, refundedNow)
  if (!sale.customerId || !points) return undefined
  const [c] = await tx.update(customers).set({ loyaltyPoints: sql`greatest(0, ${customers.loyaltyPoints} - ${points})` })
    .where(eq(customers.id, sale.customerId)).returning()
  return c
}

export const listReturns = async () => (await db.select().from(returns).orderBy(desc(returns.date), desc(returns.id))).map(toReturn)
