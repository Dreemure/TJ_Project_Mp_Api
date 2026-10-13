/**
 * 个人资料路由。
 *
 * 注意 PUT 的语义：**按 PATCH 处理**（只更新显式传了的字段）。
 * 前端习惯用 PUT 表达"保存资料"，但真正的 PUT 语义是"整体替换"，
 * 那意味着只想改昵称的请求会把头像/生日清空。
 * 所以路由路径用 PUT（贴合前端习惯）而语义按 PATCH 实现，并在文档里写明。
 */
import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { authGuard } from '../middleware/auth.js';
import { getProfile, missingProfileFields, updateProfile } from '../services/profile.service.js';

export const profileRoutes = new Elysia({ prefix: '/api/profile', tags: ['个人资料'] })
  .use(contextPlugin)
  .use(authGuard)
  .get(
    '/',
    async ({ account, reply }) => {
      const profile = await getProfile(account.accountId);
      // 顺带返回"还缺哪些字段"，前端可以直接拿来渲染"完善资料"的引导，不用自己在客户端判断
      return reply({ ...profile, missingFields: missingProfileFields(profile) });
    },
    { detail: { summary: '查询个人资料' } }
  )
  .put(
    '/',
    async ({ body, account, reply }) => {
      const result = await updateProfile(account.accountId, body as Record<string, unknown>);
      return reply({ updated: result.updated, profile: result.profile });
    },
    {
      /**
       * 这里**不能**用 `t.Object({...}, { additionalProperties: false })` 来挡未知字段 ——
       * TypeBox 的 additionalProperties:false 会让"多传一个字段"直接 400，
       * 但前端很容易带上 `userId`、`updateTime` 之类的回显字段，
       * 那会导致一个本来无害的请求失败。所以校验用宽松的 Optional 集合，
       * **由 service 的白名单显式拒绝**未知字段（报错更清楚：`不支持修改字段 "x"`）。
       */
      body: t.Object({
        name: t.Optional(t.String({ maxLength: 64 })),
        icon: t.Optional(t.String({ maxLength: 512 })),
        gender: t.Optional(t.Integer({ minimum: 0, maximum: 2 })),
        email: t.Optional(t.String({ maxLength: 255 })),
        /** YYYY-MM-DD */
        birthday: t.Optional(t.String({ maxLength: 10 })),
        province: t.Optional(t.String({ maxLength: 32 })),
        city: t.Optional(t.String({ maxLength: 32 })),
        intro: t.Optional(t.String({ maxLength: 512 })),
      }),
      detail: {
        summary: '更新个人资料（PATCH 语义：只更新显式传了的字段）',
        description: '写入的是本服务自己的 tj_user.mp_account，不会改 Java 侧的 tj_user.user_detail',
      },
    }
  );
