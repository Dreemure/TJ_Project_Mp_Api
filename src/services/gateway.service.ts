/**
 * Java 网关客户端。
 *
 * 所有 MP 业务数据都通过这里进入 Spring Cloud Gateway，不在 BFF 中直接
 * 查询 tj_course / tj_learning / tj_trade / tj_pay 等业务库。
 *
 * 韧性策略（只影响"调用网关"这一层，不改变各业务接口的语义）：
 *   1. 每次请求都有超时（`GATEWAY_TIMEOUT_MS`，默认 8s；调用方可按请求覆盖）；
 *   2. 只有幂等请求（GET/HEAD）在瞬时失败（网络/超时/5xx）时重试，
 *      次数 `GATEWAY_MAX_RETRIES`，间隔 `GATEWAY_RETRY_DELAY_MS`；
 *   3. 任意请求遇到 401 时，刷新该用户委托令牌后重试一次（仅一次）；
 *   4. 按上游 baseUrl 共享熔断：连续 `GATEWAY_CIRCUIT_FAILURE_THRESHOLD` 次
 *      5xx/超时后熔断 `GATEWAY_CIRCUIT_OPEN_MS`，半开时只放一个探测请求；
 *   5. GET 可选缓存（cache.ttlSeconds），回源失败且有过期数据时返回旧值（stale-if-error）。
 *
 * ⚠️ 熔断状态仍在**进程内**（每个 worker 一份）：N 个 worker 的实际阈值是
 * `GATEWAY_CIRCUIT_FAILURE_THRESHOLD × N`。这是刻意的取舍 —— 熔断是"少打下游"
 * 的近似保护，用 Redis 维护半开状态会引入额外的依赖故障面；需要更严格时调小阈值。
 */
import { env } from '../config/env.js';
import { AppError, ErrorCode } from '../utils/errors.js';
import { fetchWithTimeout, type FetchResult } from '../utils/http.js';
import { logger } from '../utils/logger.js';
import { digestCacheKey, getOrSetJsonStale } from './cache.service.js';
import { buildDpopProof } from './dpop.service.js';
import { getGatewayToken, refreshGatewayToken } from './gateway-token.service.js';
import type { ApiEnvelope } from '../utils/response.js';

export type GatewayMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';

export interface GatewayCacheOptions {
  /** 新鲜期（秒），仅 GET 生效；<=0 表示不缓存 */
  ttlSeconds: number;
  /**
   * 过期后仍保留的秒数，用于回源失败时兜底。
   * 默认 max(300, ttlSeconds * 5)，上限 7 天。
   */
  staleSeconds?: number;
}

export interface GatewayRequestOptions {
  method?: GatewayMethod;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  userId?: string | null;
  requestId?: string;
  timeoutMs?: number;
  cache?: GatewayCacheOptions;
}

interface GatewayCall {
  method: GatewayMethod;
  path: string;
  url: string;
  body?: string;
  userId: string | null;
  requestId?: string;
  timeoutMs: number;
  /** 归一化后的上游地址，作为熔断状态的分组键 */
  base: string;
}

/** 只有幂等请求允许瞬时重试；重试次数/退避/熔断阈值全部来自 env（见 config/env.ts） */
const IDEMPOTENT_METHODS: ReadonlySet<GatewayMethod> = new Set(['GET', 'HEAD']);

interface BreakerState {
  consecutiveFailures: number;
  /** 0 表示闭合；>0 表示熔断截止（epoch ms） */
  openUntil: number;
  /** 半开状态下是否已有探测请求在飞 */
  probing: boolean;
}

interface CircuitLease {
  base: string;
  state: BreakerState;
  /** true 表示本次请求是半开探测 */
  probe: boolean;
}

const circuitStates = new Map<string, BreakerState>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function buildUrl(path: string, query: GatewayRequestOptions['query']): string {
  const base = normalizeBase(env.gateway.baseUrl);
  const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

function resolveTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.ceil(timeoutMs);
  }
  return env.gateway.timeoutMs;
}

function normalizeStaleSeconds(staleSeconds: number | undefined, ttlSeconds: number): number {
  const fallback = Math.max(
    env.gateway.cacheStaleMinSeconds,
    Math.ceil(ttlSeconds) * 5,
  );
  const value = staleSeconds !== undefined && Number.isFinite(staleSeconds) && staleSeconds >= 0
    ? Math.ceil(staleSeconds)
    : fallback;
  return Math.min(value, env.gateway.cacheStaleMaxSeconds);
}

function gatewayCacheKey(base: string, userId: string | null, url: string): string {
  return `gateway:${digestCacheKey([base, userId ?? 'anonymous', url].join('|'))}`;
}

function upstreamError(status: number, message: string): AppError {
  if (status === 400) return AppError.badRequest(message);
  if (status === 401) return AppError.unauthorized(message);
  if (status === 403) return AppError.forbidden(message);
  if (status === 404) return AppError.notFound(message);
  if (status === 409) return AppError.conflict(message);
  if (status === 429) return new AppError(429, 429, message);
  if (status >= 500) return AppError.dependency(`Java 业务服务暂不可用：${message}`);
  return AppError.dependency(`Java 网关返回 HTTP ${status}：${message}`);
}

function circuitOpenError(retryAfterMs: number): AppError {
  const retryAfter = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return new AppError(
    ErrorCode.DEPENDENCY,
    503,
    `Java 网关连续失败，已熔断，约 ${retryAfter}s 后重试`,
    { headers: { 'retry-after': String(retryAfter) } },
  );
}

/** 熔断闸门：闭合放行；打开直接 503；半开只放一个探测。 */
function acquireCircuit(base: string): CircuitLease {
  let state = circuitStates.get(base);
  if (!state) {
    state = { consecutiveFailures: 0, openUntil: 0, probing: false };
    circuitStates.set(base, state);
  }

  const now = Date.now();
  if (state.openUntil > 0) {
    if (now < state.openUntil) throw circuitOpenError(state.openUntil - now);
    if (state.probing) throw circuitOpenError(env.gateway.circuitOpenMs);
    state.probing = true;
    return { base, state, probe: true };
  }
  return { base, state, probe: false };
}

/** 只有"探测成功"或"闭合状态下的成功"才允许关闭熔断，避免迟到的成功误放行。 */
function recordCircuitSuccess(lease: CircuitLease): void {
  if (lease.state.openUntil > 0 && !lease.probe) return;
  lease.state.consecutiveFailures = 0;
  lease.state.openUntil = 0;
  lease.state.probing = false;
}

function recordCircuitFailure(lease: CircuitLease): void {
  // 熔断后其它在飞请求的失败不重复计数，也不无限延长打开时间
  if (lease.state.openUntil > 0 && !lease.probe) return;
  lease.state.consecutiveFailures += 1;
  lease.state.probing = false;
  if (lease.probe || lease.state.consecutiveFailures >= env.gateway.circuitFailureThreshold) {
    lease.state.openUntil = Date.now() + env.gateway.circuitOpenMs;
    logger.warn('Java 网关熔断开启', {
      base: lease.base,
      failures: lease.state.consecutiveFailures,
      threshold: env.gateway.circuitFailureThreshold,
      openMs: env.gateway.circuitOpenMs,
    });
  }
}

/** 非上游故障（例如签令牌失败）释放探测位，但不改变熔断计数。 */
function releaseCircuitProbe(lease: CircuitLease): void {
  if (lease.probe) lease.state.probing = false;
}

function isTransportFailure(e: unknown): boolean {
  return e instanceof AppError && e.code === ErrorCode.DEPENDENCY;
}

async function buildGatewayHeaders(
  method: GatewayMethod,
  path: string,
  userId: string | null,
  requestId: string | undefined,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  };
  if (requestId) headers['x-request-id'] = requestId;
  if (userId) {
    // 走异步单飞版本：并发请求同一用户时只签一次，冷启动也不会同步阻塞事件循环
    const token = await getGatewayToken(userId);
    headers.authorization = token;
    // 网关要求任何带令牌的请求都附 DPoP proof，且 proof 的 jkt 必须等于令牌 cnf.jkt
    headers.dpop = buildDpopProof(method, path, token);
  }
  return headers;
}

/** 一次逻辑调用：内含重试/令牌刷新，最多 1（首次）+ maxRetries（瞬时）+ 1（401）次。 */
async function invokeGateway(call: GatewayCall): Promise<FetchResult> {
  let tokenRefreshed = false;
  let transientRetries = 0;
  const maxRetries = Math.max(0, env.gateway.maxRetries);

  for (;;) {
    const headers = await buildGatewayHeaders(call.method, call.path, call.userId, call.requestId);

    let response: FetchResult;
    try {
      response = await fetchWithTimeout(call.url, {
        // fetchWithTimeout 的联合类型暂未包含 HEAD，运行时 fetch 本身支持
        method: call.method as 'GET',
        headers,
        body: call.body,
        timeoutMs: call.timeoutMs,
        action: `调用 Java 网关 ${call.method} ${call.path}`,
      });
    } catch (e) {
      if (IDEMPOTENT_METHODS.has(call.method) && transientRetries < maxRetries) {
        transientRetries += 1;
        logger.warn('Java 网关请求瞬时失败，重试', {
          method: call.method,
          path: call.path,
          attempt: transientRetries,
          maxRetries,
          retryInMs: env.gateway.retryDelayMs,
        });
        if (env.gateway.retryDelayMs > 0) await sleep(env.gateway.retryDelayMs);
        continue;
      }
      throw e;
    }

    if (response.status === 401 && call.userId && !tokenRefreshed) {
      tokenRefreshed = true;
      logger.warn('Java 网关返回 401，刷新委托令牌后重试', {
        method: call.method,
        path: call.path,
        userId: call.userId,
      });
      await refreshGatewayToken(call.userId);
      continue;
    }

    if (response.status >= 500 && IDEMPOTENT_METHODS.has(call.method) && transientRetries < maxRetries) {
      transientRetries += 1;
      logger.warn('Java 网关返回 5xx，重试', {
        method: call.method,
        path: call.path,
        status: response.status,
        attempt: transientRetries,
        maxRetries,
        retryInMs: env.gateway.retryDelayMs,
      });
      if (env.gateway.retryDelayMs > 0) await sleep(env.gateway.retryDelayMs);
      continue;
    }

    return response;
  }
}

/** 带熔断统计的调用：每个逻辑请求只记一次成功/失败。 */
async function callWithCircuit(call: GatewayCall): Promise<FetchResult> {
  const lease = acquireCircuit(call.base);
  try {
    const response = await invokeGateway(call);
    if (response.status >= 500) recordCircuitFailure(lease);
    else recordCircuitSuccess(lease);
    return response;
  } catch (e) {
    if (isTransportFailure(e)) recordCircuitFailure(lease);
    else releaseCircuitProbe(lease);
    throw e;
  }
}

function parseGatewayResponse<T>(response: FetchResult, path: string): T {
  let payload: ApiEnvelope<T> | T | null = null;
  if (response.text.trim() !== '') {
    try {
      payload = JSON.parse(response.text, (_key, value: unknown, context?: { source?: string }) => {
        // 保留 Java Long 的原始数字串，避免购物车和订单 ID 超出 JS 安全整数后失真。
        if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
          && context?.source && /^-?\d+$/.test(context.source)) {
          return context.source;
        }
        return value;
      }) as ApiEnvelope<T> | T;
    } catch (e) {
      logger.error('Java 网关返回非 JSON 响应', {
        path,
        status: response.status,
        preview: response.text.slice(0, 200),
      });
      throw AppError.dependency('Java 网关返回了非 JSON 响应');
    }
  }

  const envelope = payload as ApiEnvelope<T> | null;
  if (envelope && typeof envelope === 'object' && typeof envelope.code === 'number') {
    if (response.status >= 400 || (envelope.code !== 200 && envelope.code !== 0)) {
      throw upstreamError(
        response.status >= 400 ? response.status : envelope.code,
        envelope.msg || 'Java 业务请求失败',
      );
    }
    return envelope.data as T;
  }

  if (response.status >= 400) {
    throw upstreamError(response.status, 'Java 业务请求失败');
  }
  return payload as T;
}

/** 调用 Java 网关并拆出统一响应信封中的 data。 */
export async function gatewayRequest<T>(
  path: string,
  options: GatewayRequestOptions = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const call: GatewayCall = {
    method,
    path,
    url: buildUrl(path, options.query),
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    userId: options.userId ?? null,
    requestId: options.requestId,
    timeoutMs: resolveTimeout(options.timeoutMs),
    base: normalizeBase(env.gateway.baseUrl),
  };

  const cache = options.cache;
  const cacheable = method === 'GET' && cache !== undefined
    && Number.isFinite(cache.ttlSeconds) && cache.ttlSeconds > 0;

  if (!cacheable) {
    const response = await callWithCircuit(call);
    return parseGatewayResponse<T>(response, path);
  }

  const ttlSeconds = cache.ttlSeconds;
  const staleSeconds = normalizeStaleSeconds(cache.staleSeconds, ttlSeconds);
  const key = gatewayCacheKey(call.base, call.userId, call.url);
  const result = await getOrSetJsonStale<T>(key, ttlSeconds, staleSeconds, async () => {
    const response = await callWithCircuit(call);
    return parseGatewayResponse<T>(response, path);
  });
  if (result.stale) {
    logger.warn('Java 网关回源失败，返回过期缓存（stale）', {
      method,
      path,
      cacheKey: key,
    });
  }
  return result.value;
}

/**
 * 清空熔断状态，仅用于测试/运维手动恢复。
 * 正常运行时熔断会通过半开探测自己恢复，不应该调用这个函数。
 */
export function resetGatewayCircuitBreaker(): void {
  circuitStates.clear();
}

/** 供健康检查使用：网关的 Actuator 不要求业务鉴权。 */
export async function gatewayReadiness(): Promise<{
  ok: boolean;
  url: string;
  error?: string;
}> {
  const url = `${normalizeBase(env.gateway.baseUrl)}/actuator/health`;
  try {
    const response = await fetchWithTimeout(url, {
      timeoutMs: env.gateway.readinessTimeoutMs,
      action: '检查 Java 网关健康状态',
    });
    return {
      ok: response.status >= 200 && response.status < 300,
      url,
      ...(response.status >= 300 ? { error: `HTTP ${response.status}` } : {}),
    };
  } catch (e) {
    return {
      ok: false,
      url,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
