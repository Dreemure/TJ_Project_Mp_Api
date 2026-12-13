/**
 * 指标单测：进程内计数、共享计数汇总、Prometheus 文本与降级标记。
 *
 * 用内存 store 模拟 Redis 汇总：`recordRequest` 写入后，
 * `metricsText` 应优先读共享计数；读不到时才回退本地。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCoordinationStore } from '../src/db/coordination.js';
import {
  formatMetricsText,
  metricsText,
  recordRequest,
  setMetricsStoreForTest,
} from '../src/middleware/observability.js';

test('共享计数：两个请求写入后 /metrics 汇总为 2', async () => {
  const store = new MemoryCoordinationStore();
  setMetricsStoreForTest(store);

  recordRequest(200, 5);
  recordRequest(500, 7);

  const text = await metricsText();
  assert.match(text, /^mp_http_requests_total 2$/m);
  assert.match(text, /^mp_http_responses_total\{status="2xx"\} 1$/m);
  assert.match(text, /^mp_http_responses_total\{status="5xx"\} 1$/m);
  assert.match(text, /^mp_metrics_distributed 0$/m);

  setMetricsStoreForTest(null);
});

test('共享存储里已有其他副本的计数时，以共享值为准', async () => {
  const store = new MemoryCoordinationStore();
  // 键名与 observability.ts 的 METRICS_TOTAL_KEY / metricsStatusKey 保持一致
  const totalKey = 'mp:metrics:http:requests:total';
  const statusKey = (statusClass: string) => `mp:metrics:http:responses:${statusClass}`;
  for (let i = 0; i < 8; i += 1) {
    await store.incr(totalKey, 60);
  }
  await store.incr(statusKey('2xx'), 60);
  await store.incr(statusKey('5xx'), 60);
  await store.incr(statusKey('5xx'), 60);
  setMetricsStoreForTest(store);

  const text = await metricsText();
  assert.match(text, /^mp_http_requests_total 8$/m);
  assert.match(text, /^mp_http_responses_total\{status="2xx"\} 1$/m);
  assert.match(text, /^mp_http_responses_total\{status="5xx"\} 2$/m);

  setMetricsStoreForTest(null);
});

test('formatMetricsText：distributed=true 时输出 1，P95 带 worker 标签', () => {
  const text = formatMetricsText({
    total: 12,
    byStatus: { '2xx': 10, '3xx': 1, '4xx': 1, '5xx': 0 },
    p95: 42.5,
    samples: 12,
    worker: '1234',
    distributed: true,
  });

  assert.match(text, /^mp_metrics_distributed 1$/m);
  assert.match(text, /^mp_http_request_duration_p95_ms\{worker="1234"\} 42\.500$/m);
  assert.match(text, /^mp_http_responses_total\{status="2xx"\} 10$/m);
});
