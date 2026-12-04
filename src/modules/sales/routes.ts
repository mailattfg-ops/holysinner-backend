import { Hono } from 'hono'
import { billsFor, READ } from '../../lib/access.js'
import { authenticate, requireModule, type AppEnv } from '../../lib/auth.js'
import { v } from '../../lib/validate.js'
import { checkoutInput } from '../../shared/schemas.js'
import { checkout, listCreditNotes, recentSales } from './service.js'

// Sales history feeds the dashboard, analytics, returns, customers and investors screens.
export const saleRoutes = new Hono<AppEnv>()
  .use(authenticate)
  .get('/', requireModule(...READ.sales), async (c) => c.json(billsFor(c.var.user, await recentSales())))
  .post('/checkout', requireModule('pos'), v('json', checkoutInput), async (c) => {
    const done = await checkout(c.var.user, c.req.valid('json'))
    return c.json({ ...done, sale: billsFor(c.var.user, [done.sale])[0] }, 201)
  })

export const creditNoteRoutes = new Hono<AppEnv>()
  .use(authenticate)
  .get('/', requireModule(...READ.creditNotes), async (c) => c.json(await listCreditNotes()))
