import { Elysia, t } from 'elysia';
import { authGuard } from '../middleware/auth.js';
import { contextPlugin } from '../middleware/context.js';
import { gatewayRequest } from '../services/gateway.service.js';
import { toId, toNumber } from '../utils/cast.js';
import { AppError } from '../utils/errors.js';

interface JavaFavorite {
  bizId: string | number;
  title?: string;
  coverUrl?: string;
  createTime?: string;
}

interface JavaFavoritePage {
  list?: JavaFavorite[];
  total?: string | number;
}

const courseId = t.String({ pattern: '^[1-9][0-9]{0,18}$' });
const path = '/remark/v2/collects';

function validateCourseId(id: string): void {
  if (BigInt(id) > 9_223_372_036_854_775_807n) {
    throw AppError.badRequest('课程 ID 超出有效范围');
  }
}

export const favoriteRoutes = new Elysia({ prefix: '/api/favorites', tags: ['课程收藏'] })
  .use(contextPlugin)
  .use(authGuard)
  .get('/', async ({ query, userId, reply }) => {
    const pageNo = query.pageNo ?? 1;
    const pageSize = query.pageSize ?? 10;
    const page = await gatewayRequest<JavaFavoritePage>(`${path}/page`, {
      userId,
      query: { bizType: 'COURSE', pageNo, pageSize },
    });
    const list = (page?.list ?? []).map(item => ({
      courseId: toId(item.bizId),
      name: item.title ?? '',
      coverUrl: item.coverUrl ?? '',
      savedAt: item.createTime ?? '',
    }));
    return reply({ list, total: toNumber(page?.total, list.length), pageNo, pageSize });
  }, {
    query: t.Object({
      pageNo: t.Optional(t.Integer({ minimum: 1, maximum: 100_000 })),
      pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50 })),
    }),
    detail: { summary: '分页查询当前账号收藏的课程' },
  })
  .get('/:courseId', async ({ params, userId, reply }) => {
    validateCourseId(params.courseId);
    const ids = await gatewayRequest<Array<string | number>>(`${path}/list`, {
      userId,
      query: { bizIds: params.courseId },
    });
    return reply({ saved: (ids ?? []).some(id => toId(id) === params.courseId) });
  }, { params: t.Object({ courseId }), detail: { summary: '查询课程收藏状态' } })
  .put('/:courseId', async ({ params, body, userId, reply }) => {
    validateCourseId(params.courseId);
    await gatewayRequest<unknown>(path, {
      userId,
      method: 'POST',
      body: { bizId: params.courseId, bizType: 'COURSE', collected: body.saved },
    });
    return reply({ saved: body.saved });
  }, {
    params: t.Object({ courseId }),
    body: t.Object({ saved: t.Boolean() }),
    detail: { summary: '收藏或取消收藏课程' },
  });
