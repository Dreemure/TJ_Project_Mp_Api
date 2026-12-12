/**
 * Redis JSON 缓存。
 *
 * 定位：只服务"允许降级"的读路径。Redis 连不上时所有函数都退回直接回源，
 * 不把缓存故障变成业务故障；warn 每个故障周期只打一次，避免日志刷屏。
 *
 * 三个关键点：
 *   1. 空值缓存：loader 返回 null/undefined 时写 60s，挡住"查不到 -> 反复穿透"；
 *   2. 互斥重建：Redis SET NX 锁（PX 过期）保证同一 key 只有一个进程回源，
 *      拿不到锁的请求最多等 1.5s，仍没有结果就直接回源，绝不无限等待；
 *   3. 过期保留：条目在 Redis 里比"新鲜期"多留一段（staleSeconds），
 *      供 getOrSetJsonStale 在上游故障时兜底（stale-if-error）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { getRedis } from '../db/redis.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

const CACHE_PREFIX = 'mp:cache:';
const LOCK_PREFIX = 'mp:cache:lock:';
/** 空值固定缓存 60s，与调用方 ttl 无关 */
const NULL_VALUE_TTL_MS = 60_000;
/** 锁的自动过期时间：持有者进程崩溃时最多锁 10s */
const LOCK_TTL_MS = 10_000;
/** 拿不到锁时的最长等待时间，超时直接回源 */
const LOCK_WAIT_MS = 1_500;
const LOCK_POLL_MS = 60;
const MAX_TTL_MS = 86_400_000;
const MAX_STALE_MS = 7 * 86_400_000;
/** CAS 解锁，避免误删别的进程刚拿到的锁 */
const UNLOCK_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export interface StaleJsonResult<T> {
  value: T;
  /** true 表示回源失败，返回的是已过期但仍在保留窗口内的数据 */
  stale: boolean;
}

interface CacheEntry {
  value: unknown;
  /** 新鲜期截止时间（epoch ms） */
  freshUntil: number;
}

let degradedWarned = false;
let connectPromise: Promise<boolean> | null = null;

function errorReason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Redis 故障只在每个故障周期 warn 一次，其它降级记为 debug */
function noteRedisDegraded(action: string, e: unknown): void {
  if (degradedWarned) {
    logger.debug('Redis 缓存操作失败，继续降级', { action, reason: errorReason(e) });
    return;
  }
  degradedWarned = true;
  logger.warn('Redis 缓存不可用，降级为直接回源', {
    action,
    reason: errorReason(e),
    target: `${env.redis.host}:${env.redis.port}`,
  });
}

/** 任一成功操作都说明 Redis 已恢复，允许下一次故障重新 warn */
function noteRedisOk(): void {
  degradedWarned = false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toMs(seconds: number, maxMs: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.max(1, Math.ceil(seconds * 1000)), maxMs);
}

function assertCacheKey(key: string): void {
  if (typeof key !== 'string' || key.trim() === '') {
    throw AppError.internal('缓存 key 不能为空');
  }
}

/**
 * 取一个可用的 Redis 连接；未连接时只尝试连一次。
 * 连不上返回 null，调用方直接回源 —— 缓存绝不能拖住业务请求。
 */
async function ensureRedis(): Promise<Redis | null> {
  const client = getRedis();
  // 经函数读取状态：connect() 会异步改写 status，TS 的控制流收窄在这里不成立
  if (redisStatus(client) === 'ready') return client;

  if (redisStatus(client) === 'wait') {
    connectPromise ??= (async () => {
      try {
        await client.connect();
        return true;
      } catch (e) {
        noteRedisDegraded('connect', e);
        return false;
      }
    })();
    await connectPromise;
  }

  return redisStatus(client) === 'ready' ? client : null;
}

function redisStatus(client: Redis): string {
  return client.status;
}

async function readEntry(redis: Redis, fullKey: string): Promise<CacheEntry | null> {
  let raw: string | null;
  try {
    raw = await redis.get(fullKey);
    noteRedisOk();
  } catch (e) {
    noteRedisDegraded('get', e);
    return null;
  }
  if (raw === null) return null;

  try {
    const parsed = JSON.parse(raw) as { v?: unknown; e?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.e !== 'number' || !Number.isFinite(parsed.e)) return null;
    return { value: parsed.v ?? null, freshUntil: parsed.e };
  } catch {
    // 脏数据按未命中处理，下一次写入会覆盖
    logger.debug('缓存内容不是合法 JSON，按未命中处理', { key: fullKey });
    return null;
  }
}

async function writeEntry(
  redis: Redis,
  fullKey: string,
  value: unknown,
  freshMs: number,
  staleMs: number,
): Promise<void> {
  const isNull = value === null || value === undefined;
  // 空值固定 60s，不受调用方 ttl 影响，专门用于防穿透
  const effectiveFreshMs = isNull ? NULL_VALUE_TTL_MS : freshMs;
  const retentionMs = isNull ? NULL_VALUE_TTL_MS : freshMs + staleMs;
  const entry = { v: value ?? null, e: Date.now() + effectiveFreshMs };

  let serialized: string;
  try {
    serialized = JSON.stringify(entry);
  } catch (e) {
    logger.debug('缓存值无法序列化，跳过写入', { key: fullKey, reason: errorReason(e) });
    return;
  }

  try {
    await redis.set(fullKey, serialized, 'PX', Math.max(1, Math.ceil(retentionMs)));
    noteRedisOk();
  } catch (e) {
    noteRedisDegraded('set', e);
  }
}

type LockResult =
  | { state: 'acquired'; token: string }
  | { state: 'busy' }
  | { state: 'unavailable' };

async function acquireLock(redis: Redis, lockKey: string): Promise<LockResult> {
  const token = randomUUID();
  try {
    const result = await redis.set(lockKey, token, 'PX', LOCK_TTL_MS, 'NX');
    noteRedisOk();
    return result === 'OK' ? { state: 'acquired', token } : { state: 'busy' };
  } catch (e) {
    noteRedisDegraded('lock', e);
    // Redis 出错时不要伪装成"锁被占用"去空等，直接回源
    return { state: 'unavailable' };
  }
}

async function releaseLock(redis: Redis, lockKey: string, token: string): Promise<void> {
  try {
    await redis.eval(UNLOCK_SCRIPT, 1, lockKey, token);
    noteRedisOk();
  } catch (e) {
    noteRedisDegraded('unlock', e);
  }
}

async function waitForFresh(redis: Redis, fullKey: string, waitMs: number): Promise<CacheEntry | null> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(LOCK_POLL_MS);
    const entry = await readEntry(redis, fullKey);
    if (entry && entry.freshUntil > Date.now()) return entry;
  }
  return null;
}

async function getOrSetInternal<T>(
  key: string,
  ttlSeconds: number,
  staleSeconds: number,
  loader: () => Promise<T>,
): Promise<StaleJsonResult<T>> {
  assertCacheKey(key);
  const freshMs = toMs(ttlSeconds, MAX_TTL_MS);
  if (freshMs <= 0) return { value: await loader(), stale: false };
  const staleMs = toMs(staleSeconds, MAX_STALE_MS);

  const redis = await ensureRedis();
  if (!redis) return { value: await loader(), stale: false };

  const fullKey = `${CACHE_PREFIX}${key}`;
  const lockKey = `${LOCK_PREFIX}${key}`;

  const existing = await readEntry(redis, fullKey);
  if (existing && existing.freshUntil > Date.now()) {
    return { value: existing.value as T, stale: false };
  }

  const loadAndStore = async (): Promise<StaleJsonResult<T>> => {
    const value = await loader();
    await writeEntry(redis, fullKey, value, freshMs, staleMs);
    return { value, stale: false };
  };

  // 回源失败时：有旧值就返回旧值（stale），没有就原样抛出
  const loadWithStaleFallback = async (): Promise<StaleJsonResult<T>> => {
    try {
      return await loadAndStore();
    } catch (e) {
      if (existing && staleMs > 0) {
        return { value: existing.value as T, stale: true };
      }
      throw e;
    }
  };

  const lock = await acquireLock(redis, lockKey);
  if (lock.state === 'unavailable') {
    return { value: await loader(), stale: false };
  }
  if (lock.state === 'acquired') {
    try {
      // 拿到锁后再查一次：前一个持有者可能刚写完
      const afterLock = await readEntry(redis, fullKey);
      if (afterLock && afterLock.freshUntil > Date.now()) {
        return { value: afterLock.value as T, stale: false };
      }
      return await loadWithStaleFallback();
    } finally {
      await releaseLock(redis, lockKey, lock.token);
    }
  }

  // 没抢到锁：短暂等别人写完，等不到就自己回源
  const waited = await waitForFresh(redis, fullKey, LOCK_WAIT_MS);
  if (waited) return { value: waited.value as T, stale: false };
  return loadWithStaleFallback();
}

/**
 * 读缓存，未命中则回源并写入。
 *
 * - Redis 不可用时直接执行 loader（不缓存）；
 * - loader 返回 null/undefined 时按空值缓存 60s；
 * - 同 key 并发只有抢到锁的请求回源，其余先等 1.5s 再决定。
 */
export async function getOrSetJson<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  const result = await getOrSetInternal<T>(key, ttlSeconds, 0, loader);
  return result.value;
}

/**
 * 带 stale-if-error 的读缓存：条目过期后仍在 Redis 保留 staleSeconds，
 * 回源失败时返回旧值并标记 stale=true；没有旧值则原样抛出 loader 的错误。
 */
export async function getOrSetJsonStale<T>(
  key: string,
  ttlSeconds: number,
  staleSeconds: number,
  loader: () => Promise<T>,
): Promise<StaleJsonResult<T>> {
  return getOrSetInternal<T>(key, ttlSeconds, staleSeconds, loader);
}

/** 删除缓存（业务写入后失效）。Redis 不可用时静默跳过，不影响主流程。 */
export async function del(key: string): Promise<void> {
  assertCacheKey(key);
  const redis = await ensureRedis();
  if (!redis) return;
  try {
    await redis.del(`${CACHE_PREFIX}${key}`);
    noteRedisOk();
  } catch (e) {
    noteRedisDegraded('del', e);
  }
}

/** 诊断/冒烟用：把任意 key 映射成稳定的 Redis key（不暴露原始长 key）。 */
export function digestCacheKey(key: string): string {
  return createHash('sha256').update(key).digest('base64url');
}
