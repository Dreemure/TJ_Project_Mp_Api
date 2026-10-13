/**
 * 订单路由：下单、我的订单、订单详情、关闭订单。
 *
 * 全部**必须登录**。
 */
import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { env } from '../config/env.js';
import { authGuard } from '../middleware/auth.js';
import { closeOrder, createOrder, getOrder, listOrders } from '../services/order.service.js';

export const orderRoutes = new Elysia({ prefix: '/api/order', tags: ['订单'] })
  .use(contextPlugin)
  .use(authGuard)
  .post(
    '/create',
    async ({ body, userId, reply }) => {
      const result = await createOrder(userId, body.courseIds);
      // needPay=false 表示免费课程已直接开通，前端据此跳过支付面板
      return reply({ ...result.order, needPay: result.needPay });
    },
    {
      body: t.Object({
        /**
         * 课程 id 列表。
         * ⚠️ **不接受前端传来的金额** —— 价格一律以数据库为准（见 order.service）。
         * 这是防"改价格"攻击的唯一正确做法。
         */
        courseIds: t.Array(t.String({ minLength: 1, maxLength: 32 }), { minItems: 1, maxItems: 20 }),
      }),
      detail: { summary: '创建订单（免费课程下单即开通，返回 needPay=false）' },
    }
  )
  .get(
    '/list',
    async ({ query, userId, reply }) =>
      reply(await listOrders(userId, { status: query.status, pageNo: query.pageNo, pageSize: query.pageSize })),
    {
      query: t.Object({
        /** 1待支付 2已支付 3已关闭 4已完成 5已报名 6已申请退款；不传=全部 */
        status: t.Optional(t.Integer({ minimum: 1, maximum: 6 })),
        pageNo: t.Optional(t.Integer({ minimum: 1, maximum: 100_000, default: 1 })),
        pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50, default: env.business.pageSizeDefault })),
      }),
      detail: { summary: '我的订单列表（含明细）' },
    }
  )
  .get(
    '/detail/:id',
    async ({ params, userId, reply }) => reply(await getOrder(userId, params.id)),
    {
      params: t.Object({ id: t.String({ minLength: 1, maxLength: 32 }) }),
      detail: { summary: '订单详情' },
    }
  )
  .post(
    '/close/:id',
    async ({ params, userId, reply }) => {
      await closeOrder(userId, params.id);
      return reply({ closed: true, orderId: params.id });
    },
    {
      params: t.Object({ id: t.String({ minLength: 1, maxLength: 32 }) }),
      detail: { summary: '关闭订单（仅待支付状态可关闭）' },
    }
  );
