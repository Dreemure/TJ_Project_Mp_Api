/**
 * 路由汇总 —— 应用只在这里拼装，`app.ts` 不再关心有哪些业务模块。
 *
 * 分组顺序即注册顺序，Elysia 按注册顺序匹配（静态路径优先于动态段，
 * 但为了可读性还是把 /health 放最前面：故障排查时最先要看它）。
 *
 * ⚠️ 微信支付回调（payNotifyRoutes）单独列出并在注释里标注原因：
 * 它的鉴权模型与其它路由不同（微信不可能带我们的 token），
 * 混进 payRoutes 会让人误以为它也要登录。
 */
import { Elysia } from 'elysia';
import { aigcRoutes } from './aigc.js';
import { cartRoutes } from './cart.js';
import { healthRoutes } from './health.js';
import { courseRoutes } from './course.js';
import { homeRoutes } from './home.js';
import { favoriteRoutes } from './favorites.js';
import { searchRoutes } from './search.js';
import { learningRoutes } from './learning.js';
import { orderRoutes } from './order.js';
import { payNotifyRoutes, payPublicRoutes, payRoutes } from './pay.js';
import { profileRoutes } from './profile.js';
import { optionalAuthRoutes, privateAuthRoutes, publicAuthRoutes } from './auth.js';

export const routes = new Elysia({ name: 'mp/routes' })
  // 运维：无需登录，也不要求签名（探针不会签名）
  .use(healthRoutes)

  // 认证：公开（登录）+ 需登录（me/logout）+ 可选登录（运维查询）
  .use(publicAuthRoutes)
  .use(privateAuthRoutes)
  .use(optionalAuthRoutes)

  // 业务
  .use(courseRoutes)
  .use(homeRoutes)
  .use(favoriteRoutes)
  .use(searchRoutes)
  .use(learningRoutes)
  .use(aigcRoutes)
  .use(cartRoutes)
  .use(orderRoutes)
  .use(profileRoutes)

  // 支付的"发起"要登录，但"回调"是微信来打我们的（鉴权靠验签而不是 token），
  // 而"能力自检"要能在登录前调用
  .use(payPublicRoutes)
  .use(payRoutes)
  .use(payNotifyRoutes);
