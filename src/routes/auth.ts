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
import { getAccount, phoneLogin, revokeToken, wxLogin } from '../services/auth.service.js';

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
  .get(
    '/config-status',
    ({ reply }) =>
      reply({
        // 让前端能在登录页提前提示"服务端未配置微信凭据"，
        // 而不是等用户点了按钮才报错（不泄露任何凭据内容，只说配没配）
        wxConfigured: isWxConfigured(),
        wxPayConfigured: isWxPayConfigured(),
        tokenExpireSeconds: env.auth.expireSeconds,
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
    async ({ jti, reply }) => {
      // 拉黑当前 token。用 Redis 而不是进程内存：cluster 下各 worker 内存不共享，
      // 只记在进程内的话会出现"在 worker A 登出、下一个请求落到 worker B 又通过了"。
      await revokeToken(jti, Math.floor(Date.now() / 1000) + env.auth.expireSeconds);
      return reply({ loggedOut: true });
    },
    { detail: { summary: '登出（把当前 token 拉黑）' } }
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
