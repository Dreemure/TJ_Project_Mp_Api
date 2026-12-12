/**
 * 可观测性：请求 id、结构化访问日志、进程内轻量指标。
 *
 * ── 三条边界，决定了这里的实现形态 ──
 *
 * 1. **requestId 只有一个来源。**
 *    `middleware/context.ts` 的 onRequest 已经为每个请求分配了 id，并写进
 *    `x-request-id` 响应头与错误信封。这里**不另造一个 id**：
 *    优先沿用 `set.headers` 里已有的值，只有在本插件被单独使用（没有 contextPlugin）
 *    且请求没带合法的入站 id 时，才用 randomUUID 兜底。
 *    两个 id 并存会让"响应头里的 id"和"日志里的 id"对不上，比没有 id 更难排查。
 *    入站 `x-request-id` 只在上面那个兜底分支生效 —— 当前装配下 context.ts 先执行，
 *    它固定生成随机 id，所以客户端传入的 id 不会被回显（改动 context.ts 超出本次范围）。
 *
 * 2. **指标是进程内的。**
 *    本服务是 cluster 多进程，`/metrics` 落在哪个 worker 就只能看到那个 worker 的计数。
 *    所以所有序列都带 `worker="<pid>"` 标签：Prometheus 抓取时每轮落到不同 worker，
 *    每个 worker 各自是一条单调递增的序列，不会被误读成"计数器在回退"。
 *    要全局汇总应该在采集侧按 `sum without (worker)` 做，而不是在进程里做 IPC 聚合。
 *
 * 3. **P95 用固定大小的样本窗口，不是精确分位数。**
 *    只保留最近 1000 个耗时样本，抓取时现排序。内存有界（约 8KB），
 *    代价是 P95 反映的是"最近 1000 个请求"，对容量规划足够，对计费不够。
 *    真要精确分位数应该用直方图桶 + `histogram_quantile()`，那需要另立指标契约。
 *
 * ⚠️ `onAfterResponse` 必须 `{ as: 'global' }`：路由分散在 8 个模块里，每个都是
 * **已构建好的插件**，局部钩子不会作用到它们身上（这个坑在 middleware/errors.ts
 * 的注释里有完整记录）。`onRequest` 没有 `{ as }` 参数，它本身就是全路由钩子。
 */
import { randomUUID } from 'node:crypto';
import { Elysia } from 'elysia';
import { env } from '../config/env.js';
import { AppError, type ErrorCodeValue } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

/**
 * 413 的响应码。
 *
 * `utils/errors.ts` 的 ErrorCode 里没有 PAYLOAD_TOO_LARGE，而该文件不在本次改动范围内。
 * 就地取字面量：错误仍然走共用的 AppError + errorPlugin，信封保持
 * `{ code, msg, data, requestId }` 且 HTTP 状态码与信封 code 一致。
 */
const PAYLOAD_TOO_LARGE = 413 as unknown as ErrorCodeValue;

/**
 * 允许从入站请求透传的 request id 形态。
 * 限制字符集与长度是为了防日志注入（换行/引号）和超长值撑爆日志。
 */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

interface RequestState {
  /** performance.now() 的时间戳（单调时钟，不受系统时间调整影响） */
  startedAt: number;
  /** 本插件观察到的 request id；响应头里的值可能由 context.ts 覆盖，记录时以响应头为准 */
  requestId: string;
}

/**
 * 每个请求的计时状态。
 * 用 WeakMap 而不是挂到 `set` 上：请求结束自动回收，也不需要和 context.ts 共用一个容器。
 */
const requestStates = new WeakMap<Request, RequestState>();

const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx'] as const;
type StatusClass = (typeof STATUS_CLASSES)[number];

/** P95 样本窗口：只保留最近 1000 个请求的耗时 */
const DURATION_WINDOW = 1000;

const counters = {
  total: 0,
  byStatus: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 } as Record<StatusClass, number>,
  durationsMs: [] as number[],
};

function statusClassOf(status: number): StatusClass | null {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  if (status >= 200) return '2xx';
  return null;
}

function recordRequest(status: number, durationMs: number): void {
  counters.total += 1;
  const statusClass = statusClassOf(status);
  if (statusClass !== null) counters.byStatus[statusClass] += 1;

  counters.durationsMs.push(durationMs);
  // 简单滑动窗口：超出就丢掉最旧的一个。1000 次 shift 的成本可以忽略。
  if (counters.durationsMs.length > DURATION_WINDOW) counters.durationsMs.shift();
}

function percentile95(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  // 95 分位：第 ceil(n * 0.95) 个样本（1 起算），换算成 0 起的下标再减 1
  const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index] ?? 0;
}

/**
 * Prometheus 文本格式（version 0.0.4）。
 * `/metrics` 路由只需要原样返回这个字符串，不需要额外的序列化。
 */
export function metricsText(): string {
  const worker = String(process.pid);
  const samples = counters.durationsMs;
  const p95 = percentile95(samples);

  const lines = [
    '# HELP mp_http_requests_total 进程启动以来处理的 HTTP 请求总数（cluster 下为当前 worker）',
    '# TYPE mp_http_requests_total counter',
    `mp_http_requests_total{worker="${worker}"} ${counters.total}`,
    '# HELP mp_http_responses_total 按状态段统计的响应数',
    '# TYPE mp_http_responses_total counter',
    ...STATUS_CLASSES.map(
      (statusClass) =>
        `mp_http_responses_total{worker="${worker}",status="${statusClass}"} ${counters.byStatus[statusClass]}`
    ),
    '# HELP mp_http_request_duration_p95_ms 最近窗口内的请求耗时 P95（毫秒）',
    '# TYPE mp_http_request_duration_p95_ms gauge',
    `mp_http_request_duration_p95_ms{worker="${worker}"} ${p95.toFixed(3)}`,
    '# HELP mp_http_request_duration_samples 当前保留的耗时样本数（窗口上限 1000）',
    '# TYPE mp_http_request_duration_samples gauge',
    `mp_http_request_duration_samples{worker="${worker}"} ${samples.length}`,
  ];

  return `${lines.join('\n')}\n`;
}

/** 读取声明式请求体长度；没有 `content-length`（例如 chunked）时返回 null */
function declaredContentLength(request: Request): number | null {
  const raw = request.headers.get('content-length');
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 请求体大小上限的前置检查。
 *
 * ⚠️ `app.ts` 里的 `serve.maxRequestBodySize` 是 **Bun.serve** 的选项，
 * 在 `@elysia/node` 适配器下不生效。所以在 onRequest 里按 `content-length`
 * 先拦一次：超过上限的请求不会进入解析与业务逻辑。
 * 局限：没有 `content-length` 的 chunked 请求无法在这里判断（需要流式截断，
 * 那会改变解析流程，不适合塞进可观测性中间件），部署侧应同时限制反向代理的请求体。
 */
function enforceBodyLimit(request: Request): void {
  const declared = declaredContentLength(request);
  if (declared !== null && declared > env.http.maxBodyBytes) {
    throw new AppError(
      PAYLOAD_TOO_LARGE,
      413,
      `请求体过大：${declared} 字节，超过上限 ${env.http.maxBodyBytes} 字节`
    );
  }
}

/**
 * 确定本次请求的 request id，并保证它出现在响应头里。
 *
 * 优先级：`set.headers`（context.ts 已生成）→ 合法的入站 `x-request-id` → randomUUID。
 * 只有后两种才会写响应头；第一种说明 context.ts 已经写过了，重复写没有意义。
 */
function resolveRequestId(request: Request, headers: Record<string, string | number | undefined>): string {
  const existing = headers['x-request-id'];
  if (typeof existing === 'string' && existing !== '') return existing;

  const inbound = request.headers.get('x-request-id');
  const requestId = inbound !== null && REQUEST_ID_PATTERN.test(inbound) ? inbound : randomUUID();
  headers['x-request-id'] = requestId;
  return requestId;
}

interface ResponseContextShape {
  request?: Request;
  set?: { status?: unknown; headers?: Record<string, string | number | undefined> };
  responseValue?: unknown;
  /** @deprecated Elysia 仍保留的别名，作为 responseValue 缺失时的兜底 */
  response?: unknown;
  userId?: unknown;
}

/** 最终写进响应的状态码：优先取 Response 对象，其次取 handler/onError 设置的 set.status */
function statusOf(context: ResponseContextShape): number {
  const value = context.responseValue ?? context.response;
  if (value instanceof Response) return value.status;

  const raw = context.set?.status;
  const status = typeof raw === 'number' ? raw : Number(raw);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200;
}

/**
 * 从 Elysia 上下文里取 userId。
 *
 * 只信任 authGuard / optionalAuth 已经解析好的值，不在这里重新验 token：
 * 1. 验签是 authGuard 的职责，重复验只是浪费；
 * 2. 未验签的 token 里的 sub/uid 可以随便填，拿它当日志字段等于让攻击者伪造审计记录。
 * 取不到（匿名请求 / 路由没挂鉴权）就省略该字段。
 */
function userIdOf(context: ResponseContextShape): string | undefined {
  const value = context.userId;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * 可观测性插件：onRequest + 全局 onAfterResponse。
 *
 * 挂在 `errorPlugin`、`contextPlugin` 之后：这样 request id 与错误信封已经就绪，
 * 413 这类在 onRequest 抛出的错误也能拿到同一个 id 并被统一渲染成信封。
 *
 * ⚠️ `onRequest` 在 Elysia 里没有 `{ as }` 参数 —— 它本身就是请求进入时
 * 最先执行、且作用于全部路由的钩子（contextPlugin 的 requestId 也挂在这里）。
 * `onAfterResponse` 则必须显式 `{ as: 'global' }`：默认是局部钩子，
 * 对"已构建好的插件路由"不生效（同一个坑见 middleware/errors.ts）。
 */
export const observabilityPlugin = new Elysia({ name: 'mp/observability' })
  .onRequest(({ request, set }) => {
    // 先兜底 request id：即便下面立刻抛出 413，响应头里也要有 id
    const requestId = resolveRequestId(request, set.headers);
    // 先计时再检查：被拒绝的请求同样应该出现在访问日志与 4xx 指标里
    requestStates.set(request, { startedAt: performance.now(), requestId });
    enforceBodyLimit(request);
  })
  .onAfterResponse({ as: 'global' }, (context) => {
    // onAfterResponse 在响应发出后的 setImmediate 里执行；这里抛错会变成
    // unhandledRejection，而 worker.ts 对 unhandledRejection 的处理是**退出进程**。
    // 监控钩子再重要也不能把服务搞挂，所以整段兜住。
    try {
      const request = context.request;
      if (!request) return;

      const state = requestStates.get(request);
      requestStates.delete(request);
      if (!state) return;

      const durationMs = performance.now() - state.startedAt;
      const status = statusOf(context as ResponseContextShape);
      recordRequest(status, durationMs);

      if (!env.observability.accessLog) return;

      // 以响应头里的 id 为准：它才是客户端最终看到的那个 id。
      const headerId = context.set.headers['x-request-id'];
      const requestId = typeof headerId === 'string' && headerId !== '' ? headerId : state.requestId;
      const userId = userIdOf(context as ResponseContextShape);
      const path = new URL(request.url).pathname;

      const fields = {
        requestId,
        method: request.method,
        path,
        status,
        durationMs: Math.round(durationMs * 1000) / 1000,
        // undefined 会在 JSON.stringify 时被丢掉，正好满足"取不到就省略"
        userId,
      };

      // 慢请求用 warn：它比 error 更贴近"性能退化"这件事，又不至于淹没真正的 5xx。
      // 消息保持同一个（"请求完成"），日志管道按 msg 聚合时不用区分快慢。
      if (durationMs >= env.observability.slowRequestMs) {
        logger.warn('请求完成', fields);
      } else {
        logger.info('请求完成', fields);
      }
    } catch (e) {
      logger.error('可观测性钩子执行失败', { err: e });
    }
  });
