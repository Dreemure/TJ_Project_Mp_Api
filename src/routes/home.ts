/**
 * 首页与课程概览路由。
 *
 * 两个端点都是可选登录：未登录时首页只返回公开区块（不含 myLearning）；
 * 依赖部分失败时仍返回 200，用 degraded 数组告诉前端哪些区块缺失。
 */
import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { optionalAuth } from '../middleware/auth.js';
import { getCourseOverview, getHome } from '../bff/home.js';

export const homeRoutes = new Elysia({ prefix: '/api', tags: ['首页'] })
  .use(contextPlugin)
  .use(optionalAuth)
  .get('/home', async ({ userId, reply }) => reply(await getHome(userId)), {
    detail: { summary: '小程序首页聚合（分类树/推荐课程/我的学习，部分失败降级）' },
  })
  .get(
    '/course/:id/overview',
    async ({ params, userId, reply }) => reply(await getCourseOverview(params.id, userId)),
    {
      params: t.Object({ id: t.String({ minLength: 1, maxLength: 32 }) }),
      detail: { summary: '课程概览（基本信息/章节数/小节数/讲师，部分失败降级）' },
    }
  );
