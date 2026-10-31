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
        /** 搜索关键词。必填 —— 空关键词返回全表会让分页总数失去意义，见 service 注释 */
        key: t.String({ minLength: 1, maxLength: 32 }),
        categoryId: t.Optional(t.String({ maxLength: 32 })),
        sort: t.Optional(t.String({ maxLength: 16, default: 'default' })),
        pageNo: t.Optional(t.Integer({ minimum: 1, maximum: 100_000, default: 1 })),
        pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50, default: env.business.pageSizeDefault })),
      }),
      detail: { summary: '课程关键词搜索（复用 course 表 LIKE，见 docs/architecture.md 的取舍）' },
    }
  )
  .get(
    '/hot',
    async ({ query, reply }) => {
      const list = await hotKeywords(query.limit ?? 10);
      // 同时返回带权重的版本，前端做"字号随热度变化"的词云时用得上；
      // 数量少、代价可忽略，比将来再加一个接口省事。
      const scored = query.withScore ? await hotKeywordScores(query.limit ?? 10) : undefined;
      return reply({ list, scored });
    },
    {
      query: t.Object({
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 50, default: 10 })),
        withScore: t.Optional(t.Boolean({ default: false })),
      }),
      detail: { summary: '热门搜索词（Redis 周榜，Redis 不可用时返回内置兜底词）' },
    }
  );
