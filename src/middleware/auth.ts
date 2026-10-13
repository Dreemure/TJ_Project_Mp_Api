/**
 * 登录态中间件。
 *
 * 这是个 Elysia **插件实例**：把它 `.use()` 到某个路由组上，
 * 该组的路由才会要求登录。这样"哪些接口需要登录"由代码结构直接表达，
 * 而不是靠每个 handler 里手写一行 `if (!userId) throw ...` ——
 * 后者漏写一次就是一个未授权访问漏洞，而且 code review 很难看出来。
 *
 * 校验顺序（便宜的先做）：
 *   1. 取 Authorization 头（本地操作，几乎零成本）
 *   2. 验签 + 校验过期（HMAC，微秒级）
 *   3. 查 Redis 吊销名单（一次网络往返）
 *   4. 查账号（一次索引查询，顺便拿到 openid 等支付要用的字段）
 *
 * 为什么第 4 步要查库而不是只信 token 里的信息：
 *   账号可能已被禁用（status=0），而 token 还没过期。
 *   只信 token 的话，一个被封的账号可以继续用 7 天。
 *   代价是每个受保护请求多一次主键查询 —— 这是值得的。
 */
import { Elysia } from 'elysia';
import { AppError } from '../utils/errors.js';
import { extractBearer, verifyToken } from '../utils/jwt.js';
import { getAccount, isTokenRevoked, resolveUserId, type AccountView } from '../services/auth.service.js';

/**
 * ⚠️ 这里必须是 `type` 而不是 `interface`。
 * Elysia 的 `resolve` 要求返回值满足 `Record<string, unknown>`；
 * TS 只给**对象字面量类型别名**隐式索引签名，`interface` 不会自动带上，
 * 用 interface 会报 "Index signature for type 'string' is missing"。
 * 这是纯类型层面的约束，与运行期行为无关。
 */
export type AuthContext = {
  account: AccountView;
  /** 业务 user id（= link_user_id ?? account.id），业务表都用它 */
  userId: string;
  /** token 的唯一 id，登出时要用 */
  jti: string;
};

export const authGuard = new Elysia({ name: 'mp/auth-guard' }).resolve(
  { as: 'scoped' },
  async ({ request }): Promise<AuthContext> => {
    const token = extractBearer(request.headers.get('authorization'));
    if (!token) {
      throw AppError.unauthorized('请先登录后再操作');
    }

    const payload = verifyToken(token);

    if (await isTokenRevoked(payload.jti)) {
      throw AppError.unauthorized('登录已失效，请重新登录');
    }

    const account = await getAccount(payload.sub);

    return { account, userId: resolveUserId(account), jti: payload.jti };
  }
);

/**
 * 可选登录：带了合法 token 就解析出用户，没带/无效就当匿名。
 *
 * 用途：课程详情要显示"你是否已购买"，但未登录也应该能看课程内容。
 * 这种接口不能挂 authGuard（会强制登录），也不能完全不解析（就永远显示未购买）。
 *
 * ⚠️ token 无效时**静默降级为匿名**而不是报错：用户只是 token 过期了，
 * 不该因此连课程都看不了。真要操作的接口会再走 authGuard 拦下来。
 */
export const optionalAuth = new Elysia({ name: 'mp/optional-auth' }).resolve(
  { as: 'scoped' },
  async ({ request }): Promise<{ account: AccountView | null; userId: string | null; jti: string | null }> => {
    const token = extractBearer(request.headers.get('authorization'));
    if (!token) return { account: null, userId: null, jti: null };
    try {
      const payload = verifyToken(token);
      if (await isTokenRevoked(payload.jti)) return { account: null, userId: null, jti: null };
      const account = await getAccount(payload.sub);
      return { account, userId: resolveUserId(account), jti: payload.jti };
    } catch {
      return { account: null, userId: null, jti: null };
    }
  }
);
