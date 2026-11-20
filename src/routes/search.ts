/**
 * 搜索路由。
 *
 * 搜索**不要求登录**：小程序里"搜一下看看"是最常见的首次行为，
 * 强制登录会直接流失用户。热门词也不含个人信息。
 */
import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { env } from '../config/env.js';
import { optionalAuth } from '../middleware/auth.js';
import { hotKeywordScores, hotKeywords, searchCourses } from '../bff/search.js';

export const searchRoutes = new Elysia({ prefix: '/api/search', tags: ['搜索'] })
  .use(contextPlugin)
  .use(optionalAuth)
  .get(
    '/courses',
    async ({ query, userId, reply }) =>
      reply(
        await searchCourses({
          key: query.key,
          categoryId: query.categoryId,
          sort: query.sort,
          pageNo: query.pageNo,
          pageSize: query.pageSize,
          userId: userId ?? undefined,
        })
      ),
    {
      query: t.Object({
        /** 搜索关键词。去除首尾空白后仍需包含内容。 */
        key: t.String({ minLength: 1, maxLength: 32 }),
        categoryId: t.Optional(t.String({ maxLength: 32 })),
        sort: t.Optional(t.String({ maxLength: 16, default: 'default' })),
        pageNo: t.Optional(t.Integer({ minimum: 1, maximum: 100_000, default: 1 })),
        pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50, default: env.business.pageSizeDefault })),
      }),
      detail: { summary: '课程关键词搜索' },
    }
  )
  .get(
    '/hot',
    async ({ query, reply }) => {
      const list = await hotKeywords(query.limit ?? 10);
      // 按需返回根据榜单名次计算的权重。
      const scored = query.withScore ? await hotKeywordScores(query.limit ?? 10) : undefined;
      return reply({ list, scored });
    },
    {
      query: t.Object({
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 50, default: 10 })),
        withScore: t.Optional(t.Boolean({ default: false })),
      }),
      detail: { summary: '热门搜索词' },
    }
  );
