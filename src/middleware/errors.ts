/**
 * 全局错误处理。
 *
 * 目标是让**每一种失败都能被正确的人看懂**：
 *   · 调用方传错参数   → 400 + 具体哪个字段不对
 *   · 没登录/登录过期  → 401 + "请重新登录"
 *   · 服务端没配凭据   → 503 + "缺哪个环境变量"（不是 500！见 errors.ts 的说明）
 *   · 依赖挂了         → 503 + "哪个依赖不可用"
 *   · 真正的代码 bug   → 500 + 泛化文案，**堆栈只进日志**
 *
 * ⚠️ 最后一条是硬要求：把异常堆栈回给前端会暴露表名、字段名、文件路径，
 * 而且前端拿到堆栈也没法处理。原始错误一律进日志（带 requestId 便于对应）。
 */
import { Elysia } from 'elysia';
import { AppError, ErrorCode } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { fail } from '../utils/response.js';
import { requestIdOf } from './context.js';

/** Elysia `ValidationError.all` 里每一项的形状 */
interface ElysiaValidationIssue {
  summary?: string;
  path?: string;
  message?: string;
  value?: unknown;
}

/**
 * 把 Elysia 的校验错误压成**一句话**。
 *
 * 为什么不能直接把 `error.message` 回给前端（实测踩过）：
 * Elysia 的 `ValidationError.message` 是**整棵校验错误树的 JSON 字符串**
 * （多层嵌套，还带 schema 定义），实测一个 `pageNo=0` 就能让响应体里塞进
 * 二十多行 JSON，而且里面带着 option 字段名与 schema 结构。
 * 前端拿到它只能原样弹出来，用户体验极差。
 *
 * 正确做法是用 `ValidationError.all` —— 它是一个**扁平**的 issue 列表
 * （`{ summary, path, message, value }`），正好能产出
 * `pageNo: Expected integer to be greater or equal to 1` 这种可读提示。
 */
function describeValidation(error: unknown): string {
  const issues = (error as { all?: ElysiaValidationIssue[] } | undefined)?.all;
  if (Array.isArray(issues) && issues.length > 0) {
    const parts = issues.slice(0, 3).map((issue) => {
      // path 形如 "pageNo" / "root"（基础类型直接校验时）
      const where = issue.path && issue.path !== '' ? issue.path : 'body';
      return `${where}: ${issue.summary ?? issue.message ?? '格式不正确'}`;
    });
    const more = issues.length > 3 ? ` 等 ${issues.length} 处` : '';
    return `请求参数校验失败 → ${parts.join('；')}${more}`;
  }

  // 兜底：拿不到结构化 issue 时，至少不要把整坨 JSON 抛出去
  const message = (error as { message?: string } | undefined)?.message;
  if (typeof message === 'string' && message.length > 0 && message.length <= 200 && !message.startsWith('{')) {
    return `请求参数校验失败：${message}`;
  }
  return '请求参数校验失败（请检查入参类型与取值范围）';
}

/**
 * 全局错误处理插件。
 *
 * ⚠️ `onError` **必须**显式声明 `{ as: 'global' }`，这是实测踩出来的：
 *   Elysia 的生命周期钩子默认是**局部**的（只作用于注册它的那个实例及其后续路由）。
 *   而本项目的路由分散在 8 个模块里、各自由 `routes/index.ts` 组装成一个具名插件，
 *   最后由 `app.ts` 一次性 `.use()` 进来。
 *   在 app 上挂一个"局部"的 onError，**不会**作用到那些"已经构建好的插件路由"上 ——
 *   症状是所有错误都走了 Elysia 默认处理器：
 *     · 404 返回纯文本 `NOT_FOUND`（不是我们的 JSON 信封）
 *     · 参数校验返回 422 且没有 code/msg
 *     · 我们自己抛的 AppError 一律变成 500（HTTP 状态码全丢）
 *   声明成 global 后，钩子被提升到根实例，对所有路由生效。
 */
export const errorPlugin = new Elysia({ name: 'mp/error' }).onError({ as: 'global' }, ({ code, error, set, request }) => {
  if (request.signal.aborted && error instanceof Error && error.name === 'AbortError') {
    return new Response(null, { status: 499 });
  }
  const requestId = requestIdOf(request);
  const path = new URL(request.url).pathname;

  // 1) 可预期的业务错误
  if (AppError.isAppError(error)) {
    // 4xx 属于"调用方的问题"，用 warn 级别即可 —— 打成 error 会把真正的故障淹没
    const level = error.httpStatus >= 500 ? 'error' : 'warn';
    logger[level]('业务错误', {
      requestId,
      method: request.method,
      path,
      code: error.code,
      msg: error.message,
      cause: error.cause instanceof Error ? error.cause.message : undefined,
    });
    set.status = error.httpStatus;
    /**
     * 错误自带的响应头（当前只有限流的 `Retry-After` 与 `X-RateLimit-*`）。
     * ⚠️ 必须在 onError 里落到 `set.headers`：这条路径**绕过了路由 handler**，
     * handler 里对 `set` 的任何操作都不会执行。实测过"429 有信封但没 Retry-After"
     * 就是漏了这一句。
     */
    if (error.headers) {
      for (const [key, value] of Object.entries(error.headers)) set.headers[key] = value;
    }
    return fail(error, requestId);
  }

  // 2) 参数校验失败（TypeBox）
  if (code === 'VALIDATION') {
    const described = AppError.badRequest(describeValidation(error));
    logger.warn('参数校验失败', { requestId, method: request.method, path, detail: described.message });
    set.status = 400;
    return fail(described, requestId);
  }

  // 3) 找不到路由
  if (code === 'NOT_FOUND') {
    set.status = 404;
    return fail(AppError.notFound(`接口不存在：${request.method} ${path}`), requestId);
  }

  // 4) 请求体解析失败（非法 JSON 等）
  if (code === 'PARSE') {
    set.status = 400;
    return fail(AppError.badRequest('请求体格式错误（期望合法的 JSON）'), requestId);
  }

  // 5) 其它一切都算内部错误：堆栈只进日志
  logger.error('未捕获异常', { requestId, method: request.method, path, code, err: error });
  set.status = 500;
  return fail(AppError.internal('服务内部错误，请稍后重试或联系管理员并提供请求 id'), requestId);
});

export { ErrorCode };
