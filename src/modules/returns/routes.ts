import { Hono } from 'hono'
import { billsFor, READ } from '../../lib/access.js'
import { authenticate, requireModule, type AppEnv } from '../../lib/auth.js'
import { v } from '../../lib/validate.js'
import { returnInput } from '../../shared/schemas.js'
import { listReturns, processReturn } from './service.js'

// 'pos' too: the counter staff take returns and exchanges at the till.
export const returnRoutes = new Hono<AppEnv>()
  .use(authenticate)
  .get('/', requireModule(...READ.returns), async (c) => c.json(await listReturns()))
  .post('/', requireModule('returns', 'pos'), v('json', returnInput), async (c) => {
    const done = await processReturn(c.var.user, c.req.valid('json'))
    return c.json({ ...done, sale: billsFor(c.var.user, [done.sale])[0] }, 201)
  })
