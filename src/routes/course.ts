/**
 * 课程路由：列表、详情、章节、分类、推荐位。
 *
 * 全部是**可选登录**：未登录也能浏览课程（电商类小程序的常规做法），
 * 登录后详情页会多一个 `purchased` 字段。
 */
import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { env } from '../config/env.js';
import { optionalAuth } from '../middleware/auth.js';
import { categoryTree, getCourseDetail, listCategories, listCourses, recommendCourses } from '../bff/course.js';
import { AppError } from '../utils/errors.js';

/** 分页参数 schema，多处复用（pageSize 上限由 env 控制，见 paging()） */
const pageQuery = {
  pageNo: t.Optional(t.Integer({ minimum: 1, maximum: 100_000, default: 1 })),
  pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50, default: env.business.pageSizeDefault })),
};

export const courseRoutes = new Elysia({ prefix: '/api/course', tags: ['课程'] })
  .use(contextPlugin)
  .use(optionalAuth)
  .get(
    '/list',
    async ({ query, reply }) =>
      reply(
        await listCourses({
          categoryId: query.categoryId,
          courseType: query.courseType,
          free: query.free,
          sort: query.sort,
          pageNo: query.pageNo,
          pageSize: query.pageSize,
        })
      ),
    {
      query: t.Object({
        /** 分类 id，一/二/三级都可以传（service 会按 level 选对应列） */
        categoryId: t.Optional(t.String({ maxLength: 32 })),
        /** 1-直播课，2-录播课 */
        courseType: t.Optional(t.Integer({ minimum: 1, maximum: 2 })),
        /** 0-付费，1-免费 */
        free: t.Optional(t.Integer({ minimum: 0, maximum: 1 })),
        /** default / new / hot / score / price_asc / price_desc / section */
        sort: t.Optional(t.String({ maxLength: 16, default: 'default' })),
        ...pageQuery,
      }),
      detail: { summary: '课程分页列表（支持分类/类型/免费/排序）' },
    }
  )
  .get(
    '/detail/:id',
    async ({ params, userId, reply }) => {
      // userId 来自 optionalAuth：未登录时为 null，service 据此跳过"是否已购买"查询
      return reply(await getCourseDetail(params.id, userId ?? undefined));
    },
    {
      params: t.Object({ id: t.String({ minLength: 1, maxLength: 32 }) }),
      detail: { summary: '课程详情（含分类名、讲师、章节目录、是否已购）' },
    }
  )
  .get(
    '/detail/:id/catalogues',
    async ({ params, reply }) => {
      // 单独一个端点：详情接口数据量大，前端在"目录"折叠面板展开时按需拉取更省流量
      const detail = await getCourseDetail(params.id);
      return reply(detail.catalogues);
    },
    {
      params: t.Object({ id: t.String({ minLength: 1, maxLength: 32 }) }),
      detail: { summary: '课程章节目录（两级树）' },
    }
  )
  .get(
    '/categories',
    async ({ query, reply }) => reply(await listCategories(query.parentId, query.level)),
    {
      query: t.Object({
        parentId: t.Optional(t.String({ maxLength: 32 })),
        level: t.Optional(t.Integer({ minimum: 1, maximum: 3 })),
      }),
      detail: { summary: '课程分类列表（扁平；可按父级/层级筛选）' },
    }
  )
  .get('/categories/tree', async ({ reply }) => reply(await categoryTree()), {
    detail: { summary: '课程分类树（最多三级，一次返回）' },
  })
  .get(
    '/recommend/:kind',
    async ({ params, query, userId, reply }) => {
      const kinds = ['best', 'new', 'free'] as const;
      if (!kinds.includes(params.kind as (typeof kinds)[number])) {
        throw AppError.badRequest(`不支持的推荐类型 "${params.kind}"，可选：${kinds.join(' / ')}`);
      }
      return reply(
        await recommendCourses(
          params.kind as (typeof kinds)[number],
          query.limit ?? 6,
          userId ?? undefined,
        ),
      );
    },
    {
      params: t.Object({ kind: t.String({ minLength: 1, maxLength: 16 }) }),
      query: t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: 20, default: 6 })) }),
      detail: { summary: '推荐课程（best=好评 / new=新课 / free=免费）' },
    }
  );
