import { Hono } from 'hono'
import { authenticate, requireModule, requireOwner, type AppEnv } from '../../lib/auth.js'
import { v } from '../../lib/validate.js'
import { investorSummaryQuery, sharesInput } from '../../shared/schemas.js'
import { investorSummary, setShares } from './service.js'

export const investorRoutes = new Hono<AppEnv>()
  .use(authenticate)
  .get('/summary', requireModule('investors'), v('query', investorSummaryQuery), async (c) =>
    c.json(await investorSummary(c.var.user, c.req.valid('query').months)))
  .put('/shares', requireOwner, v('json', sharesInput), async (c) => c.json(await setShares(c.var.user, c.req.valid('json'))))
