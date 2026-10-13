/**
 * 带超时的 fetch。
 *
 * 为什么必须自己包一层：Node 的 `fetch` **默认没有超时**。
 * 微信接口在网络抖动时会一直不返回，请求就挂在那个 Promise 上，
 * 直到 TCP 层自己超时（可能几分钟）。在 cluster 多进程下，
 * 每个挂住的请求还占着一个 socket，很快会把并发打满 ——
 * 表现为"服务没报错、但越来越慢直到假死"，是线上最难受的一种故障。
 *
 * `AbortSignal.timeout()` 是 Node 17.3+ 的原生能力，不需要引依赖。
 */
import { AppError } from './errors.js';
import { logger } from './logger.js';

export interface FetchOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** 日志与错误信息里用的动作名，例如 "调用微信 code2session" */
  action: string;
}

export interface FetchResult {
  status: number;
  text: string;
}

export async function fetchWithTimeout(url: string, options: FetchOptions): Promise<FetchResult> {
  const { method = 'GET', headers, body, timeoutMs = 8000, action } = options;
  const started = Date.now();

  try {
    const response = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    logger.debug('外部请求完成', { action, url, status: response.status, ms: Date.now() - started });
    return { status: response.status, text };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    // 超时和网络错误分开报：前者多半是对方慢，后者多半是我们网络/地址不对，
    // 运维看到的信息不一样，处理动作也不一样
    const isTimeout = /abort|timeout/i.test(detail);
    logger.error('外部请求失败', { action, url, ms: Date.now() - started, err: e });
    throw AppError.dependency(
      isTimeout ? `${action}超时（${timeoutMs}ms 无响应），请稍后重试` : `${action}失败：网络不可达`,
      e
    );
  }
}

/** 解析 JSON 响应体，失败时给出可读错误（而不是把 SyntaxError 抛给前端） */
export function parseJson<T>(raw: string, action: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    logger.error('响应不是合法 JSON', { action, preview: raw.slice(0, 200) });
    throw AppError.dependency(`${action}返回了非 JSON 内容，可能是网关/代理返回了错误页`);
  }
}
