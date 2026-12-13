/**
 * 委托令牌缓存单测：多副本共享、提前刷新、强制刷新与脏数据容错。
 *
 * 用内存 store 模拟两个副本共用同一份 Redis：两个 cache 实例 → 只签一次名。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MemoryCoordinationStore,
  type CoordinationStore,
  type ConsumeResult,
} from '../src/db/coordination.js';
import {
  DEFAULT_REFRESH_SKEW_SECONDS,
  DelegationTokenCache,
  TOKEN_CACHE_PREFIX,
  tokenCacheKey,
} from '../src/services/delegation-token-cache.js';

class RecordingStore implements CoordinationStore {
  readonly mode = 'memory' as const;
  readonly sets: Array<{ key: string; ttl: number }> = [];
  private readonly inner = new MemoryCoordinationStore();

  consume(key: string, seconds: number): Promise<ConsumeResult> {
    return this.inner.consume(key, seconds);
  }

  incr(key: string, ttlSeconds: number): Promise<number> {
    return this.inner.incr(key, ttlSeconds);
  }

  get(key: string): Promise<string | null> {
    return this.inner.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.sets.push({ key, ttl: ttlSeconds });
    await this.inner.set(key, value, ttlSeconds);
  }

  del(key: string): Promise<void> {
    return this.inner.del(key);
  }

  mget(keys: readonly string[]): Promise<Array<string | null>> {
    return this.inner.mget(keys);
  }
}

function signer(counter: { count: number }) {
  return (_userId: string, now: number) => {
    counter.count += 1;
    return { token: `token-${counter.count}`, expiresAt: now + 300 };
  };
}

test('两个副本共享同一份令牌：只签名一次', async () => {
  let now = 1_000;
  const store = new RecordingStore();
  const signed = { count: 0 };
  const make = () =>
    new DelegationTokenCache(store, 'jkt-test', signer(signed), DEFAULT_REFRESH_SKEW_SECONDS, () => now);

  const replicaA = make();
  const replicaB = make();

  assert.equal((await replicaA.get('42')).token, 'token-1');
  // 副本 B 本地没有，但共享缓存命中，不会重新签名
  assert.equal((await replicaB.get('42')).token, 'token-1');
  assert.equal(signed.count, 1);

  const written = store.sets[0];
  assert.equal(written?.key, `${TOKEN_CACHE_PREFIX}jkt-test:42`);
  assert.equal(written?.ttl, 270); // 300s 有效期 - 30s 提前刷新
});

test('本地热缓存命中不访问共享存储', async () => {
  const store = new RecordingStore();
  const signed = { count: 0 };
  const cache = new DelegationTokenCache(store, 'jkt-test', signer(signed));

  await cache.get('7');
  assert.equal((await cache.get('7')).token, 'token-1');
  assert.equal(signed.count, 1);
  assert.equal(cache.stats().cachedUsers, 1);
});

test('剩余寿命不足 skew 时提前重签', async () => {
  let now = 1_000;
  const store = new RecordingStore();
  const signed = { count: 0 };
  const cache = new DelegationTokenCache(store, 'jkt-test', signer(signed), 30, () => now);

  assert.equal((await cache.get('9')).token, 'token-1');
  now += 271; // 300 - 271 = 29s，低于 30s 的刷新阈值
  assert.equal((await cache.get('9')).token, 'token-2');
  assert.equal(signed.count, 2);
});

test('refresh 跳过缓存并删除旧键', async () => {
  let now = 1_000;
  const store = new RecordingStore();
  const signed = { count: 0 };
  const cache = new DelegationTokenCache(store, 'jkt-test', signer(signed), 30, () => now);

  await cache.get('11');
  assert.equal((await cache.refresh('11')).token, 'token-2');
  assert.equal(signed.count, 2);
  assert.equal(await store.get(tokenCacheKey('jkt-test', '11')), JSON.stringify({ token: 'token-2', expiresAt: 1_300 }));
});

test('共享缓存里的脏数据按未命中处理', async () => {
  let now = 1_000;
  const store = new RecordingStore();
  const signed = { count: 0 };
  const cache = new DelegationTokenCache(store, 'jkt-test', signer(signed), 30, () => now);

  await store.set(tokenCacheKey('jkt-test', '13'), 'not-json', 100);
  assert.equal((await cache.get('13')).token, 'token-1');
  assert.equal(signed.count, 1);
});

test('不同 DPoP 指纹的缓存键互不串用', async () => {
  let now = 1_000;
  const store = new RecordingStore();
  const signed = { count: 0 };
  const a = new DelegationTokenCache(store, 'jkt-a', signer(signed), 30, () => now);
  const b = new DelegationTokenCache(store, 'jkt-b', signer(signed), 30, () => now);

  assert.equal((await a.get('42')).token, 'token-1');
  assert.equal((await b.get('42')).token, 'token-2');
  assert.notEqual(
    tokenCacheKey('jkt-a', '42'),
    tokenCacheKey('jkt-b', '42'),
  );
});
