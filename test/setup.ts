import { beforeAll } from 'vitest'
import { migrate } from '../src/db/index.js'

// Each test file gets its own in-memory PGlite database (NODE_ENV=test), migrated fresh.
beforeAll(() => migrate())
