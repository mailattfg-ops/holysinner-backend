import { serve } from '@hono/node-server'
import { app } from './app.js'
import { dbKind, migrate } from './db/index.js'
import { env } from './env.js'
import { log } from './lib/log.js'

await migrate()
serve({ fetch: app.fetch, port: env.PORT }, (i) => log.info(`API on http://localhost:${i.port}/api (db: ${dbKind})`))
