/**
 * 请求上下文：为每个请求分配 requestId，并提供统一的响应信封助手。
 *
 * ── 为什么用 WeakMap 存 requestId 而不是直接放进 Elysia 的 set.headers ──
 * `onError` 钩子在 NOT_FOUND / PARSE_ERROR 这类情况下会**先于** derive 执行，
 * 那时上下文里还没有 requestId。如果只把它放在上下文里，
 * 恰好是"最需要 requestId 来排查"的 404/解析失败反而没有 id。
 * 用 `WeakMap<Request, string>` 让 id 的生命周期跟着 Request 对象走，
 * 任何钩子都能取到，且请求结束后自动被 GC。
 */
import { randomBytes } from 'node:crypto';
import { Elysia } from 'elysia';
import { type ApiEnvelope, SUCCESS_CODE, SUCCESS_MSG, ok } from '../utils/response.js';

const requestIds = new WeakMap<Request, string>();

/** 取（或创建）该请求的 requestId。同一次请求内多次调用返回同一个值 */
export function requestIdOf(request: Request): string {
  const existing = requestIds.get(request);
  if (existing) return existing;
  // 合法入站 id 优先透传，便于和反代/小程序日志对齐；格式不对就重新生成。
  const inbound = request.headers.get('x-request-id');
  const id = inbound && /^[A-Za-z0-9_-]{8,64}$/.test(inbound)
    ? inbound
    : randomBytes(8).toString('hex');
  requestIds.set(request, id);
  return id;
}

export const contextPlugin = new Elysia({ name: 'mp/context' })
  // onRequest 是**最早**执行的钩子，在这里就把 id 定下来，并回写到响应头。
  // 客户端出错时可以把 X-Request-Id 报给我们，直接定位到那一条日志。
  .onRequest(({ request, set }) => {
    const id = requestIdOf(request);
    set.headers['x-request-id'] = id;
    // 顺手带上跨域与安全相关的响应头。这里不引 @elysiajs/cors：
    // 小程序端是原生请求、没有浏览器同源限制，只需要给 H5 调试留一条路。
    set.headers['x-content-type-options'] = 'nosniff';
    /**
     * 处理这个请求的 worker pid。
     *
     * 为什么值得占一个响应头（而不是只放在 /health 里）：
     * cluster 相关故障的排查**第一步永远是"这个请求落到哪个 worker 了"** ——
     * 限流计数是不是共享的、缓存是不是每进程一份、某个 worker 状态是否异常，
     * 都要先定位到进程。而 /health 只覆盖探针路径，真正出问题的是业务请求
     * （多 worker 限流共享计数的实测证据就是靠这个头拿到的）。
     * 也不泄露有价值的信息：/health 与 /version 本来就返回 pid。
     */
    set.headers['x-worker-pid'] = String(process.pid);
  })
  .onAfterResponse(({ request }) => {
    // 请求结束后释放引用，避免 WeakMap 里堆着已经用不到的 key
    // （WeakMap 本来就会自动回收，显式删除是为了让语义更明确）
    requestIds.delete(request);
  })
  /**
   * `reply` 助手把 requestId 绑进去，路由里直接 `reply(data)` 即可，
   * 不用每个 handler 都 import ok() 并手写 requestId ——
   * 后者漏写的概率不低（漏了就是前端拿不到排查 id）。
   *
   * ⚠️ 为什么多了两个可选参数（`code` / `msg`）：
   * 有些 handler 会**主动设一个非 2xx 的 HTTP 状态**（典型是 `/health/ready`
   * 依赖不可用时回 503），但如果仍然用 `ok()` 包装，响应体里会出现
   * `HTTP 503 + code:200` —— 信封说"成功"、状态码说"未就绪"，
   * 任何按信封判定的调用方都会读错。实测踩到过这个不一致。
   * 所以把信封的 code/msg 开放出来，**默认值不变**（200 / "OK"），
   * 既有路由的行为一个字都没改。
   */
  .derive({ as: 'global' }, ({ request }) => {
    const requestId = requestIdOf(request);
    return {
      requestId,
      reply: <T>(data: T, code: number = SUCCESS_CODE, msg: string = SUCCESS_MSG): ApiEnvelope<T> =>
        code === SUCCESS_CODE ? ok(data, requestId) : { code, msg, data, requestId },
    };
  });
