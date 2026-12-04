import { Hono } from 'hono'
import { stream } from 'hono/streaming'
import { z } from 'zod'
import { authenticate, type AppEnv } from '../../lib/auth.js'
import { v } from '../../lib/validate.js'
import { listActivity } from '../activity/service.js'
import { bootstrap } from './service.js'

export const bootstrapRoutes = new Hono<AppEnv>()
  .use(authenticate)
  // Streamed: Vercel refuses a plain response over 4.5 MB, but not a streamed one, and a busy year of bills can pass that.
  .get('/', async (c) => {
    const body = JSON.stringify(await bootstrap(c.var.user)) // built in full first, so a failure is still a normal error
    c.header('Content-Type', 'application/json; charset=UTF-8')
    return stream(c, (s) => s.write(body).then(() => undefined))
  })

export const activityRoutes = new Hono<AppEnv>()
  .use(authenticate)
  .get('/', v('query', z.object({ limit: z.coerce.number().int().min(1).max(300).default(100) })), async (c) =>
    c.json(await listActivity(c.var.user, c.req.valid('query').limit)))
