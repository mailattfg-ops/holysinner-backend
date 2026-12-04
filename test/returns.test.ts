import { and, eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '../src/db/index.js'
import { auditLog, stockMovements } from '../src/db/schema.js'
import { seed } from '../src/db/seed.js'
import { cashRefundable, computeBill, gstRateFor, pointsEarned, pointsToReverse, returnAmounts, returnLineAmount, returnsWholeBill, splitTax } from '../src/shared/billing.js'
import { buildSeed } from '../src/shared/seed.js'
import type { CreditNote, Customer, Product, ReturnEntry, Sale, Variant } from '../src/shared/types.js'
import { call, json, login, OWNER } from './helpers.js'

const CASHIER = '9847033333' // pos + returns
const PURCHASE = '9847055555' // neither
const demo = buildSeed()
let cashier: string
let owner: string
beforeAll(async () => {
  await seed()
  cashier = (await login(CASHIER)).token
  owner = (await login(OWNER)).token
})

interface Done { return: ReturnEntry; sale: Sale; variants: Variant[]; creditNote?: CreditNote }
const giveBack = (body: Record<string, unknown>, token = cashier) => call('/returns', { body, token })
const errorOf = async (res: Response) => (await json<{ error: { code: string; message: string } }>(res)).error
const variantOf = async (id: string) => (await json<Variant[]>(await call('/variants', { token: owner }))).find((v) => v.id === id)!

// A fresh bill with an offer, so refunds are visibly pro-rata (less than the sticker price).
const used = new Set<string>()
async function freshBill(customerId = demo.customers[9]!.id) {
  const [vs, ps] = await Promise.all([json<Variant[]>(await call('/variants', { token: owner })), json<Product[]>(await call('/products', { token: owner }))])
  const price = new Map(ps.map((p) => [p.id, p.price]))
  const [a, b] = vs.filter((v) => v.stockOffline >= 3 && !used.has(v.id) && price.get(v.productId)! >= 600).slice(0, 2)
  used.add(a!.id).add(b!.id)
  const items = [a!, b!].map((v, i) => ({ price: price.get(v.productId)!, qty: i ? 1 : 2, gstRate: gstRateFor(price.get(v.productId)!) }))
  const offer = demo.offers.find((o) => o.code === 'WELCOME10')!
  const { total } = computeBill(items, { offer })
  const res = await call('/sales/checkout', {
    body: { lines: [{ variantId: a!.id, qty: 2 }, { variantId: b!.id, qty: 1 }], customerId, offerCode: 'WELCOME10', payments: [{ mode: 'card', amount: total }] },
    token: cashier,
  })
  expect(res.status).toBe(201)
  return { sale: (await json<{ sale: Sale }>(res)).sale, a: a!, b: b! }
}

describe('returns', () => {
  it('refunds the pro-rata share, puts stock back through the ledger and marks the bill', async () => {
    const { sale, a } = await freshBill()
    const res = await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 1 }], mode: 'refund', reason: 'Size too small' })
    expect(res.status).toBe(201)
    const done = await json<Done>(res)
    const line = sale.items.find((i) => i.variantId === a.id)!
    const expected = returnLineAmount(line.price, 1, sale)
    expect(expected).toBeLessThan(line.price)
    expect(done.return).toMatchObject({ mode: 'refund', amount: expected, items: [{ variantId: a.id, qty: 1, amount: expected }], creditNoteNo: null, userId: 'u3' })
    expect(done.sale.status).toBe('partial-return')
    expect(done.sale.items.find((i) => i.variantId === a.id)!.returnedQty).toBe(1)
    expect(done.variants[0]!.stockOffline).toBe(a.stockOffline - 2 + 1)
    const moves = await db.select().from(stockMovements).where(and(eq(stockMovements.refId, done.return.id), eq(stockMovements.kind, 'return')))
    expect(moves).toEqual([expect.objectContaining({ variantId: a.id, channel: 'store', qty: 1 })])
    const [last] = await db.select().from(auditLog).where(eq(auditLog.entityId, done.return.id))
    expect(last).toMatchObject({ action: 'Refund', detail: `${sale.invoiceNo} · ₹${expected}` })
  })

  it('issues a credit note for the rest, closes the bill, and the note can pay a new bill', async () => {
    const { sale, a, b } = await freshBill()
    const done = await json<Done>(await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 1 }, { variantId: b.id, qty: 1 }, { variantId: a.id, qty: 1 }], mode: 'credit-note', reason: 'Changed mind' }))
    const amount = sale.items.reduce((t, i) => t + returnLineAmount(i.price, i.qty, sale), 0)
    expect(done.sale.status).toBe('returned')
    expect(done.creditNote).toMatchObject({ no: done.return.creditNoteNo, customerId: sale.customerId, amount, balance: amount })
    expect(Number(done.creditNote!.no.slice(3))).toBeGreaterThan(Math.max(...demo.creditNotes.map((c) => Number(c.no.slice(3)))))

    const notes = await json<CreditNote[]>(await call('/credit-notes', { token: cashier }))
    expect(notes.find((c) => c.no === done.creditNote!.no)).toMatchObject({ balance: amount })
    const pay = Math.min(amount, sale.items[0]!.price)
    const reuse = await call('/sales/checkout', {
      body: { lines: [{ variantId: a.id, qty: 1 }], customerId: sale.customerId, payments: [{ mode: 'credit-note', amount: pay }, ...(sale.items[0]!.price > pay ? [{ mode: 'cash', amount: sale.items[0]!.price - pay }] : [])], creditNoteNo: done.creditNote!.no },
      token: cashier,
    })
    expect((await json<{ creditNote: CreditNote }>(reuse)).creditNote.balance).toBe(amount - pay)
  })

  it('an exchange issues a credit note for its value, into the bill’s own channel', async () => {
    const online = demo.sales.find((s) => s.channel === 'online' && s.status === 'paid')!
    const it0 = online.items[0]!
    const before = await variantOf(it0.variantId)
    const done = await json<Done>(await giveBack({ saleId: online.id, items: [{ variantId: it0.variantId, qty: 1 }], mode: 'exchange', reason: 'Size too large' }))
    expect(done.return).toMatchObject({ mode: 'exchange', creditNoteNo: done.creditNote!.no })
    expect(done.creditNote).toMatchObject({ customerId: online.customerId, amount: done.return.amount, balance: done.return.amount })
    expect(await variantOf(it0.variantId)).toMatchObject({ stockOnline: before.stockOnline + 1, stockOffline: before.stockOffline })
  })

  it('the exchange credit pays the replacement bill; a cheaper one leaves the rest on the note', async () => {
    const { sale, a, b } = await freshBill()
    const ex = await json<Done>(await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 2 }], mode: 'exchange', reason: 'Size issue' }))
    const cn = ex.creditNote!
    const replacement = (await json<Product[]>(await call('/products', { token: owner }))).find((p) => p.id === b.productId)!.price
    expect(replacement).toBeLessThan(cn.amount)
    const res = await call('/sales/checkout', {
      body: { lines: [{ variantId: b.id, qty: 1 }], customerId: sale.customerId, payments: [{ mode: 'credit-note', amount: replacement }], creditNoteNo: cn.no },
      token: cashier,
    })
    expect(res.status).toBe(201)
    expect((await json<{ creditNote: CreditNote }>(res)).creditNote.balance).toBe(cn.amount - replacement)
  })

  it('refuses over-returns, items not on the bill and unknown bills, without burning a credit-note number', async () => {
    const { sale, a, b } = await freshBill()
    const base = { saleId: sale.id, mode: 'credit-note', reason: 'Defect at seam' }
    const cases: [Record<string, unknown>, number, string][] = [
      [{ ...base, items: [{ variantId: a.id, qty: 3 }] }, 400, 'over_return'],
      [{ ...base, items: [{ variantId: demo.variants[0]!.id, qty: 1 }] }, 400, 'not_on_bill'],
      [{ ...base, saleId: 'nope', items: [{ variantId: a.id, qty: 1 }] }, 404, 'not_found'],
      [{ ...base, items: [] }, 400, 'invalid_input'],
      [{ ...base, mode: 'cash', items: [{ variantId: a.id, qty: 1 }] }, 400, 'invalid_input'],
    ]
    const notesBefore = (await json<CreditNote[]>(await call('/credit-notes', { token: owner }))).length
    for (const [body, status, code] of cases) {
      const res = await giveBack(body)
      expect([res.status, (await errorOf(res)).code]).toEqual([status, code])
    }
    const first = await json<Done>(await giveBack({ ...base, items: [{ variantId: b.id, qty: 1 }] }))
    expect((await errorOf(await giveBack({ ...base, items: [{ variantId: b.id, qty: 1 }] }))).message).toBe(`${b.id} was already returned`)
    const second = await json<Done>(await giveBack({ ...base, items: [{ variantId: a.id, qty: 1 }] }))
    expect(Number(second.creditNote!.no.slice(3))).toBe(Number(first.creditNote!.no.slice(3)) + 1) // gapless
    expect(await json<CreditNote[]>(await call('/credit-notes', { token: owner }))).toHaveLength(notesBefore + 2)
  })

  it('lets only one of two racing returns take the last unit', async () => {
    const { sale, b } = await freshBill()
    const body = { saleId: sale.id, items: [{ variantId: b.id, qty: 1 }], mode: 'refund', reason: 'Changed mind' }
    const results = await Promise.all([giveBack(body), giveBack(body)])
    expect(results.map((r) => r.status).sort()).toEqual([201, 400])
  })

  it('needs returns or pos access, and lists history newest first', async () => {
    const { sale, a } = await freshBill()
    expect((await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 1 }], mode: 'refund', reason: 'x' }, (await login(PURCHASE)).token)).status).toBe(403)
    const list = await json<ReturnEntry[]>(await call('/returns', { token: cashier }))
    expect(list.length).toBeGreaterThan(demo.returns.length)
    expect(list.map((r) => r.date)).toEqual(list.map((r) => r.date).sort().reverse())
    for (const r of demo.returns) expect(list.find((x) => x.id === r.id)).toMatchObject({ saleId: r.saleId, amount: r.amount, mode: r.mode })
  })
})

describe('refunds never pass the bill total', () => {
  it('returnAmounts takes the rounding excess off the biggest line', () => {
    const sale = { total: 299, subtotal: 300 } // 3 × ₹100 less ₹1: each line alone rounds to ₹100
    expect(returnAmounts([{ price: 100, qty: 1 }, { price: 100, qty: 1 }, { price: 100, qty: 1 }], sale, 0).reduce((t, a) => t + a, 0)).toBe(299)
    expect(returnAmounts([{ price: 100, qty: 1 }], sale, 250)).toEqual([49]) // only ₹49 of the bill is left to refund
    expect(returnAmounts([{ price: 1000, qty: 1 }], { total: 900, subtotal: 1000 }, 0)).toEqual([900]) // under the cap: unchanged
  })

  it('a discounted bill returned one unit at a time refunds exactly what was paid', async () => {
    const [vs, ps] = await Promise.all([json<Variant[]>(await call('/variants', { token: owner })), json<Product[]>(await call('/products', { token: owner }))])
    const price = new Map(ps.map((p) => [p.id, p.price]))
    const v = vs.find((x) => x.stockOffline >= 10 && !used.has(x.id) && price.get(x.productId)! % 2 === 1)! // odd price: each unit rounds up
    used.add(v.id)
    const p = price.get(v.productId)!
    const { total } = computeBill([{ price: p, qty: 10, gstRate: gstRateFor(p) }], { manualDiscount: 5 })
    const res = await call('/sales/checkout', { body: { lines: [{ variantId: v.id, qty: 10 }], manualDiscount: 5, payments: [{ mode: 'cash', amount: total }] }, token: cashier })
    expect(res.status).toBe(201)
    const { sale } = await json<{ sale: Sale }>(res)
    let refunded = 0
    for (let i = 0; i < 10; i++) {
      const r = await giveBack({ saleId: sale.id, items: [{ variantId: v.id, qty: 1 }], mode: 'refund', reason: 'Size issue' })
      expect(r.status).toBe(201)
      refunded += (await json<Done>(r)).return.amount
    }
    expect(refunded).toBe(total) // the old per-line rounding refunded ₹5 more than the customer paid
  })

  it('returnAmounts tops up the return that completes the bill when units round down', () => {
    const sale = { total: 298, subtotal: 300 } // 3 × ₹100 less ₹2: each unit alone rounds down to ₹99
    expect(returnAmounts([{ price: 100, qty: 1 }], sale, 0)).toEqual([99])
    expect(returnAmounts([{ price: 100, qty: 1 }], sale, 198, true)).toEqual([100]) // the last unit brings it to ₹298
    expect(returnAmounts([{ price: 100, qty: 1 }], sale, 198, false)).toEqual([99]) // not the last: unchanged
    const items = [{ variantId: 'A', qty: 2, returnedQty: 1 }, { variantId: 'B', qty: 1 }]
    expect(returnsWholeBill(items, [{ variantId: 'A', qty: 1 }, { variantId: 'B', qty: 1 }])).toBe(true)
    expect(returnsWholeBill(items, [{ variantId: 'B', qty: 1 }])).toBe(false)
  })

  it('units that round down: one-at-a-time returns still refund the whole bill and take back every point', async () => {
    const made = await json<{ variants: Variant[] }>(await call('/products', { body: { name: 'Round Down Socks', brand: 'Test', category: 'Accessories', gender: 'Unisex', hsn: '6115', cost: 40, price: 100, supplierId: 'sup1', sizes: ['Free'], colors: ['Grey'], stock: 5 }, token: owner }))
    const v = made.variants[0]!
    const customerId = (await json<Customer>(await call('/customers', { body: { name: 'Round Down', phone: '7012300022' }, token: cashier }))).id
    const res = await call('/sales/checkout', { body: { lines: [{ variantId: v.id, qty: 3 }], customerId, manualDiscount: 2, payments: [{ mode: 'cash', amount: 298 }] }, token: cashier })
    const { sale } = await json<{ sale: Sale }>(res)
    expect(sale.pointsEarned).toBe(2)
    let refunded = 0
    for (let i = 0; i < 3; i++) refunded += (await json<Done>(await giveBack({ saleId: sale.id, items: [{ variantId: v.id, qty: 1 }], mode: 'refund', reason: 'x' }))).return.amount
    expect(refunded).toBe(298) // was ₹297: the customer got ₹1 less than they paid
    expect((await json<Customer[]>(await call('/customers', { token: owner }))).find((c) => c.id === customerId)!.loyaltyPoints).toBe(0) // was 1 left
  })
})

describe('a credit note never turns into cash', () => {
  // A ₹ note from a return of a fresh walk-in bill, then a bill paid with it
  async function billPaidByNote(cashToo = 0) {
    const { sale, a } = await freshBill()
    const note = (await json<Done>(await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 2 }], mode: 'credit-note', reason: 'x' }))).creditNote!
    const price = (await json<Product[]>(await call('/products', { token: owner }))).find((p) => p.id === a.productId)!.price
    const res = await call('/sales/checkout', {
      body: { lines: [{ variantId: a.id, qty: 1 }], customerId: sale.customerId, payments: [{ mode: 'credit-note', amount: price - cashToo }, ...(cashToo ? [{ mode: 'cash', amount: cashToo }] : [])], creditNoteNo: note.no },
      token: cashier,
    })
    return { bill: (await json<{ sale: Sale }>(res)).sale, a }
  }

  it('a bill paid by credit note can’t be refunded in cash, only as a credit note or exchange', async () => {
    const { bill, a } = await billPaidByNote()
    const cash = await giveBack({ saleId: bill.id, items: [{ variantId: a.id, qty: 1 }], mode: 'refund', reason: 'x' })
    expect([cash.status, (await errorOf(cash)).code]).toEqual([400, 'refund_limit'])
    expect((await giveBack({ saleId: bill.id, items: [{ variantId: a.id, qty: 1 }], mode: 'credit-note', reason: 'x' })).status).toBe(201)
  })

  it('a bill paid partly in cash refunds that part in cash and no more', async () => {
    const { bill, a } = await billPaidByNote(100)
    const tooMuch = await giveBack({ saleId: bill.id, items: [{ variantId: a.id, qty: 1 }], mode: 'refund', reason: 'x' })
    expect((await errorOf(tooMuch)).message).toMatch(/Only ₹100 /)
    expect(cashRefundable(bill, [])).toBe(100)
    expect(cashRefundable(bill, [{ mode: 'refund', amount: 60 }, { mode: 'credit-note', amount: 500 }])).toBe(40)
  })
})

describe('splitTax', () => {
  it('CGST + SGST always add back up to the tax', () => {
    expect(splitTax(119.05)).toEqual({ cgst: 59.53, sgst: 59.52 })
    for (const tax of [0.01, 0.03, 47.6, 381.51, 1234.57]) { const s = splitTax(tax); expect(Math.round((s.cgst + s.sgst) * 100)).toBe(Math.round(tax * 100)) }
  })
})

describe('loyalty points on returns', () => {
  const pointsOf = async (id: string) => (await json<Customer[]>(await call('/customers', { token: owner }))).find((c) => c.id === id)!.loyaltyPoints

  it('a full refund takes back exactly what the bill earned; partial returns add up to it', async () => {
    const customerId = demo.customers[20]!.id
    const start = await pointsOf(customerId)
    const { sale, a, b } = await freshBill(customerId)
    expect(sale.pointsEarned).toBe(pointsEarned(sale.total, demo.settings.pointsPer100))
    expect(await pointsOf(customerId)).toBe(start + sale.pointsEarned)
    const one = await json<Done & { customer: Customer }>(await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 1 }], mode: 'refund', reason: 'x' }))
    expect(one.customer.loyaltyPoints).toBe(start + sale.pointsEarned - pointsToReverse(sale, 0, one.return.amount))
    await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 1 }], mode: 'credit-note', reason: 'x' })
    await giveBack({ saleId: sale.id, items: [{ variantId: b.id, qty: 1 }], mode: 'exchange', reason: 'x' })
    expect(await pointsOf(customerId)).toBe(start) // every return mode takes points back; together, exactly what was earned
  })

  it('points already spent are not taken below 0', async () => {
    // A new customer, so the demo seed's hourly balances can't change the numbers: every point comes from this bill.
    const customerId = (await json<Customer>(await call('/customers', { body: { name: 'Spent Points', phone: '7012300021' }, token: cashier }))).id
    const { sale, a, b } = await freshBill(customerId)
    const earned = sale.pointsEarned
    expect(await pointsOf(customerId)).toBe(earned)
    // Spend all of them on the cheapest item that covers them; that bill's own earnings stay below what was spent.
    const [vs, ps] = await Promise.all([json<Variant[]>(await call('/variants', { token: owner })), json<Product[]>(await call('/products', { token: owner }))])
    const priceOf = (v: Variant) => ps.find((p) => p.id === v.productId)!.price
    const v = vs.filter((x) => x.stockOffline > 0 && !used.has(x.id) && priceOf(x) >= earned * demo.settings.pointValue).sort((x, y) => priceOf(x) - priceOf(y))[0]!
    used.add(v.id)
    const cash = Math.round(priceOf(v) - earned * demo.settings.pointValue)
    const spend = await call('/sales/checkout', { body: { lines: [{ variantId: v.id, qty: 1 }], customerId, pointsToRedeem: earned, payments: cash > 0 ? [{ mode: 'cash', amount: cash }] : [] }, token: cashier })
    expect(spend.status).toBe(201)
    expect(await pointsOf(customerId)).toBeLessThan(earned) // fewer points left than the refund will try to take back
    const res = await giveBack({ saleId: sale.id, items: [{ variantId: a.id, qty: 2 }, { variantId: b.id, qty: 1 }], mode: 'refund', reason: 'x' })
    expect(res.status).toBe(201)
    expect(await pointsOf(customerId)).toBe(0)
  })

  it('a walk-in bill earns and takes back nothing', async () => {
    const walkIn = demo.sales.find((s) => !s.customerId && s.channel === 'store' && s.status === 'paid')!
    expect(walkIn.pointsEarned).toBe(0)
    const done = await json<Done & { customer?: Customer }>(await giveBack({ saleId: walkIn.id, items: [{ variantId: walkIn.items[0]!.variantId, qty: 1 }], mode: 'refund', reason: 'x' }))
    expect(done.customer).toBeUndefined()
  })

  it('pointsToReverse: pro-rata, floors, and sums to the points earned', () => {
    const s = { total: 1000, pointsEarned: 10 }
    expect(pointsToReverse(s, 0, 1000)).toBe(10)
    expect(pointsToReverse(s, 0, 333) + pointsToReverse(s, 333, 333) + pointsToReverse(s, 666, 334)).toBe(10)
    expect(pointsToReverse(s, 0, 50)).toBe(0)
    expect(pointsToReverse({ total: 1000, pointsEarned: 0 }, 0, 1000)).toBe(0)
  })
})

describe('returnLineAmount', () => {
  it('scales by what the bill actually charged', () => {
    expect(returnLineAmount(1000, 1, { total: 900, subtotal: 1000 })).toBe(900)
    expect(returnLineAmount(799, 2, { total: 1438, subtotal: 1598 })).toBe(1438)
    expect(returnLineAmount(500, 1, { total: 0, subtotal: 0 })).toBe(500)
  })
})
