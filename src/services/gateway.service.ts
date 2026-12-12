/**
 * Java 网关客户端。
 *
 * 所有 MP 业务数据都通过这里进入 Spring Cloud Gateway，不在 BFF 中直接
 * 查询 tj_course / tj_learning / tj_trade / tj_pay 等业务库。
 */
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { fetchWithTimeout } from '../utils/http.js';
import { logger } from '../utils/logger.js';
import { buildDpopProof } from './dpop.service.js';
import { getGatewayToken } from './gateway-token.service.js';
import type { ApiEnvelope } from '../utils/response.js';

export interface GatewayRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  userId?: string | null;
  requestId?: string;
  timeoutMs?: number;
}

function buildUrl(path: string, query: GatewayRequestOptions['query']): string {
  const base = env.gateway.baseUrl.replace(/\/+$/, '');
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

/** 调用 Java 网关并拆出统一响应信封中的 data。 */
export async function gatewayRequest<T>(
  path: string,
  options: GatewayRequestOptions = {},
): Promise<T> {
  const {
    method = 'GET',
    query,
    body,
    userId,
    requestId,
    timeoutMs = env.gateway.timeoutMs,
  } = options;

  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  };
  if (requestId) headers['x-request-id'] = requestId;
  if (userId) {
    const token = getGatewayToken(userId);
    headers.authorization = token;
    // 网关要求任何带令牌的请求都附 DPoP proof，且 proof 的 jkt 必须等于令牌 cnf.jkt
    headers.dpop = buildDpopProof(method, path, token);
  }

  const response = await fetchWithTimeout(buildUrl(path, query), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs,
    action: `调用 Java 网关 ${method} ${path}`,
  });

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

/** 供健康检查使用：网关的 Actuator 不要求业务鉴权。 */
export async function gatewayReadiness(): Promise<{
  ok: boolean;
  url: string;
  error?: string;
}> {
  const url = `${env.gateway.baseUrl.replace(/\/+$/, '')}/actuator/health`;
  try {
    const response = await fetchWithTimeout(url, {
      timeoutMs: 3000,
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

