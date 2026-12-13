/**
 * 共享存储单测：内存实现、Redis 实现（假客户端）与故障降级。
 *
 * 不起真 Redis：CI 和本地开发都不该为了跑单测装一个依赖。
 * 假 Redis 只实现 `RedisLike` 的五个方法，Lua 脚本按返回值形状区分：
 * `consume` 返回 `{count, ttl}`，`incr` 返回单个数字。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MemoryCoordinationStore,
  RedisCoordinationStore,
  ResilientCoordinationStore,
  type CoordinationStore,
  type RedisLike,
} from '../src/db/coordination.js';

class FakeRedis implements RedisLike {
  private readonly values = new Map<string, { value: string; expiresAt: number }>();

  constructor(private now = 0) {}

  private live(key: string): { value: string; expiresAt: number } | null {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now) {
      this.values.delete(key);
      return null;
    }
    return entry;
  }

  private ttlOf(key: string): number {
    const entry = this.values.get(key);
    return entry ? Math.max(1, Math.ceil((entry.expiresAt - this.now) / 1000)) : -1;
  }

  async eval(script: string, _numKeys: number, ...args: Array<string | number>): Promise<unknown> {
    const key = String(args[0]);
    const seconds = Number(args[1]);
    const current = Number(this.live(key)?.value ?? 0) + 1;
    const isConsume = script.includes('return {current, ttl}');
    // consume 只在首次写入时设置 TTL；incr 每次续期。两者必须与真实 Lua 一致。
    const existingTtl = this.ttlOf(key);
    const nextTtl = isConsume && existingTtl > 0 ? existingTtl : seconds;
    this.values.set(key, { value: String(current), expiresAt: this.now + nextTtl * 1000 });
    return isConsume ? [current, nextTtl] : current;
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, _mode: 'EX', seconds: number): Promise<unknown> {
    this.values.set(key, { value, expiresAt: this.now + seconds * 1000 });
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.values.delete(key)) deleted += 1;
    }
    return deleted;
  }

  async mget(...keys: string[]): Promise<Array<string | null>> {
    return keys.map((key) => this.live(key)?.value ?? null);
  }

  advance(seconds: number): void {
    this.now += seconds;
  }

  /** 用真实 TTL 断言"首次写入必须带过期时间"，避免留下永不过期的键 */
  ttl(key: string): number {
    return this.ttlOf(key);
  }
}

test('内存实现：consume 计数、TTL 与窗口过期', async () => {
  let now = 1_000_000;
  const store = new MemoryCoordinationStore(() => now);

  assert.deepEqual(await store.consume('k', 30), { count: 1, ttl: 30 });
  assert.deepEqual(await store.consume('k', 30), { count: 2, ttl: 30 });

  now += 31_000;
  assert.deepEqual(await store.consume('k', 30), { count: 1, ttl: 30 });
});

test('内存实现：set/get/del/incr 的 TTL 与续期', async () => {
  let now = 1_000_000;
  const store = new MemoryCoordinationStore(() => now);

  await store.set('token', 'v1', 10);
  assert.equal(await store.get('token'), 'v1');
  assert.equal(await store.incr('metric', 10), 1);
  assert.equal(await store.incr('metric', 10), 2);
  assert.deepEqual(await store.mget(['token', 'metric', 'missing']), ['v1', '2', null]);

  await store.del('token');
  assert.equal(await store.get('token'), null);

  now += 11_000;
  assert.equal(await store.get('metric'), null);
});

test('Redis 实现：Lua 原子计数、TTL 与键值操作', async () => {
  const redis = new FakeRedis();
  const store = new RedisCoordinationStore(redis);

  assert.deepEqual(await store.consume('mp:rl:captcha:60:ip:1.2.3.4', 60), { count: 1, ttl: 60 });
  assert.deepEqual(await store.consume('mp:rl:captcha:60:ip:1.2.3.4', 60), { count: 2, ttl: 60 });
  assert.equal(redis.ttl('mp:rl:captcha:60:ip:1.2.3.4'), 60);

  // incr 每次续期，避免指标键在最后一次请求 7 天后才消失
  assert.equal(await store.incr('mp:metrics:http:total', 20), 1);
  redis.advance(10);
  assert.equal(await store.incr('mp:metrics:http:total', 20), 2);
  assert.equal(redis.ttl('mp:metrics:http:total'), 20);

  await store.set('mp:gw:token:jkt:42', '{"token":"t"}', 30);
  assert.equal(await store.get('mp:gw:token:jkt:42'), '{"token":"t"}');
  assert.deepEqual(await store.mget(['mp:gw:token:jkt:42', 'none']), ['{"token":"t"}', null]);
  await store.del('mp:gw:token:jkt:42');
  assert.equal(await store.get('mp:gw:token:jkt:42'), null);
});

test('ResilientCoordinationStore：Redis 故障时退回内存，恢复后回到 Redis', async () => {
  let failing = true;
  const primary: CoordinationStore = {
    mode: 'redis',
    async consume() {
      if (failing) throw new Error('redis down');
      return { count: 9, ttl: 60 };
    },
    async incr() {
      if (failing) throw new Error('redis down');
      return 9;
    },
    async get() {
      if (failing) throw new Error('redis down');
      return 'remote';
    },
    async set() {
      if (failing) throw new Error('redis down');
    },
    async del() {
      if (failing) throw new Error('redis down');
    },
    async mget() {
      if (failing) throw new Error('redis down');
      return ['remote'];
    },
  };
  const fallback = new MemoryCoordinationStore();
  const store = new ResilientCoordinationStore(primary, fallback);

  assert.equal(store.mode, 'redis');
  assert.deepEqual(await store.consume('k', 60), { count: 1, ttl: 60 });
  await store.set('t', 'memory', 60);
  assert.equal(await store.get('t'), 'memory');
  assert.equal(await store.incr('m', 60), 1);

  failing = false;
  assert.deepEqual(await store.consume('k', 60), { count: 9, ttl: 60 });
  assert.equal(await store.get('t'), 'remote');
});

