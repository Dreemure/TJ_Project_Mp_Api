/**
 * Elysia 应用装配。
 *
 * 这里只做三件事：装插件、装路由、暴露生命周期。
 * **不**在这里读数据库、**不**在这里做启动校验（那些在 worker.ts / index.ts）。
 *
 * ⚠️ `adapter: node()` 是必须的：Elysia 默认跑在 Bun 上，
 * 用 Node 运行必须显式挂官方适配器。包名是 **`@elysia/node`**
 * （**不是** `@elysiajs/node` —— 老文档和 GitHub README 上还是旧名字，
 * 按 README 装会 404）。
 */
import { Elysia } from 'elysia';
import { node } from '@elysia/node';
import { env } from './config/env.js';
import { routes } from './routes/index.js';
import { contextPlugin } from './middleware/context.js';
import { errorPlugin } from './middleware/errors.js';
import { rateLimitPlugin } from './middleware/ratelimit.js';

/**
 * 装配应用。
 *
 * ⚠️ 刻意**不写返回类型注解**（让它推断）。
 * 显式写 `: Elysia` 会把返回类型擦成"没有任何上下文扩展的裸 Elysia"，
 * 于是 `reply` / `account` 这些由插件 derive 出来的字段全部丢失，
 * 上层拿到的就是一个什么都推断不出来的实例（表现为满屏 `reply is unknown`）。
 */
export function createApp() {
  const app = new Elysia({
    adapter: node(),
    // 关掉 Elysia 的启动横幅：cluster 下 N 个 worker 各打一遍会把日志刷满，
    // 我们自己打一行带 pid 的启动日志更有用。
    name: 'tj-mp-server',
    /**
     * strictPath: false —— 让 `/api/course/list` 与 `/api/course/list/`
     * 视作同一个路由。小程序端拼 URL 时很容易多一个或少一个斜杠，
     * 严格模式下一个多余的斜杠就是 404，且 404 的信息完全指不到原因。
     */
    strictPath: false,
    /**
     * 关闭预编译（aot）。
     * Elysia 默认会用 `new Function` 预编译路由处理器，这在部分
     * 受限运行环境（严格 CSP、某些容器安全策略）下会直接抛错。
     * 本项目路由数量不多，关掉后启动更稳、堆栈也更可读。
     */
    precompile: false,
    /**
     * 请求体大小上限：默认 128MB。这个服务的最大请求体是"下单的课程 id 数组"
     * （几十字节），128MB 只会成为被滥用的入口。1MB 对 JSON 接口绰绰有余。
     */
    serve: {
      maxRequestBodySize: 1024 * 1024,
    },
  });

  return app
    .use(errorPlugin)
    .use(contextPlugin)
    /**
     * 限流**必须在业务路由之前**装配：它的 derive 钩子是"越早注册越早执行"，
     * 早于 authGuard 与所有 handler，被限流的请求才不会碰库、不碰业务逻辑。
     */
    .use(rateLimitPlugin)
    .use(routes)
    // 兜底：任何路由都没匹配上的请求，由 errorPlugin 的 onError(NOT_FOUND) 统一处理。
    // 这里额外提供一次 GET / 的说明性响应，方便部署后直接浏览器验证"服务起来了"。
    .get('/', () => ({
      name: '天机学堂小程序独立后端',
      runtime: `Node.js ${process.version}`,
      pid: process.pid,
      portSharing: process.env.MP_ACTIVE_PORT_SHARING ?? env.portSharing,
      docs: '见项目 README.md 与 docs/api.md',
    }));
}

export type App = ReturnType<typeof createApp>;
