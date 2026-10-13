/**
 * 认证相关路由（薄路由：只做参数校验 + 调 service + 包装响应）。
 *
 * ── 分层约定 ──
 * 路由层**不允许**出现 SQL、不允许写业务判断。它只负责：
 *   1. 用 TypeBox schema 做入参校验（Elysia 会自动 400 并给出字段级提示）
 *   2. 调 service
 *   3. 用 `reply()` 包成统一信封
 * 这样"业务规则"只有一个地方能改，也才可能被单元测试覆盖。
 *
 * ── 为什么这里**没有**签名公钥登记接口（曾经有过）──
 * 上一轮按"小程序端也做请求签名（ES256）"实现过 `POST/GET /api/auth/sign-keys`。
 * 后来明确决定**小程序端不做请求签名**，相关代码与表已删除。
 * 核心原因：小程序没有硬件密钥后端（无 Keychain/Keystore/TEE），
 * 私钥只能与 token 存在同一个明文 Storage 里 —— 两者必然一起泄露，
 * 签名带来的防护价值归零。完整论证见 `docs/why-no-request-signing.md`。
 *
 * ⚠️ Java 侧的 `POST /auth/v2/sign-keys` 等实现**保留不动**（用户要留作学习），
 * 两边互不影响：那套是给有安全存储的端（门户/后台）用的。
 */
import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { env, isWxConfigured, isWxPayConfigured } from '../config/env.js';
import { authGuard, optionalAuth } from '../middleware/auth.js';
import {
  getAccount,
  phoneLogin,
  refreshSession,
  revokeSessionOnLogout,
  revokeToken,
  wxLogin,
} from '../services/auth.service.js';

/** 公开路由：登录类接口不能要求已登录 */
export const publicAuthRoutes = new Elysia({ prefix: '/api/auth', tags: ['认证'] })
  .use(contextPlugin)
  .post(
    '/wx-login',
    async ({ body, reply }) => {
      const result = await wxLogin(body.code, { name: body.nickName, icon: body.avatarUrl });
      // 日志里只留账号 id 与是否关联到主账号，**不打 code / openid**：
      // code 虽是一次性的，但它们都属于身份凭据，日志常被收集到第三方平台。
      return reply(result);
    },
    {
      body: t.Object({
        /** wx.login() 返回的 code（一次性，不能用第二次） */
        code: t.String({ minLength: 1, maxLength: 256, description: 'wx.login() 返回的 code' }),
        /** 可选：wx.getUserProfile 拿到的昵称，仅首次登录时落库 */
        nickName: t.Optional(t.String({ maxLength: 64 })),
        /** 可选：头像地址 */
        avatarUrl: t.Optional(t.String({ maxLength: 512 })),
      }),
      detail: { summary: '微信 code 登录', description: '用 code2session 换 openid，签发本站 token' },
    }
  )
  .post(
    '/phone-login',
    async ({ body, reply }) => {
      const result = await phoneLogin(body.code);
      return reply(result);
    },
    {
      body: t.Object({
        /** getPhoneNumber 回调返回的 code（新版接口用 code，不是 encryptedData） */
        code: t.String({ minLength: 1, maxLength: 256, description: 'getPhoneNumber 返回的 code' }),
      }),
      detail: { summary: '手机号一键登录' },
    }
  )
  .post(
    /**
     * 刷新令牌。
     *
     * ⚠️ **必须放在"公开路由"这一组里**（实测踩过）：本组不能挂 authGuard ——
     * 来续期的客户端持有的正是**已经过期的** access token，
     * 要求它先登录等于这个接口永远返回 401「请先登录后再操作」，
     * 而 401 恰好是触发它来刷新的原因，形成死循环。
     * 鉴权靠 refresh token 本身（一次性、存 Redis、可吊销、重放会吊销整条链）。
     */
    '/refresh',
    async ({ body, reply }) => {
      const result = await refreshSession(body.refreshToken);
      return reply(result);
    },
    {
      body: t.Object({
        /** 登录/上次刷新返回的 refreshToken（一次性：换到新的一对之后，这一个立即失效） */
        refreshToken: t.String({ minLength: 40, maxLength: 256, description: '登录返回的 refreshToken' }),
      }),
      detail: {
        summary: '刷新访问令牌（refresh 轮换：返回新的一对 token，旧的立即失效）',
        description:
          '同一个 refreshToken 用第二次会被判定为重放，**整条会话链会被吊销**（需要重新登录）。' +
          '前端并发 401 时必须做单飞（同一时刻只发一次刷新），否则会自己把自己踢下线。',
      },
    }
  )
  .get(
    '/config-status',
    ({ reply }) =>
      reply({
        // 让前端能在登录页提前提示"服务端未配置微信凭据"，
        // 而不是等用户点了按钮才报错（不泄露任何凭据内容，只说配没配）
        wxConfigured: isWxConfigured(),
        wxPayConfigured: isWxPayConfigured(),
        /** 访问令牌有效期（秒）。⚠️ 字段名保持不变：老前端在读它 */
        tokenExpireSeconds: env.auth.expireSeconds,
        /** refresh 会话有效期（秒）；前端据此决定"还要不要留 refreshToken" */
        refreshExpireSeconds: env.auth.refreshExpireSeconds,
      }),
    { detail: { summary: '登录相关能力开关（供前端预检）' } }
  );

/** 需要登录的认证路由 */
export const privateAuthRoutes = new Elysia({ prefix: '/api/auth', tags: ['认证'] })
  .use(contextPlugin)
  .use(authGuard)
  .get('/me', async ({ account, reply }) => reply(account), {
    detail: { summary: '获取当前登录账号（自身 token 校验）' },
  })
  .post(
    '/logout',
    async ({ jti, account, body, reply }) => {
      // 1) 拉黑当前 access token。用 Redis 而不是进程内存：cluster 下各 worker 内存不共享，
      //    只记在进程内的话会出现"在 worker A 登出、下一个请求落到 worker B 又通过了"。
      await revokeToken(jti, Math.floor(Date.now() / 1000) + env.auth.expireSeconds);

      /**
       * 2) 吊销 refresh 会话（**这一条原来漏了**）。
       *    只拉黑 access token 的话，refresh token 还能把会话续命到它的 TTL（默认 30 天）——
       *    用户看到"已退出登录"，实际后台还有一条能换出新 token 的链路，
       *    这是最容易被忽略的一种后门。
       *
       *    带 refreshToken → 只吊销这一条会话（其它设备不受影响）；
       *    没带（老客户端、手工调用）→ 吊销该账号的全部会话，宁杀错不放过。
       */
      const revoked = await revokeSessionOnLogout(body?.refreshToken, account.accountId);
      return reply({ loggedOut: true, refreshRevoked: revoked });
    },
    {
      /**
       * ⚠️ body 必须是 `t.Optional(...)`：老客户端（以及 scripts/verify-api.mjs）
       * 调登出时**不带任何 body**。把 body 变成必填等于让所有老客户端登出直接 400 ——
       * 那是"退出登录失败"，用户会以为没退成功，其实是校验拦的。
       */
      body: t.Optional(
        t.Object({
          refreshToken: t.Optional(t.String({ maxLength: 256, description: '本机的 refreshToken（可选）' })),
        })
      ),
      detail: {
        summary: '登出（拉黑当前 access token + 吊销 refresh 会话）',
        description: '不带 refreshToken 时会吊销该账号的全部 refresh 会话（宁杀错不放过）。',
      },
    }
  );

/**
 * 可选登录路由：未登录也能访问。
 *
 * 目前只剩"按账号 id 查状态"这一个运维排查接口。
 * 它刻意不挂 authGuard（排查时可能拿不到那个账号的 token），
 * 但因此**必须**只暴露极少字段 —— 见下面的 handler。
 */
export const optionalAuthRoutes = new Elysia({ prefix: '/api/auth', tags: ['认证'] })
  .use(contextPlugin)
  .use(optionalAuth)
  .get('/accounts/:accountId', async ({ params, reply }) => {
    // 刻意只暴露极少字段：这个接口是给运维排查用的，不是资料接口。
    // 手机号 / openid / 昵称一律不返回。
    const account = await getAccount(params.accountId);
    return reply({
      accountId: account.accountId,
      status: account.status,
      linked: account.linked,
      createTime: account.createTime,
    });
  }, {
    params: t.Object({ accountId: t.String({ minLength: 1, maxLength: 32 }) }),
    detail: { summary: '按账号 id 查询账号状态（不返回手机号等敏感信息）' },
  });
