import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { app, onError } from '../src/app.js'
import { db } from '../src/db/index.js'
import { eq } from 'drizzle-orm'
import { appLogs, counters, customers } from '../src/db/schema.js'
import { AppError } from '../src/lib/errors.js'
import { v } from '../src/lib/validate.js'

describe('foundation', () => {
  it('health runs a DB query', async () => {
    const res = await app.request('/api/health')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, db: 'pglite' })
  })

  it('unknown routes return the error shape', async () => {
    const res = await app.request('/api/nope')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'Route not found' } })
  })

  it('AppError, validation and crashes map to safe JSON', async () => {
    const t = new Hono()
    t.get('/app', () => { throw new AppError('conflict', 'Only 2 left', 409) })
    t.post('/val', v('json', z.object({ qty: z.number().positive() })), (c) => c.json(c.req.valid('json')))
    t.get('/crash', () => { throw new Error('secret internals') })
    t.get('/dup', async () => { await db.insert(counters).values([{ key: 'dup' }, { key: 'dup' }]); return new Response() })
    t.onError(onError)

    const a = await t.request('/app')
    expect(a.status).toBe(409)
    expect(await a.json()).toEqual({ error: { code: 'conflict', message: 'Only 2 left' } })

    const b = await t.request('/val', { method: 'POST', body: JSON.stringify({ qty: -1 }), headers: { 'content-type': 'application/json' } })
    expect(b.status).toBe(400)
    expect(((await b.json()) as { error: { message: string } }).error.message).toMatch(/^qty:/)

    const c = await t.request('/crash')
    expect(c.status).toBe(500)
    expect(JSON.stringify(await c.json())).not.toContain('secret internals')

    const d = await t.request('/dup') // a real unique-index violation from the DB driver
    expect(d.status).toBe(409)
    expect(((await d.json()) as { error: { code: string } }).error.code).toBe('conflict')
  })

  it('a failed query is logged without its values (no phones, PIN hashes or tokens in app_logs)', async () => {
    const t = new Hono()
    const phone = '9847012399'
    // a CHECK violation (points below 0) on a row that carries a customer's phone
    t.get('/check', async () => { await db.insert(customers).values({ id: 'cx1', name: 'Ravi', phone, city: 'Kochi', loyaltyPoints: -1 }); return new Response() })
    t.onError(onError)
    expect((await t.request('/check')).status).toBe(500)
    const logged = await db.select().from(appLogs).where(eq(appLogs.source, 'api'))
    const text = JSON.stringify(logged)
    expect(logged.length).toBeGreaterThan(0)
    expect(text).not.toContain(phone)
    expect(text).not.toContain('params:')
  })
})
