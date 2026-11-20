import { Elysia, t } from 'elysia';
import { addCartCourse, listCart, removeCartItems } from '../bff/cart.js';
import { authGuard } from '../middleware/auth.js';
import { contextPlugin } from '../middleware/context.js';

const idPattern = '[1-9][0-9]{0,18}';

export const cartRoutes = new Elysia({ prefix: '/api/cart', tags: ['购物车'] })
  .use(contextPlugin)
  .use(authGuard)
  .get('/', async ({ userId, reply }) => reply(await listCart(userId)), {
    detail: { summary: '查询我的购课清单' },
  })
  .post('/', async ({ userId, body, reply }) => {
    await addCartCourse(userId, body.courseId);
    return reply(null);
  }, {
    body: t.Object({ courseId: t.String({ pattern: `^${idPattern}$` }) }),
    detail: { summary: '添加一门课程' },
  })
  .delete('/', async ({ userId, query, reply }) => {
    await removeCartItems(userId, query.ids);
    return reply(null);
  }, {
    query: t.Object({ ids: t.String({ pattern: `^${idPattern}(,${idPattern}){0,19}$` }) }),
    detail: { summary: '删除指定购物车条目' },
  });
