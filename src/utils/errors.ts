/**
 * 业务错误类型与统一错误码。
 *
 * 为什么要区分这么多"种类"而不是随手 throw new Error：
 *   错误处理中间件需要据此决定 **HTTP 状态码** 与 **对前端暴露多少信息**。
 *   把内部异常（SQL 报错、连接超时）原样回给前端，既暴露实现细节
 *   （表名、字段名、甚至 SQL 片段），又让前端无法区分"我传错了"和"服务端炸了"。
 *
 * 与 Java 侧的对应关系见 docs/diff-vs-java.md：
 *   两边都用 `{code, msg, data, requestId}` 信封，成功码都是 200。
 */

export const ErrorCode = {
  SUCCESS: 200,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  /**
   * 请求过于频繁（RFC 6585）。**必须与 503 分开**：
   *   429 = "你发得太快了，等一会儿再来"（客户端可保持登录态、只需退避）
   *   503 = "服务端现在不行"（可能要去查依赖）
   * 两者的客户端行为完全不同，混用一个码会让前端做出错误的动作
   * （比如把限流当成故障去疯狂重试，恰好把服务打得更死）。
   */
  TOO_MANY_REQUESTS: 429,
  /** 依赖不可用（MySQL / Redis / 微信接口连不上）—— 可重试 */
  DEPENDENCY: 503,
  /** 服务端自身配置缺失（例如没配微信凭据）—— 重试无用，要改配置 */
  NOT_CONFIGURED: 503,
  INTERNAL: 500,
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * 可预期的业务错误。抛出后由全局错误处理转成标准信封。
 *
 * `expose` 语义：msg 是否可以直接给前端看。业务错误都是 true；
 * 内部错误构造时 msg 只写日志，前端统一看到"服务内部错误"。
 */
export class AppError extends Error {
  readonly code: ErrorCodeValue;
  readonly httpStatus: number;
  readonly expose: boolean;
  /**
   * 需要额外写进响应头的字段（目前只有限流用：`Retry-After`）。
   *
   * 为什么挂在错误对象上、而不是让限流中间件自己去设 `set.headers`：
   * 中间件是在 `derive` 阶段抛出这个错误的，而真正生成响应的是 `onError` 处理器
   * （`middleware/errors.ts`）。错误对象是这两者之间**唯一可靠的传参通道** ——
   * 谁抛的、谁处理的都换不得，把"客户端还得等几秒"这条信息随错误一起传过去，
   * 才不会出现"429 但没有 Retry-After"这种半截实现。
   */
  readonly headers?: Record<string, string>;

  constructor(
    code: ErrorCodeValue,
    httpStatus: number,
    message: string,
    options?: { cause?: unknown; headers?: Record<string, string> }
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.expose = true;
    if (options?.cause !== undefined) this.cause = options.cause;
    if (options?.headers !== undefined) this.headers = options.headers;
  }

  static badRequest(message: string, cause?: unknown): AppError {
    return new AppError(ErrorCode.BAD_REQUEST, 400, message, { cause });
  }

  static unauthorized(message = '登录已失效，请重新登录'): AppError {
    return new AppError(ErrorCode.UNAUTHORIZED, 401, message);
  }

  static forbidden(message = '没有权限执行该操作'): AppError {
    return new AppError(ErrorCode.FORBIDDEN, 403, message);
  }

  static notFound(message = '资源不存在'): AppError {
    return new AppError(ErrorCode.NOT_FOUND, 404, message);
  }

  static conflict(message: string): AppError {
    return new AppError(ErrorCode.CONFLICT, 409, message);
  }

  /**
   * 限流触发。`retryAfterSeconds` 会写进 `Retry-After` 响应头（RFC 6585 + RFC 9110）。
   *
   * ⚠️ 没有 `Retry-After` 的 429 是不完整的：客户端只能靠猜。
   * 猜错的两个方向都有代价 —— 猜短了继续打（限流白做），
   * 猜长了用户白等（体验无谓变差）。
   *
   * @param scope 是哪个维度触发的（`ip` / `account`），便于排查与前端文案
   */
  static tooManyRequests(
    message: string,
    retryAfterSeconds: number,
    extra?: { limit?: number; scope?: string; rule?: string }
  ): AppError {
    const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
    const headers: Record<string, string> = {
      'retry-after': String(retryAfter),
    };
    if (extra?.limit !== undefined) {
      headers['x-ratelimit-limit'] = String(extra.limit);
      // 触发限流时剩余额度就是 0 —— 显式写出来，省得客户端去猜
      headers['x-ratelimit-remaining'] = '0';
    }
    headers['x-ratelimit-reset'] = String(retryAfter);
    if (extra?.scope) headers['x-ratelimit-scope'] = extra.scope;
    if (extra?.rule) headers['x-ratelimit-rule'] = extra.rule;
    return new AppError(ErrorCode.TOO_MANY_REQUESTS, 429, message, { headers });
  }

  /**
   * 限流**计数**本身不可用，且策略选择"拒绝"（`RATE_LIMIT_FAIL_MODE=closed`）。
   *
   * ⚠️ 刻意用 503 而不是 429：调用方并没有发得太快，是服务端暂时无法判断。
   * 用 429 会让客户端以为"退避一下就好"，而实际上它退避多久都没用 ——
   * 这是在用一个错误的码掩盖故障，排查时会绕远路。
   */
  static rateLimitUnavailable(message: string): AppError {
    return new AppError(ErrorCode.DEPENDENCY, 503, message, {
      headers: { 'retry-after': '1' },
    });
  }

  /**
   * 服务端**配置**缺失。刻意用 503 而不是 500：
   * 500 会让运维以为进程崩了去翻堆栈，而实际上只要补一个环境变量就能好。
   * 同时 msg 直接说清缺哪一项，前端弹出来就是一句能指导动作的话。
   */
  static notConfigured(message: string): AppError {
    return new AppError(ErrorCode.NOT_CONFIGURED, 503, message);
  }

  /** 依赖不可用。msg 里带上是哪个依赖，避免"服务不可用"这种没法排查的提示 */
  static dependency(message: string, cause?: unknown): AppError {
    return new AppError(ErrorCode.DEPENDENCY, 503, message, { cause });
  }

  static internal(message = '服务内部错误', cause?: unknown): AppError {
    return new AppError(ErrorCode.INTERNAL, 500, message, { cause });
  }

  static isAppError(e: unknown): e is AppError {
    return e instanceof AppError;
  }
}

/**
 * 把 MySQL / ioredis 的底层错误翻译成**说得清**的依赖错误。
 *
 * 不做这层翻译的话，容器没启动时前端会收到
 * "connect ECONNREFUSED 127.0.0.1:3306"（500 堆栈），
 * 对调用方毫无意义；翻译后是"数据库暂时不可用"。
 * 原始错误仍放进 cause 并记入日志，排查信息不丢。
 */
export function toDependencyError(e: unknown, dependency: 'MySQL' | 'Redis'): AppError {
  const raw = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: string } | null)?.code ?? '';
  const detail =
    code === 'ECONNREFUSED'
      ? '连接被拒绝（服务未启动或端口不对）'
      : code === 'ETIMEDOUT' || code === 'PROTOCOL_SEQUENCE_TIMEOUT'
        ? '连接超时'
        : code === 'ENOTFOUND'
          ? '主机名无法解析'
          : code === 'ER_ACCESS_DENIED_ERROR'
            ? '账号或密码错误'
            : code === 'ER_BAD_DB_ERROR'
              ? '数据库不存在'
              : '不可用';
  return AppError.dependency(`${dependency} ${detail}`, e);
}
