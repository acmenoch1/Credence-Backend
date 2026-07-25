import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Pool } from 'pg'

/**
 * Minimal valid env vars required by loadConfig() inside pool.ts.
 * Saved on module entry and restored after each test that tweaks process.env.
 */
const BASE_ENV: Record<string, string> = {
  DB_URL: 'postgresql://user:pass@localhost:5432/credence',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'a]r$8kL!qZ3wX#mN9pT&vB6yD0fH2jU4',
}

describe('DB Pool configuration', () => {
  let envSnapshot: NodeJS.ProcessEnv

  beforeEach(() => {
    envSnapshot = { ...process.env }
    // Ensure minimal valid config so loadConfig() inside pool.ts succeeds
    Object.assign(process.env, BASE_ENV)
  })

  afterEach(() => {
    process.env = envSnapshot
    vi.restoreAllMocks()
    vi.resetModules()
  })

  // ── Pool instances ─────────────────────────────────────────────────────────

  it('pool is a Pool instance', async () => {
    const { pool } = await import('./pool.js')
    expect(pool).toBeInstanceOf(Pool)
    expect(pool.options.max).toBeDefined()
  })

  it('workerPool is a separate Pool instance', async () => {
    const { pool, workerPool } = await import('./pool.js')
    expect(workerPool).toBeInstanceOf(Pool)
    expect(workerPool).not.toBe(pool)
  })

  it('replicaPool is a separate Pool instance', async () => {
    const { pool, replicaPool } = await import('./pool.js')
    expect(replicaPool).toBeInstanceOf(Pool)
    expect(replicaPool).not.toBe(pool)
  })

  it('statement_timeout is set in options string for all three pools', async () => {
    const { pool, workerPool, replicaPool } = await import('./pool.js')
    expect(pool.options.options).toContain('-c statement_timeout=')
    expect(workerPool.options.options).toContain('-c statement_timeout=')
    expect(replicaPool.options.options).toContain('-c statement_timeout=')
  })

  // ── Happy-path: config-driven pool sizes (issue #887) ─────────────────────

  it('uses DB_POOL_MAX from config module for primary and replica pools', async () => {
    process.env.DB_POOL_MAX = '15'
    vi.resetModules()
    const { pool, replicaPool } = await import('./pool.js')
    // Primary pool honours DB_POOL_MAX
    expect(pool.options.max).toBe(15)
    // Replica defaults to DB_POOL_MAX when DB_REPLICA_POOL_MAX is absent
    expect(replicaPool.options.max).toBe(15)
  })

  it('uses DB_WORKER_POOL_MAX from config module for the worker pool', async () => {
    process.env.DB_WORKER_POOL_MAX = '8'
    vi.resetModules()
    const { workerPool } = await import('./pool.js')
    expect(workerPool.options.max).toBe(8)
  })

  it('DB_REPLICA_POOL_MAX independently sizes the replica pool', async () => {
    process.env.DB_POOL_MAX = '20'
    process.env.DB_REPLICA_POOL_MAX = '30'
    vi.resetModules()
    const { pool, replicaPool } = await import('./pool.js')
    expect(pool.options.max).toBe(20)
    expect(replicaPool.options.max).toBe(30)
  })

  it('replica pool defaults to primary pool size when DB_REPLICA_POOL_MAX is unset', async () => {
    delete process.env.DB_REPLICA_POOL_MAX
    process.env.DB_POOL_MAX = '12'
    vi.resetModules()
    const { pool, replicaPool } = await import('./pool.js')
    expect(replicaPool.options.max).toBe(pool.options.max)
  })

  // ── Failure mode: out-of-range values rejected by config schema ───────────

  it('rejects DB_POOL_MAX = 0 (below minimum) at config validation time', async () => {
    process.env.DB_POOL_MAX = '0'
    vi.resetModules()
    await expect(import('./pool.js')).rejects.toThrow()
  })

  it('rejects DB_POOL_MAX > 200 (above maximum) at config validation time', async () => {
    process.env.DB_POOL_MAX = '201'
    vi.resetModules()
    await expect(import('./pool.js')).rejects.toThrow()
  })

  it('rejects DB_WORKER_POOL_MAX > 50 at config validation time', async () => {
    process.env.DB_WORKER_POOL_MAX = '51'
    vi.resetModules()
    await expect(import('./pool.js')).rejects.toThrow()
  })

  it('rejects DB_REPLICA_POOL_MAX > 200 at config validation time', async () => {
    process.env.DB_REPLICA_POOL_MAX = '201'
    vi.resetModules()
    await expect(import('./pool.js')).rejects.toThrow()
  })

  // ── Idle timeout ──────────────────────────────────────────────────────────

  it('default idleTimeoutMillis is 300 000 ms (5 minutes) when DB_POOL_IDLE_TIMEOUT_MS is unset', async () => {
    delete process.env.DB_POOL_IDLE_TIMEOUT_MS
    vi.resetModules()
    const { pool, workerPool, replicaPool } = await import('./pool.js')
    expect(pool.options.idleTimeoutMillis).toBe(300_000)
    expect(workerPool.options.idleTimeoutMillis).toBe(300_000)
    expect(replicaPool.options.idleTimeoutMillis).toBe(300_000)
  })

  it('idleTimeoutMillis can be overridden via DB_POOL_IDLE_TIMEOUT_MS', async () => {
    process.env.DB_POOL_IDLE_TIMEOUT_MS = '60000'
    vi.resetModules()
    const { pool, workerPool, replicaPool } = await import('./pool.js')
    expect(pool.options.idleTimeoutMillis).toBe(60_000)
    expect(workerPool.options.idleTimeoutMillis).toBe(60_000)
    expect(replicaPool.options.idleTimeoutMillis).toBe(60_000)
  })

  // ── Tenant connection budget ──────────────────────────────────────────────

  it('rejects a tenant that exceeds its connection budget', async () => {
    process.env.DB_TENANT_CONNECTION_BUDGET = '1'

    vi.spyOn(Pool.prototype, 'connect').mockResolvedValueOnce({
      release: vi.fn(),
    } as any)

    vi.resetModules()
    const { pool, TenantConnectionBudgetError } = await import('./pool.js')
    const { runWithTenant } = await import('../utils/tenantContext.js')

    const firstClient = await runWithTenant('tenant-budget', () => pool.connect())

    await expect(
      runWithTenant('tenant-budget', () => pool.connect())
    ).rejects.toMatchObject({
      name: TenantConnectionBudgetError.name,
      tenantId: 'tenant-budget',
      limit: 1,
      code: 'rate_limit_exceeded',
    })

    firstClient.release()
  })

  // ── withReplica ────────────────────────────────────────────────────────────

  it('withReplica uses replicaPool when lag is within bounds', async () => {
    const { withReplica, replicaPool } = await import('./pool.js')
    vi.spyOn(replicaPool, 'query').mockResolvedValueOnce({ rows: [{ lag_ms: 10 }] } as any)
    const operation = vi.fn().mockResolvedValue('success')
    const result = await withReplica(operation, { maxLagMs: 100 })
    expect(result).toBe('success')
    expect(operation).toHaveBeenCalledWith(replicaPool)
  })

  it('withReplica falls back to pool when lag exceeds maxLagMs', async () => {
    const { pool, withReplica, replicaPool } = await import('./pool.js')
    vi.spyOn(replicaPool, 'query').mockResolvedValueOnce({ rows: [{ lag_ms: 500 }] } as any)
    const operation = vi.fn().mockResolvedValue('success')
    const result = await withReplica(operation, { maxLagMs: 100 })
    expect(result).toBe('success')
    expect(operation).toHaveBeenCalledWith(pool)
  })

  it('withReplica falls back to pool when replica query throws', async () => {
    const { pool, withReplica, replicaPool } = await import('./pool.js')
    vi.spyOn(replicaPool, 'query').mockRejectedValueOnce(new Error('Connection refused'))
    const operation = vi.fn().mockResolvedValue('success')
    const result = await withReplica(operation)
    expect(result).toBe('success')
    expect(operation).toHaveBeenCalledWith(pool)
  })

  it('withReplica throws when lag is high and fallback is false', async () => {
    const { withReplica, replicaPool } = await import('./pool.js')
    vi.spyOn(replicaPool, 'query').mockResolvedValueOnce({ rows: [{ lag_ms: 500 }] } as any)
    const operation = vi.fn()
    await expect(withReplica(operation, { maxLagMs: 100, fallback: false })).rejects.toThrow('Replica lag too high: 500ms')
    expect(operation).not.toHaveBeenCalled()
  })

  // ── Deprecated envInt still works for compatibility ───────────────────────

  it('envInt (deprecated) returns fallback for missing env var', async () => {
    const { envInt } = await import('./pool.js')
    expect(envInt('MISSING_VAR_TEST', 42)).toBe(42)
  })

  it('envInt (deprecated) returns fallback for non-numeric string', async () => {
    const { envInt } = await import('./pool.js')
    process.env.NON_NUMERIC_TEST = 'not_a_number'
    expect(envInt('NON_NUMERIC_TEST', 42)).toBe(42)
  })

  it('envInt (deprecated) returns parsed number for valid string', async () => {
    const { envInt } = await import('./pool.js')
    process.env.VALID_NUM_TEST = '99'
    expect(envInt('VALID_NUM_TEST', 42)).toBe(99)
  })
})
