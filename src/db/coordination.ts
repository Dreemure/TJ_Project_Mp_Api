/**
 * 多副本共享的计数/键值存储。
 *
 * 这里只解决三件事，别把它做成通用缓存（通用读缓存已经在 cache.service.ts）：
 *   1. 固定窗口计数：限流（`consume`）与指标自增（`incr`）；
 *   2. 短 TTL 键值：BFF -> 网关的委托令牌缓存；
 *   3. **没有 Redis 时退回进程内存**：本地开发不应该被迫起一个 Redis。
 *
 * 为什么单独抽一层而不是各处直接 `getRedis()`：
 *   - 限流/指标/令牌缓存都需要"Redis 不可用时怎么办"的相同语义，
 *     分散实现必然出现三套不一致的降级逻辑；
 *   - 测试可以注入内存实现或假 Redis，不必连真依赖；
 *   - 所有键名、TTL 的单位都在这里统一，不会出现毫秒/秒混用。
 *
 * ⚠️ 语义边界：
 *   - `getCoordinationStore()` 是**主存储**：显式配置了 Redis 就是 Redis，
 *     否则是内存。限流必须用它 —— Redis 配了但挂了时应该按 failMode 拒绝，
 *     不能悄悄退回内存把阈值放大成"每 worker 一份"。
 *   - `getResilientStore()` 是**可降级存储**：Redis 单次操作失败时退回内存，
 *     给"丢了最多重新签一次令牌 / 少记几个指标"这类可以容忍的场景用。
 */
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { getRedis } from './redis.js';

export type CoordinationMode = 'redis' | 'memory';

export interface ConsumeResult {
  /** 当前窗口内的请求数（包含本次） */
  count: number;
  /** 窗口剩余秒数，至少 1 */
  ttl: number;
}

export interface CoordinationStore {
  readonly mode: CoordinationMode;
  /**
   * 固定窗口计数：首次写入时设置 `seconds` 秒 TTL，返回计数与剩余 TTL。
   * 必须原子（Redis 用 Lua），否则 INCR 后进程崩溃会留下永不过期的键。
   */
  consume(key: string, seconds: number): Promise<ConsumeResult>;
  /** 自增并刷新 TTL，返回自增后的值（指标计数用） */
  incr(key: string, ttlSeconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  mget(keys: readonly string[]): Promise<Array<string | null>>;
}

/** 测试里可替换的最小 Redis 形状，避免为了单测起一个真 Redis */
export interface RedisLike {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  mget(...keys: string[]): Promise<Array<string | null>>;
}

/** 与 middleware/ratelimit.ts 里原来的脚本保持一致：INCR + 首次 EXPIRE + 回传 TTL */
const CONSUME_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = ARGV[1]
end
return {current, ttl}
`;

/** 指标：每次自增都刷新 TTL（滑动保留），键不会在最后一次请求后 7 天立即消失 */
const INCR_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[1])
return current
`;

function positiveSeconds(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.ceil(value));
}

interface MemoryEntry {
  value: string;
  expiresAt: number;
}

interface MemoryCounter {
  value: number;
  expiresAt: number;
}

/**
 * 进程内存实现。
 *
 * 只用于两种场景：没有配置 Redis 的本地开发，以及 Redis 单次故障时的降级。
 * ⚠️ 多副本下它**不共享**，所以绝不能在没有告警的情况下成为默认路径。
 */
export class MemoryCoordinationStore implements CoordinationStore {
  readonly mode = 'memory' as const;

  private readonly entries = new Map<string, MemoryEntry>();
  private readonly counters = new Map<string, MemoryCounter>();
  private ops = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  private maybeSweep(now: number): void {
    // 降级期可能持续几小时，键会随 IP/用户增长；每 1024 次操作清一次过期项，
    // 避免内存 fallback 变成内存泄漏。正常量级下这次扫描的开销可以忽略。
    this.ops += 1;
    if (this.ops % 1024 !== 0) return;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    for (const [key, counter] of this.counters) {
      if (counter.expiresAt <= now) this.counters.delete(key);
    }
  }

  private liveEntry(key: string, now: number): MemoryEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  private liveCounter(key: string, now: number): MemoryCounter | null {
    const counter = this.counters.get(key);
    if (!counter) return null;
    if (counter.expiresAt <= now) {
      this.counters.delete(key);
      return null;
    }
    return counter;
  }

  async consume(key: string, seconds: number): Promise<ConsumeResult> {
    const now = this.now();
    this.maybeSweep(now);
    const ttlSeconds = positiveSeconds(seconds, 60);
    const existing = this.liveCounter(key, now);
    if (existing) {
      existing.value += 1;
      return {
        count: existing.value,
        ttl: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
      };
    }
    this.counters.set(key, { value: 1, expiresAt: now + ttlSeconds * 1000 });
    return { count: 1, ttl: ttlSeconds };
  }

  async incr(key: string, ttlSeconds: number): Promise<number> {
    const now = this.now();
    this.maybeSweep(now);
    const ttl = positiveSeconds(ttlSeconds, 60);
    const existing = this.liveCounter(key, now);
    if (existing) {
      existing.value += 1;
      // 与 Redis 版一致：每次自增都续期，形成滑动保留
      existing.expiresAt = now + ttl * 1000;
      return existing.value;
    }
    this.counters.set(key, { value: 1, expiresAt: now + ttl * 1000 });
    return 1;
  }

  async get(key: string): Promise<string | null> {
    const now = this.now();
    const entry = this.liveEntry(key, now);
    if (entry) return entry.value;
    const counter = this.liveCounter(key, now);
    return counter ? String(counter.value) : null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    const now = this.now();
    this.maybeSweep(now);
    this.entries.set(key, { value, expiresAt: now + positiveSeconds(ttlSeconds, 60) * 1000 });
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
    this.counters.delete(key);
  }

  async mget(keys: readonly string[]): Promise<Array<string | null>> {
    const now = this.now();
    return keys.map((key) => {
      const entry = this.liveEntry(key, now);
      if (entry) return entry.value;
      const counter = this.liveCounter(key, now);
      return counter ? String(counter.value) : null;
    });
  }
}

/** Redis 实现。所有 TTL 都是秒，调用方不需要关心 `EX` 的写法。 */
export class RedisCoordinationStore implements CoordinationStore {
  readonly mode = 'redis' as const;

  constructor(private readonly client: RedisLike) {}

  async consume(key: string, seconds: number): Promise<ConsumeResult> {
    const ttlSeconds = positiveSeconds(seconds, 60);
    const raw = await this.client.eval(CONSUME_SCRIPT, 1, key, String(ttlSeconds));
    const result = Array.isArray(raw) ? raw : [];
    return {
      count: Number(result[0] ?? 0),
      ttl: Math.max(1, Number(result[1] ?? ttlSeconds)),
    };
  }

  async incr(key: string, ttlSeconds: number): Promise<number> {
    const ttl = positiveSeconds(ttlSeconds, 60);
    const raw = await this.client.eval(INCR_SCRIPT, 1, key, String(ttl));
    return Number(raw ?? 0);
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.client.set(key, value, 'EX', positiveSeconds(ttlSeconds, 60));
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async mget(keys: readonly string[]): Promise<Array<string | null>> {
    if (keys.length === 0) return [];
    return this.client.mget(...keys);
  }
}

/**
 * 可降级包装：Redis 操作抛错时退回内存，并在**每个故障周期**只 warn 一次。
 *
 * 只给令牌缓存和指标用。限流绝不能包这一层 —— 那会让"Redis 挂了"变成
 * "每个 worker 各自限流"，正是审计里 P1 要修的问题。
 */
export class ResilientCoordinationStore implements CoordinationStore {
  readonly mode: CoordinationMode;

  private degraded = false;

  constructor(
    private readonly primary: CoordinationStore,
    private readonly fallback: CoordinationStore,
  ) {
    this.mode = primary.mode;
  }

  private noteFailure(action: string, e: unknown): void {
    if (this.degraded) {
      logger.debug('共享存储操作失败，已退回进程内存', {
        action,
        reason: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    this.degraded = true;
    logger.warn('Redis 共享存储暂不可用，令牌缓存/指标计数退回进程内存（多副本下不再一致）', {
      action,
      reason: e instanceof Error ? e.message : String(e),
      target: env.redis.url === '' ? `${env.redis.host}:${env.redis.port}` : '(REDIS_URL)',
    });
  }

  private noteSuccess(): void {
    if (this.degraded) {
      this.degraded = false;
      logger.info('Redis 共享存储已恢复，令牌缓存/指标计数重新走 Redis');
    }
  }

  private async run<T>(action: string, primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    try {
      const value = await primary();
      this.noteSuccess();
      return value;
    } catch (e) {
      this.noteFailure(action, e);
      return fallback();
    }
  }

  consume(key: string, seconds: number): Promise<ConsumeResult> {
    return this.run('consume', () => this.primary.consume(key, seconds), () =>
      this.fallback.consume(key, seconds));
  }

  incr(key: string, ttlSeconds: number): Promise<number> {
    return this.run('incr', () => this.primary.incr(key, ttlSeconds), () =>
      this.fallback.incr(key, ttlSeconds));
  }

  get(key: string): Promise<string | null> {
    return this.run('get', () => this.primary.get(key), () => this.fallback.get(key));
  }

  set(key: string, value: string, ttlSeconds: number): Promise<void> {
    return this.run('set', () => this.primary.set(key, value, ttlSeconds), () =>
      this.fallback.set(key, value, ttlSeconds));
  }

  del(key: string): Promise<void> {
    return this.run('del', () => this.primary.del(key), () => this.fallback.del(key));
  }

  mget(keys: readonly string[]): Promise<Array<string | null>> {
    return this.run('mget', () => this.primary.mget(keys), () => this.fallback.mget(keys));
  }
}

const memoryStore = new MemoryCoordinationStore();

let primaryStore: CoordinationStore | null = null;
let resilientStore: CoordinationStore | null = null;
let memoryFallbackWarned = false;

/** 主存储：配置了 Redis 就是 Redis，否则是进程内存（会打一次 warn）。 */
export function getCoordinationStore(): CoordinationStore {
  if (primaryStore) return primaryStore;
  if (!env.redis.configured) {
    if (!memoryFallbackWarned) {
      memoryFallbackWarned = true;
      logger.warn('未配置 Redis，限流/令牌缓存/指标使用进程内存实现', {
        impact: '仅单进程有效；多副本部署会各自计数，必须配置 Redis',
        hint: '设置 REDIS_URL（推荐）或 REDIS_HOST/REDIS_PORT 即可启用',
      });
    }
    primaryStore = memoryStore;
    return primaryStore;
  }
  primaryStore = new RedisCoordinationStore(getRedis() as unknown as RedisLike);
  return primaryStore;
}

/** 可降级存储：给"Redis 出错也能退化成单机"的令牌缓存与指标用。 */
export function getResilientStore(): CoordinationStore {
  if (resilientStore) return resilientStore;
  const primary = getCoordinationStore();
  resilientStore = primary.mode === 'redis'
    ? new ResilientCoordinationStore(primary, memoryStore)
    : primary;
  return resilientStore;
}

/** 启动日志/健康检查用：当前计数是否真的跨副本共享。 */
export function isDistributedCoordination(): boolean {
  return env.redis.configured;
}

/** 仅供测试：重置单例，避免不同测试共享计数。 */
export function resetCoordinationStoreForTest(): void {
  primaryStore = null;
  resilientStore = null;
  memoryFallbackWarned = false;
}
