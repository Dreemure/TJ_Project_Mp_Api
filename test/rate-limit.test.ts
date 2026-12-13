/**
 * 限流单测：档位分类、验证码按 IP 限流、429 契约与多 IP 隔离。
 *
 * 注入内存 store，测试不依赖真 Redis；`RATE_LIMIT_TRUST_PROXY=true`
 * 让 `X-Forwarded-For` 参与取 IP（生产 proxy 形态的等价行为）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoordinationStore } from '../src/db/coordination.js';

process.env.RATE_LIMIT_ENABLED = 'true';
process.env.RATE_LIMIT_CAPTCHA_PER_MINUTE = '10';
process.env.RATE_LIMIT_TRUST_PROXY = 'true';

const {
  classifyRateLimit,
  describeRateLimit,
  enforceRateLimit,
  setRateLimitStoreForTest,
} = await import('../src/middleware/ratelimit.js');
const { AppError } = await import('../src/utils/errors.js');
const { MemoryCoordinationStore } = await import('../src/db/coordination.js');

class RecordingStore implements CoordinationStore {
  readonly mode = 'memory' as const;
  readonly consumeKeys: string[] = [];
  private readonly inner = new MemoryCoordinationStore();

  async consume(key: string, seconds: number) {
    this.consumeKeys.push(key);
    return this.inner.consume(key, seconds);
  }

  incr(key: string, ttlSeconds: number) {
    return this.inner.incr(key, ttlSeconds);
  }

  get(key: string) {
    return this.inner.get(key);
  }

  set(key: string, value: string, ttlSeconds: number) {
    return this.inner.set(key, value, ttlSeconds);
  }

  del(key: string) {
    return this.inner.del(key);
  }

  mget(keys: readonly string[]) {
    return this.inner.mget(keys);
  }
}

function request(ip: string, path = '/api/auth/captcha', method = 'GET'): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { 'x-forwarded-for': ip },
  });
}

test('路由档位分类：验证码、登录、刷新、读写与探针豁免', () => {
  assert.equal(classifyRateLimit('GET', '/api/auth/captcha'), 'captcha');
  assert.equal(classifyRateLimit('GET', '/api/auth/captcha/'), 'captcha');
  assert.equal(classifyRateLimit('POST', '/api/auth/wx-login'), 'login');
  assert.equal(classifyRateLimit('POST', '/api/auth/phone-login'), 'login');
  assert.equal(classifyRateLimit('POST', '/api/auth/refresh'), 'refresh');
  assert.equal(classifyRateLimit('GET', '/api/user/profile'), 'read');
  assert.equal(classifyRateLimit('POST', '/api/order'), 'write');
  assert.equal(classifyRateLimit('GET', '/health'), null);
  assert.equal(classifyRateLimit('GET', '/metrics'), null);
});

test('验证码按 IP 限流：第 11 次返回 429，另一个 IP 不受影响', async () => {
  const store = new RecordingStore();
  setRateLimitStoreForTest(store as never);

  // 前 10 次放行（这里只验证限流层，验证码服务本身不在测试范围内）
  for (let i = 0; i < 10; i += 1) {
    await enforceRateLimit(request('203.0.113.9'));
  }

  await assert.rejects(
    () => enforceRateLimit(request('203.0.113.9')),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.httpStatus, 429);
      assert.equal(error.headers?.['retry-after'], '60');
      assert.equal(error.headers?.['x-ratelimit-scope'], 'ip');
      assert.equal(error.headers?.['x-ratelimit-rule'], 'captcha/1m:ip');
      return true;
    },
  );

  // 每个 IP 独立计数：换一个 IP 仍然可以请求
  await enforceRateLimit(request('203.0.113.10'));

  // 键名带 `mp:rl:<档位>:<窗口>:ip:<地址>` 前缀，线上可按前缀排查
  assert.equal(store.consumeKeys[0], 'mp:rl:captcha:60:ip:203.0.113.9');
  assert.equal(store.consumeKeys[10], 'mp:rl:captcha:60:ip:203.0.113.9');

  const described = describeRateLimit();
  assert.equal(described.store, 'memory');
  assert.equal(described.captcha, '10/min（按 IP）');
  assert.match(String(described.note), /captcha/);

  setRateLimitStoreForTest(null);
});

test('验证码以外的读接口不受 captcha 配额影响', async () => {
  const store = new MemoryCoordinationStore();
  setRateLimitStoreForTest(store);

  for (let i = 0; i < 10; i += 1) {
    await enforceRateLimit(request('198.51.100.7'));
  }
  // 同样 IP 的普通读请求走 read 档位（默认 240/min），不会被 captcha 计数拦住
  await enforceRateLimit(request('198.51.100.7', '/api/user/profile'));

  setRateLimitStoreForTest(null);
});
