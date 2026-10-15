/**
 * Worker 入口：起一个 Elysia 实例并监听端口。
 *
 * 三种运行形态（由主进程通过环境变量 `MP_ACTIVE_PORT_SHARING` 下发）：
 *
 *   1. **reuseport** —— 每个 worker 都 `listen({ port, reusePort: true })`，
 *      由内核用 SO_REUSEPORT 在进程间做负载均衡。这是用户要求的形态，
 *      Linux / macOS 上可用，**不需要主进程转发连接**。
 *
 *   2. **proxy** —— 每个 worker 监听 **127.0.0.1 上的随机端口**，
 *      把真实端口通过 IPC 报给主进程；主进程在对外端口上做轮询反向代理。
 *      ⚠️ 这是 Windows 上的**必要降级**，不是设计选择：
 *      libuv 在 Windows 上对 `reusePort` 直接返回 `ENOTSUP`（实测见 README），
 *      而 node:cluster 的句柄共享在 Windows 上**也不分发**
 *      （实测 SCHED_RR 与 SCHED_NONE 两种策略下 4 个 worker 只会有 1 个收到连接）。
 *      两种"零拷贝"方案都不可用，只能由主进程做一层转发。
 *
 *   3. **single** —— 单进程直接监听对外端口（`pnpm run start:single`，
 *      或 `WEB_CONCURRENCY=1`）。用于本地调试：断点、日志都只有一份，最省心。
 *
 * ⚠️ 为什么在 proxy 模式用 **port: 0**（随机端口）而不是 `PORT + index`：
 *   固定偏移会与机器上别的服务撞端口，而且撞了之后
 *   **Elysia 的适配器会把 listen 错误吞掉**（srvx 内部 `serve().catch(() => {})`），
 *   表现为"worker 起来了但永远收不到请求"，没有任何报错。
 *   随机端口由内核分配，不存在冲突；端口号通过 IPC 回传，可靠性高得多。
 */
import { env, assertRequiredConfig, describeConfig } from './config/env.js';
import { createApp } from './app.js';
import { closeMysql, mysqlTarget } from './db/mysql.js';
import { closeRedis, initRedis, redisTarget } from './db/redis.js';
import { logger } from './utils/logger.js';
import { snowflakeIdentity } from './utils/snowflake.js';

export type PortSharing = 'reuseport' | 'proxy' | 'single';

interface ListenCallbackServerInfo {
  port?: number;
  raw?: { node?: { server?: { address?: () => unknown } } };
}

/**
 * 等待服务**真正开始监听**，并返回真实监听端口。
 *
 * ── 为什么必须轮询，不能直接用回调参数 ──
 * 实测摸清了 @elysia/node 1.4.6 的行为（当时的复现脚本 `scripts/probe-listen-callback.mjs`
 * 已随"移除脚本"一并删掉，但结论保留 —— 它记录的是适配器行为，不随脚本消失）：
 *   1. `listen(options, callback)` 的 callback 是**同步**调用的 ——
 *      适配器刚构造完底层 server 就回调，此时 socket **还没绑定**，
 *      `address()` 返回 `null`；
 *   2. 回调参数里的 `port` 来自 `server.options.port`，
 *      传 `port: 0`（随机端口）时它**就是 0**，不是内核分配的那个端口；
 *   3. 大约 10ms 后 `address()` 才会返回 `{ address, family, port }`。
 *
 * 所以：轮询 `raw.node.server.address()`，拿到非 0 端口才算"起来了"。
 * 顺带得到一个额外好处 —— 这同时**验证了监听真的成功**。
 * 不用回调时机当"就绪"的话，一个绑定失败（端口被占）的 worker
 * 会假装自己就绪并被主进程加进转发池，表现为"部分请求 502"。
 *
 * ⚠️ 这里读的是适配器的内部结构（`raw.node.server`），是**唯一**一处这样做的代码。
 * 用 try/catch 包住并给出明确的失败信息：适配器将来改了形状，
 * 会得到一句"取不到监听端口"，而不是一个 `Cannot read properties of undefined`
 * 那种看不出所以然的错误。
 */
async function resolveListeningPort(serverInfo: unknown, timeoutMs: number): Promise<number> {
  const info = serverInfo as ListenCallbackServerInfo | null;
  const nodeServer = info?.raw?.node?.server;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const address = nodeServer?.address?.();
      if (address && typeof address === 'object' && 'port' in address) {
        const port = Number((address as { port: unknown }).port);
        if (Number.isInteger(port) && port > 0) return port;
      }
    } catch {
      // address() 在极早期可能抛错（句柄未建立），继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  // 兜底：万一适配器不再暴露 raw.node.server，但 options.port 是具体的端口号，
  // 仍然可以认为它在用那个端口（随机端口场景则无法兜底，必须报错）
  const direct = info?.port;
  if (typeof direct === 'number' && Number.isInteger(direct) && direct > 0) return direct;

  throw new Error(
    `在 ${timeoutMs}ms 内没能确认监听端口（读不到 server.address()）。` +
      '这通常意味着：端口绑定失败（被占用 / 无权限），或 @elysia/node 的内部结构变了。'
  );
}

let app: ReturnType<typeof createApp> | null = null;
let shuttingDown = false;

/**
 * 适配器回传给我们的监听句柄。
 *
 * ⚠️ 为什么必须自己留一份，而不是用 `app.stop()`：见 {@link stopHttpServer}。
 * 这里只存最小的必要形状（stop ），不把整个 serverInfo 存下来 ——
 * 它带着 fetch / router 等一大堆引用，留着会拖住 GC。
 */
let serverHandle: { stop?: () => unknown } | null = null;

/**
 * 停止接收新连接。
 *
 * ⚠️ **不能用 `app.stop()`**（实测踩过，堆栈见下）：
 *   `elysia@1.4.30` 的 listen 实现是
 *     `this.listen = (options, cb) => (adapter.listen(this)(options, cb), this)`
 *   —— 它**从不给 `this.server` 赋值**（`elysia/dist/index.mjs:163`）。
 *   而 `app.stop()` 走的是 web-standard 适配器里的
 *     `if (!app.server) throw new Error("Elysia isn't running. Call `app.listen` ...")`。
 *   两者凑在一起，`app.stop()` **必然抛错**：优雅关闭的第一步
 *   （"先停止接收新连接，让负载均衡把新请求发给别的 worker"）
 *   实际是个空操作 —— 只在日志里留一行 warn，服务其实还在监听。
 *   在 reuseport 部署下这一条尤其危险：内核仍会把新连接投给这个
 *   "正在关闭"的 worker，而它马上就要 process.exit。
 *
 * 正确做法：用适配器在 listen 回调里交给我们的 `serverInfo.stop()`
 * （它内部就是 `server.close()`，语义正是"不再收新连接"）。
 * `app.stop()` 只作为拿不到句柄时的兜底 —— 那时它大概率还是会抛，
 * 所以降成 debug 级别，不让它污染关闭日志。
 */
async function stopHttpServer(): Promise<void> {
  if (serverHandle) {
    try {
      await serverHandle.stop?.();
      return;
    } catch (e) {
      logger.warn('关闭监听句柄失败，回退到 app.stop()', { err: e });
    }
  }
  try {
    await app?.stop();
  } catch (e) {
    logger.debug('app.stop() 未生效（elysia 1.4.30 不给 app.server 赋值，属已知情况）', {
      err: e instanceof Error ? e.message : String(e),
    });
  }
}

/** 主进程要求多久之内必须退干净；超时就强杀，避免部署时卡住不返回 */
const FORCE_EXIT_MS = Number(process.env.MP_FORCE_EXIT_MS ?? 8000);

/**
 * 优雅关闭。
 *
 * 顺序很重要：
 *   1. 先停止接收新连接（`app.stop()`），让负载均衡把新请求发给别的 worker；
 *   2. 再关依赖（MySQL 连接池 / Redis）—— 反过来会把**正在处理中**的请求打断，
 *      用户看到的是随机的 500；
 *   3. 最后退出。
 * 并设置**强杀兜底**：万一有请求卡住（例如某个上游一直不返回），
 * 不能让进程永远不退，否则容器停不掉、滚动发布卡死。
 */
async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  const forceTimer = setTimeout(() => {
    logger.error('优雅关闭超时，强制退出', { reason, timeoutMs: FORCE_EXIT_MS });
    process.exit(exitCode === 0 ? 1 : exitCode);
  }, FORCE_EXIT_MS);
  // 不要因为这个定时器把进程"留住"
  forceTimer.unref();

  logger.info('worker 开始优雅关闭', { reason, pid: process.pid });

  try {
    await stopHttpServer();
  } catch (e) {
    logger.warn('停止 HTTP 服务时出错（继续关闭依赖）', { err: e });
  }

  await Promise.allSettled([closeMysql(), closeRedis()]);

  clearTimeout(forceTimer);
  logger.info('worker 已退出', { reason, pid: process.pid });
  process.exit(exitCode);
}

export interface StartWorkerOptions {
  mode: PortSharing;
  /** 对外端口（reuseport / single 用） */
  port: number;
  host: string;
  /** cluster worker 序号，仅用于日志与雪花 workerId */
  workerIndex?: number;
}

/**
 * 启动一个 worker。返回的 Promise 在**确认已监听**之后 resolve。
 *
 * ⚠️ 为什么"已监听"要靠轮询 `address()` 而不是 `await app.listen()`：
 *   - `app.listen()` 是同步返回 `this` 的（不是 Promise）；
 *   - 它的回调也是**同步**触发的，此时 socket 还没绑定成功
 *     （见 {@link resolveListeningPort} 的注释，这是实测结论）。
 * 所以真正的"就绪信号"是 address() 出现非 0 端口；拿不到就当作启动失败，
 * 让主进程的崩溃重启逻辑接管。
 */
export function startWorker(options: StartWorkerOptions): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const listenTarget = options.mode === 'proxy' ? 0 : options.port;
    const hostname = options.mode === 'proxy' ? '127.0.0.1' : options.host;

    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    const onListening = (serverInfo: unknown): void => {
      // ⚠️ 这个回调是同步触发的，里面**不要**假设 socket 已经绑定
      // 先留下句柄：这是唯一可靠的"停止监听"入口（见 stopHttpServer）
      const handle = serverInfo as { stop?: () => unknown } | null;
      if (handle && typeof handle.stop === 'function') serverHandle = handle;
      void resolveListeningPort(serverInfo, 10_000)
        .then((actualPort) => {
          settle(() => {
            process.send?.({ type: 'ready', port: actualPort, pid: process.pid });
            logger.info('worker 已就绪', {
              pid: process.pid,
              workerIndex: options.workerIndex ?? null,
              mode: options.mode,
              listen: `${hostname}:${actualPort}`,
              // proxy 模式下对外端口在主进程，这里写清楚免得看日志的人困惑
              publicPort: options.mode === 'proxy' ? options.port : actualPort,
            });
            resolve();
          });
        })
        .catch((e: unknown) => {
          settle(() => reject(e instanceof Error ? e : new Error(String(e))));
        });
    };

    // 监听失败时 Elysia 把错误吞掉了（srvx 内部 serve().catch(()=>{})），
    // 但适配器本身仍可能同步抛错，这里兜一层
    try {
      app = createApp();
      app.listen({ port: listenTarget, hostname, reusePort: options.mode === 'reuseport' }, onListening);
    } catch (e) {
      settle(() => reject(e instanceof Error ? e : new Error(String(e))));
      return;
    }

    // 主进程要求重启/停止时（部署滚动更新）走优雅关闭
    process.on('message', (message: unknown) => {
      const msg = message as { type?: string } | null;
      if (msg?.type === 'shutdown') {
        void shutdown('主进程要求关闭');
      }
    });
    process.on('SIGTERM', () => void shutdown('收到 SIGTERM'));
    process.on('SIGINT', () => void shutdown('收到 SIGINT'));

    /**
     * 未捕获异常 / 未处理的 Promise 拒绝。
     *
     * 决策：**记日志后退出**（让主进程重启一个干净的 worker），而不是"吞掉继续跑"。
     * 理由：进程此刻的状态已经不可信（可能持有半开的事务、半写的状态），
     * 继续服务会把错误扩散成数据问题。cluster 的存在就是为了让"重启"变得廉价。
     */
    process.on('uncaughtException', (error) => {
      logger.error('未捕获异常，进程将退出并由主进程重启', { err: error });
      void shutdown('uncaughtException', 1);
    });
    process.on('unhandledRejection', (reason) => {
      logger.error('未处理的 Promise 拒绝，进程将退出并由主进程重启', { reason });
      void shutdown('unhandledRejection', 1);
    });
  });
}

/**
 * 独立运行（不经 cluster）时的入口。
 * 用于 `pnpm run start:single` / `pnpm run dev:single`。
 */
export async function runStandalone(mode: PortSharing = 'single'): Promise<void> {
  // 启动期校验：配置不对就**拒绝启动**，而不是带着坏配置跑起来
  assertRequiredConfig();
  // 完整配置只在主进程/单进程模式打一遍：cluster 下 N 个 worker 各打一份
  // 会把真正有用的启动信息冲掉。worker 只留一行带 pid 的摘要。
  const isClusterWorker = process.env.MP_WORKER_INDEX !== undefined;
  if (isClusterWorker) {
    logger.info('配置校验通过', { pid: process.pid, mode, workerIndex: process.env.MP_WORKER_INDEX });
  } else {
    logger.info('配置校验通过', { mode, config: describeConfig() });
  }
  logger.info('依赖目标', {
    mysql: mysqlTarget(),
    redis: redisTarget(),
    snowflake: snowflakeIdentity(),
  });

  // Redis 主动连一次（失败不阻塞启动，只记日志）
  await initRedis();

  await startWorker({ mode, port: env.port, host: env.host });
}

// 直接用 `node dist/worker.js` 运行时，自动进入单进程模式
const isDirectRun = process.argv[1] !== undefined && /worker\.(js|ts)$/.test(process.argv[1]);
if (isDirectRun) {
  runStandalone(process.env.MP_ACTIVE_PORT_SHARING === 'proxy' ? 'proxy' : 'single').catch((e: unknown) => {
    logger.error('worker 启动失败', { err: e });
    // 启动失败要有**非 0 退出码**，否则容器编排会以为启动成功了
    process.exit(1);
  });
}
