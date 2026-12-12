/**
 * 认证路由负责校验入参、调用会话服务并包装响应。
 * 小程序的受保护接口通过访问令牌和 Redis 会话验证身份。
 * 参数校验错误由统一处理器转换成 HTTP 400。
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
  wxLogin,
} from '../services/auth.service.js';
import { createCaptcha, verifyCaptcha } from '../services/captcha.service.js';

/** 公开路由：登录类接口不能要求已登录 */
export const publicAuthRoutes = new Elysia({ prefix: '/api/auth', tags: ['认证'] })
  .use(contextPlugin)
  .get('/captcha', async ({ reply }) => reply(await createCaptcha()), {
    detail: {
      summary: '图形验证码',
      description: '返回 base64 PNG 与 captchaId；5 分钟内有效，校验一次即失效',
    },
  })
  .post(
    '/wx-login',
    async ({ body, reply }) => {
      await verifyCaptcha(body.captchaId, body.captchaCode);
      const result = await wxLogin(body.code, { name: body.nickName, icon: body.avatarUrl });
      // 日志里只留账号 id 与是否关联到主账号，**不打 code / openid**：
      // code 虽是一次性的，但它们都属于身份凭据，日志常被收集到第三方平台。
      return reply(result);
    },
    {
      body: t.Object({
        /** wx.login() 返回的 code（一次性，不能用第二次） */
        code: t.String({ minLength: 1, maxLength: 256, description: 'wx.login() 返回的 code' }),
        /** 图形验证码 id（GET /api/auth/captcha 返回） */
        captchaId: t.String({ minLength: 8, maxLength: 64, description: '图形验证码 id' }),
        /** 用户输入的 4 位验证码 */
        captchaCode: t.String({ minLength: 4, maxLength: 4, description: '4 位数字验证码' }),
        /** 可选昵称，登录时更新账号资料。 */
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
      await verifyCaptcha(body.captchaId, body.captchaCode);
      const result = await phoneLogin(body.code);
      return reply(result);
    },
    {
      body: t.Object({
        /** getPhoneNumber 回调返回的 code（新版接口用 code，不是 encryptedData） */
        code: t.String({ minLength: 1, maxLength: 256, description: 'getPhoneNumber 返回的 code' }),
        /** 图形验证码 id（GET /api/auth/captcha 返回） */
        captchaId: t.String({ minLength: 8, maxLength: 64, description: '图形验证码 id' }),
        /** 用户输入的 4 位验证码 */
        captchaCode: t.String({ minLength: 4, maxLength: 4, description: '4 位数字验证码' }),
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
    async ({ sessionId, account, body, reply }) => {
      const revokeAll = body?.refreshToken === undefined;
      const revoked = await revokeSessionOnLogout(sessionId, account.accountId, revokeAll);
      return reply({ loggedOut: true, refreshRevoked: revoked });
    },
    {
      /**
       * 兼容空请求体。省略 refreshToken 时撤销该账号的全部会话。
       */
      body: t.Optional(
        t.Object({
          refreshToken: t.Optional(t.String({ maxLength: 256, description: '兼容字段，传入时只退出当前会话' })),
        })
      ),
      detail: {
        summary: '撤销会话并使该会话的访问及刷新凭证失效',
        description: '省略 refreshToken 会撤销账号的全部会话。当前会话由访问令牌中的签名声明确定。',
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
