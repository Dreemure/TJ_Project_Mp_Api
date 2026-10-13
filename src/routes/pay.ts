/**
 * 支付路由。
 *
 * ⚠️ 有一条**与其它路由不同**的约定：微信支付回调 `/api/pay/notify/wx` 的报文是
 * **XML**（不是 JSON），而且要用**原文**去验签 —— 所以那个 handler 里
 * **刻意不声明 `body` schema**，直接 `await request.text()` 读原始流。
 *
 * 为什么这样能行（这是个容易踩空的地方）：Elysia 只有在
 * "声明了 body 校验 schema" 或 "注册了 parse 钩子" 时才会去读请求体
 * （见 elysia/dist/compose.mjs 里 hasBody 的判定）。
 * 只要两者都没有，请求流就原封不动，handler 里能拿到完整原文。
 * 反过来，如果顺手给这个路由加一个 `body: t.String()`，
 * Elysia 会先按 content-type 解析、再把流消费掉，验签就永久失败了 ——
 * 而报错信息只会是"签名校验失败"，极难定位。**不要给它加 body schema。**
 */
import { Elysia, t } from 'elysia';
import { env } from '../config/env.js';
import { contextPlugin } from '../middleware/context.js';
import { authGuard } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';
import { createPrepay, handleNotify, payReadiness, queryPayStatus } from '../services/pay.service.js';

/** 回调路由：独立实例，不挂 authGuard（微信不可能带我们的 token） */
export const payNotifyRoutes = new Elysia({ prefix: '/api/pay', tags: ['支付'] }).post(
  '/notify/wx',
  async ({ request }) => {
    // 见文件头：这里读原始流，不经过任何解析
    const xmlHeaders = { 'content-type': 'application/xml; charset=utf-8' };

    let rawXml: string;
    try {
      rawXml = await request.text();
    } catch (e) {
      logger.error('读取微信支付回调报文失败', { err: e });
      // 必须回微信能看懂的 XML，回 JSON 会让微信认为通知失败并一直重试
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><xml><return_code><![CDATA[FAIL]]></return_code><return_msg><![CDATA[读取请求体失败]]></return_msg></xml>',
        { headers: xmlHeaders }
      );
    }

    const outcome = await handleNotify(rawXml);

    /**
     * ⚠️ 这里**返回 Response 对象**而不是字符串。
     * 返回字符串时 Elysia 会按 `text/plain` 输出，并且会覆盖 `set.headers` 里
     * 设的 content-type（实测过：响应头仍是 text/plain）。微信虽然只要求报文
     * 是它约定的 XML，但 content-type 不对会让人怀疑是不是走错了路由。
     * 直接构造 Response 可以把 content-type 钉死，也明确表达
     * "这个路由不参与统一 JSON 信封"。
     */
    return new Response(outcome.responseXml, { headers: xmlHeaders });
  },
  {
    detail: {
      summary: '微信支付结果回调（V2 XML + API 密钥验签）',
      description:
        '⚠️ 不要为此路由添加 body schema：验签需要请求体原文，' +
        'Elysia 一旦解析 body 就会消费掉流，签名将永久校验失败。',
    },
  }
);

/**
 * 支付能力自检：**不需要登录**。
 *
 * 为什么要单独一个实例：小程序要在登录前就提示"支付不可用"，
 * 而这个请求本身还没带 token。放进下面那个挂了 authGuard 的实例里会被拦成 401，
 * 前端只能看到"请先登录"—— 完全误导。
 */
export const payPublicRoutes = new Elysia({ prefix: '/api/pay', tags: ['支付'] })
  .use(contextPlugin)
  .get('/readiness', ({ reply }) => reply(payReadiness()), {
    detail: { summary: '支付能力自检（不含任何密钥内容，无需登录）' },
  });

/** 需要登录的支付路由 */
export const payRoutes = new Elysia({ prefix: '/api/pay', tags: ['支付'] })
  .use(contextPlugin)
  .use(authGuard)
  .post(
    '/prepay',
    async ({ body, account, userId, server, request, reply }) => {
      // spbill_create_ip 的取值优先级：显式配置 > 客户端 socket 地址。
      // 走主进程代理（proxy 模式）时 socket 地址是内网回环地址，
      // 所以生产部署应该显式配 WXPAY_SPBILL_CREATE_IP（见 .env.example）。
      const clientIp = env.wxpay.spbillCreateIp || server?.requestIP?.(request)?.address || '127.0.0.1';
      const result = await createPrepay({
        userId,
        orderId: body.orderId,
        // 小程序支付必须要 openid；手机号登录的账号没有 openid，由 service 给出明确提示
        openid: account.openid,
        clientIp,
      });
      return reply(result);
    },
    {
      body: t.Object({
        orderId: t.String({ minLength: 1, maxLength: 32, description: 'tj_trade.order.id' }),
      }),
      detail: { summary: '小程序支付预下单（V2 统一下单 + 二次签名，缺凭据时返回明确错误）' },
    }
  )
  .get(
    '/status',
    async ({ query, userId, reply }) => reply(await queryPayStatus(userId, query.orderId)),
    {
      query: t.Object({ orderId: t.String({ minLength: 1, maxLength: 32 }) }),
      detail: { summary: '查询支付状态（客户端轮询兜底，回调可能延迟）' },
    }
  );
