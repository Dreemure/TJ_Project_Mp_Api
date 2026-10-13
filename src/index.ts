/**
 * 主进程（cluster primary）。
 *
 * ── 端口共享策略：先探测，再决定 ──
 * 用户要求用 `listen({ port, reusePort: true })` + SO_REUSEPORT 让内核做负载均衡
 * （不需要主进程转发连接，这是 Node 上 cluster 最省事也最快的形态）。
 * 但**实测下来这条路在 Windows 上走不通**，所以这里做成"能走就走，走不了就降级"：
 *
 *   · `reuseport` —— 每个 worker 绑同一端口，内核 SO_REUSEPORT 均衡。
 *                    Linux / macOS 可用。**唯一零转发开销的方案。**
 *   · `proxy`     —— 每个 worker 绑 127.0.0.1 的随机端口，主进程在对外端口上
 *                    做轮询反向代理。Windows 上必须这样。
 *
 * 为什么 Windows 必须降级（两条实测证据，复现脚本见 scripts/probe-*.mjs）：
 *   1. `listen({ port, reusePort: true })` → **ENOTSUP**。
 *      libuv 根本没在 Windows 上实现 UV_TCP_REUSEPORT，这是平台限制，不是配置问题。
 *   2. 退而求其次用 node:cluster 的句柄共享：
 *      4 个 worker 全部 listen 成功（没有 EADDRINUSE），但打 12 次请求
 *      **全部落在同一个 pid 上** —— `SCHED_NONE`（Windows 默认）与
 *      `SCHED_RR`（NODE_CLUSTER_SCHED_POLICY=rr）两种策略都一样。
 *      也就是说 Windows 上 cluster 的"连接分发"实际不发生。
 *   结论：Windows 上要真正用上多核，只能由主进程转发。
 *   这个降级是**自动**的（auto 模式会探测），且会在启动日志与 /health 里
 *   明确写出当前用的是哪种，不会有"以为在用 reusePort 其实没有"的错觉。
 *
 * ── 主进程的职责（用户要求的三条）──
 *   1. fork N 个 worker
 *   2. worker 崩溃后重启，**带退避**，并识别"崩溃循环"后放弃（避免疯狂重启刷爆日志与 CPU）
 *   3. 转发退出信号，做优雅关闭
 */
import cluster from 'node:cluster';
import http from 'node:http';
import net from 'node:net';
import { cpus } from 'node:os';
import { assertRequiredConfig, describeConfig, env } from './config/env.js';
import { logger } from './utils/logger.js';
import { type PortSharing, runStandalone } from './worker.js';

// ==================== 崩溃重启的退避参数 ====================
/** 首次重启等待，之后指数增长 */
const RESTART_BASE_DELAY_MS = 300;
/** 退避上限：再频繁也至少间隔 30 秒试一次，避免刷爆日志 */
const RESTART_MAX_DELAY_MS = 30_000;
/** worker 存活超过这个时长就认为它"曾经健康"，重置退避计数 */
const HEALTHY_ALIVE_MS = 60_000;
/** 崩溃循环判定：窗口内崩溃次数超过阈值就整体放弃 */
const CRASH_WINDOW_MS = 30_000;
const MAX_CRASHES_IN_WINDOW = 6;

interface WorkerState {
  index: number;
  /** 连续崩溃次数（存活够久会重置） */
  consecutiveCrashes: number;
  startedAt: number;
  /** 最近一次崩溃的时间戳，用于崩溃循环判定 */
  crashTimes: number[];
  /** proxy 模式下该 worker 实际监听的端口 */
  port: number | null;
  ready: boolean;
  restartTimer: NodeJS.Timeout | null;
}

const workers = new Map<number, WorkerState>();

/**
 * 探测操作系统是否真的支持 SO_REUSEPORT。
 *
 * 做法：在**端口 0**（内核随机分配）上尝试带 reusePort 监听，成功即支持。
 * 用端口 0 而不是真实端口，是为了不占用/不干扰对外端口 ——
 * 探测本身绝不能影响服务能不能起来。
 *
 * 注意这只探"能力"，不验证"在目标端口上能不能共享"：
 * 后者只有真正 bind 才知道，而那时失败就是 worker 起不来，
 * 会走崩溃重启逻辑并打出明确日志。
 */
function probeReusePortSupport(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = net.createServer();
    const finish = (supported: boolean): void => {
      probe.removeAllListeners();
      try {
        probe.close();
      } catch {
        /* 已经关掉了 */
      }
      resolve(supported);
    };
    probe.once('error', (error: NodeJS.ErrnoException) => {
      // ENOTSUP / EOPNOTSUPP：平台不支持（Windows 就是这一条）
      // EINVAL：老版本 Node 不认识 reusePort 选项
      logger.debug('SO_REUSEPORT 探测失败', { code: error.code });
      finish(false);
    });
    probe.once('listening', () => finish(true));
    probe.listen({ port: 0, host: '127.0.0.1', reusePort: true });
  });
}

/**
 * 决定最终使用的端口共享策略。
 *
 * 显式配置（reuseport / proxy）优先，且**不做探测** ——
 * 使用者明确说了用什么，就应该按他说的做（哪怕会失败），
 * 否则"我明明配了 reuseport 却被静默改成 proxy"会更难排查。
 * 只有在 auto 时才探测。
 */
async function resolvePortSharing(): Promise<{ mode: PortSharing; reason: string }> {
  if (env.portSharing === 'reuseport') {
    return { mode: 'reuseport', reason: 'MP_PORT_SHARING=reuseport（显式指定，未做探测）' };
  }
  if (env.portSharing === 'proxy') {
    return { mode: 'proxy', reason: 'MP_PORT_SHARING=proxy（显式指定）' };
  }

  const supported = await probeReusePortSupport();
  if (supported) {
    return { mode: 'reuseport', reason: 'auto：探测到 SO_REUSEPORT 可用，采用内核级负载均衡' };
  }
  return {
    mode: 'proxy',
    reason:
      'auto：本平台不支持 SO_REUSEPORT（libuv 在 Windows 上返回 ENOTSUP），' +
      '降级为主进程轮询反向代理',
  };
}

// ==================== proxy 模式的轮询反向代理 ====================

/** 轮询游标。用取模而不是随机：随机在 worker 少的时候会出现明显的不均匀 */
let roundRobinCursor = 0;

function liveWorkerPorts(): Array<{ index: number; port: number }> {
  const result: Array<{ index: number; port: number }> = [];
  for (const state of workers.values()) {
    if (state.ready && state.port !== null) result.push({ index: state.index, port: state.port });
  }
  // 按 index 排序，保证轮询顺序稳定（Map 的迭代顺序虽然也是插入顺序，但显式排序更清楚）
  return result.sort((a, b) => a.index - b.index);
}

function pickWorkerPort(): number | null {
  const pool = liveWorkerPorts();
  if (pool.length === 0) return null;
  roundRobinCursor = (roundRobinCursor + 1) % pool.length;
  return pool[roundRobinCursor]!.port;
}

/**
 * 启动反向代理。
 *
 * 为什么用 HTTP 层代理（`http.request` + 管道）而不是裸 TCP 透传：
 *   1. 需要**注入 `X-Forwarded-For` / `X-Real-IP`** ——
 *      统一下单的 `spbill_create_ip`、以及将来做限流都要真实客户端 IP，
 *      TCP 层转发做不到（除非自己解析 HTTP 头，那就等于写了个 HTTP 代理）；
 *   2. 没有可用 worker 时能回一个**可读的 503**，而不是直接掐断连接
 *      （掐断在客户端看来是"网络错误"，排查成本高得多）。
 *   代价是主进程要解析一遍报文头。对本项目的量级完全可接受；
 *   真到需要极致吞吐时，应该部署到 Linux 上用 reuseport 模式绕过这一层。
 */
function startProxy(port: number, host: string): http.Server {
  const proxy = http.createServer((req, res) => {
    const targetPort = pickWorkerPort();

    if (targetPort === null) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '1' });
      res.end(
        JSON.stringify({
          code: 503,
          msg: '服务正在启动中（暂无就绪的 worker），请稍后重试',
          data: null,
          requestId: '-',
        })
      );
      return;
    }

    // 透传请求头，并补上代理相关的头。
    // ⚠️ 必须删掉 `connection`：它是逐跳（hop-by-hop）头，
    // 原样转发会让 Node 抛 "Connection header is invalid" 或者把上游连接错误地复用。
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (lower === 'connection' || lower === 'keep-alive' || lower === 'upgrade' || lower === 'transfer-encoding') {
        continue;
      }
      headers[key] = value;
    }
    const remote = req.socket.remoteAddress ?? '';
    headers['x-forwarded-for'] = req.headers['x-forwarded-for']
      ? `${String(req.headers['x-forwarded-for'])}, ${remote}`
      : remote;
    headers['x-forwarded-proto'] = 'http';
    headers['x-real-ip'] = remote;

    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );

    upstream.on('error', (error) => {
      // worker 可能刚好在这一刻退出了。不要把它变成未捕获异常，
      // 回 502 并带上是哪个内部端口 —— 这条信息对排查很关键。
      logger.warn('代理到 worker 失败', { targetPort, err: error });
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            code: 502,
            msg: `上游 worker(内部端口 ${targetPort}) 不可用，请稍后重试`,
            data: null,
            requestId: '-',
          })
        );
      } else {
        res.destroy();
      }
    });

    // 请求体流式转发（不缓冲），大 body 也不会把主进程内存顶爆
    req.pipe(upstream);
  });

  proxy.on('error', (error) => {
    logger.error('反向代理监听失败', { port, host, err: error });
    // 代理起不来等于整个服务不可用，明确退出让编排系统重启
    process.exit(1);
  });

  proxy.listen(port, host, () => {
    logger.info('主进程反向代理已就绪', { listen: `${host}:${port}`, mode: 'proxy（轮询转发到各 worker）' });
  });
  return proxy;
}

// ==================== worker 生命周期 ====================

function spawnWorker(index: number, mode: PortSharing): void {
  const worker = cluster.fork({
    // 注意：cluster.fork 的 env 是**追加**到 process.env 上的
    MP_WORKER_INDEX: String(index),
    MP_WORKER_ID: String(index),
    MP_ACTIVE_PORT_SHARING: mode,
    // 每个 worker 不再自己确定策略，统一由主进程下发
    MP_PORT_SHARING_RESOLVED: '1',
  });

  const state: WorkerState = workers.get(index) ?? {
    index,
    consecutiveCrashes: 0,
    startedAt: Date.now(),
    crashTimes: [],
    port: null,
    ready: false,
    restartTimer: null,
  };
  state.startedAt = Date.now();
  state.port = null;
  state.ready = false;
  workers.set(index, state);

  worker.on('message', (message: unknown) => {
    const msg = message as { type?: string; port?: number; pid?: number } | null;
    if (msg?.type === 'ready') {
      state.ready = true;
      state.port = typeof msg.port === 'number' ? msg.port : null;
      logger.info('worker 就绪', {
        workerIndex: index,
        pid: worker.process.pid ?? msg.pid ?? null,
        internalPort: state.port,
      });
    }
  });

  worker.on('exit', (code, signal) => {
    const aliveMs = Date.now() - state.startedAt;
    state.ready = false;
    state.port = null;

    // 主进程正在退出时不要再重启（否则会把退出流程拖住）
    if (stopping) return;

    logger.warn('worker 退出', { workerIndex: index, pid: worker.process.pid ?? null, code, signal, aliveMs });

    // 存活够久说明它"曾经健康"（可能是一个请求把它搞挂了），重置退避
    if (aliveMs >= HEALTHY_ALIVE_MS) {
      state.consecutiveCrashes = 0;
      state.crashTimes = [];
    }

    state.consecutiveCrashes += 1;
    const now = Date.now();
    state.crashTimes = state.crashTimes.filter((t) => now - t < CRASH_WINDOW_MS);
    state.crashTimes.push(now);

    // ── 崩溃循环检测 ──
    // 没有这一层的话，一个"启动就崩"的 worker（例如配置错误、端口被占）
    // 会以退避上限 30 秒的节奏永远重启下去：日志被刷满、CPU 白烧，
    // 而且部署者看到的是"服务一直在重启"而不是一条明确的失败原因。
    if (state.crashTimes.length > MAX_CRASHES_IN_WINDOW) {
      logger.error(
        `worker 在 ${CRASH_WINDOW_MS / 1000} 秒内崩溃 ${state.crashTimes.length} 次，判定为崩溃循环，停止重启并退出主进程`,
        { workerIndex: index, hint: '请查看上面的 worker 错误日志定位根因（常见：配置缺失、端口被占、迁移未执行）' }
      );
      void shutdownAll('检测到崩溃循环', 1);
      return;
    }

    const delay = Math.min(RESTART_BASE_DELAY_MS * 2 ** (state.consecutiveCrashes - 1), RESTART_MAX_DELAY_MS);
    logger.info('将在退避后重启 worker', {
      workerIndex: index,
      delayMs: delay,
      consecutiveCrashes: state.consecutiveCrashes,
    });

    state.restartTimer = setTimeout(() => {
      state.restartTimer = null;
      if (!stopping) spawnWorker(index, mode);
    }, delay);
    // 让退出流程不被这个定时器拖住
    state.restartTimer.unref();
  });
}

let stopping = false;
let proxyServer: http.Server | null = null;

/**
 * 关闭全部 worker 并退出。
 *
 * 流程：先让 worker 优雅关闭（发 shutdown 消息），等它们自己退；
 * 超时还没退就 SIGKILL。**不能**一上来就 kill ——
 * 那会把正在处理的请求（尤其是支付回调）打断在半路。
 */
async function shutdownAll(reason: string, exitCode = 0): Promise<void> {
  if (stopping) return;
  stopping = true;

  logger.info('主进程开始关闭全部 worker', { reason, workerCount: workers.size });

  for (const state of workers.values()) {
    if (state.restartTimer) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
  }

  // 先停止接收新连接（proxy 模式）
  if (proxyServer) {
    await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
    proxyServer = null;
  }

  const alive = Object.values(cluster.workers ?? {}).filter((w): w is NonNullable<typeof w> => Boolean(w));
  for (const worker of alive) {
    worker.send({ type: 'shutdown' });
  }

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const remaining = Object.values(cluster.workers ?? {}).filter((w) => w && !w.isDead());
    if (remaining.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  const stubborn = Object.values(cluster.workers ?? {}).filter((w): w is NonNullable<typeof w> => Boolean(w) && !w!.isDead());
  if (stubborn.length > 0) {
    logger.warn('有 worker 未在超时内退出，强制终止', { count: stubborn.length });
    for (const worker of stubborn) worker.kill('SIGKILL');
  }

  logger.info('主进程退出', { reason, exitCode });
  process.exit(exitCode);
}

// ==================== 启动 ====================

async function main(): Promise<void> {
  /**
   * ⚠️ 这个判断是整个 cluster 实现里**最容易漏、漏了必崩**的一步。
   *
   * `cluster.fork()` 不是"调用一个新函数"，而是**把当前入口文件在新进程里重新执行一遍**
   * （cluster 的 fork 语义就是 `child_process.fork(process.argv[1])`）。
   * 也就是说 `dist/index.js` 在 worker 进程里也会从头跑一遍 main()。
   * 如果不区分角色，worker 会以为自己是主进程：再去起一遍反向代理（端口冲突）、
   * 再调 `cluster.fork()` —— 而 **worker 里 `cluster.fork` 是 undefined**，
   * 于是每个 worker 都在启动阶段崩掉，主进程陷入崩溃重启循环。
   *
   * 实测踩过：日志表现为 worker 打印"主进程启动"后立刻
   * `TypeError: cluster.fork is not a function`，然后退避重启（300ms→600ms→…）。
   */
  if (cluster.isWorker) {
    const mode = (process.env.MP_ACTIVE_PORT_SHARING ?? 'reuseport') as PortSharing;
    await runStandalone(mode);
    return;
  }

  // 配置不对就不要起：宁可启动失败，也不要带着坏配置假装健康地跑
  assertRequiredConfig();

  const { mode, reason } = await resolvePortSharing();

  // 把"实际用的策略"写进环境变量，worker 与 /health 都读它。
  // 这样一来 /health 报的就是**真实生效**的形态，而不是配置里写的期望值。
  process.env.MP_ACTIVE_PORT_SHARING = mode;

  logger.info('主进程启动', {
    pid: process.pid,
    node: process.version,
    cpuCount: cpus().length,
    concurrency: env.concurrency,
    portSharing: mode,
    reason,
    config: describeConfig(),
  });

  /**
   * WEB_CONCURRENCY=1 → **完全绕开 cluster**，直接在主进程里跑服务。
   * 为什么要特判而不是"fork 1 个 worker"：
   *   单进程场景（本地调试、小内存机器）下，多一层 IPC 与信号转发没有收益，
   *   却会让断点调试、错误堆栈都多一层间接。
   *   而且 proxy 模式下 1 个 worker 还要白白多一次转发。
   */
  if (env.concurrency === 1) {
    logger.info('WEB_CONCURRENCY=1，以单进程模式运行（不使用 cluster）');
    process.env.MP_ACTIVE_PORT_SHARING = 'single';
    await runStandalone('single');
    return;
  }

  if (mode === 'proxy') {
    // 先起代理再 fork worker：否则 worker 就绪后、代理还没监听，
    // 那段时间的请求会连接被拒（而不是拿到可读的 503）
    proxyServer = startProxy(env.port, env.host);
    logger.warn(
      '当前使用 proxy 模式：请求由主进程轮询转发到各 worker。' +
        '要使用内核级 SO_REUSEPORT（无转发、吞吐更高），请部署到 Linux/macOS，' +
        '或显式设置 MP_PORT_SHARING=reuseport 并确认平台支持。',
      { publicPort: env.port }
    );
  }

  for (let i = 0; i < env.concurrency; i++) spawnWorker(i, mode);

  logger.info(`已 fork ${env.concurrency} 个 worker`, { mode, publicPort: env.port });
}

// ── 信号转发：容器编排（docker stop / k8s）发的是 SIGTERM，
//    主进程收到后要转成"让 worker 优雅关闭"，而不是自己直接死掉 ——
//    直接死掉会把 worker 变成孤儿进程，端口一直占着，重启时 EADDRINUSE。
process.on('SIGTERM', () => void shutdownAll('收到 SIGTERM'));
process.on('SIGINT', () => void shutdownAll('收到 SIGINT'));

process.on('uncaughtException', (error) => {
  logger.error('主进程未捕获异常', { err: error });
  void shutdownAll('主进程未捕获异常', 1);
});
process.on('unhandledRejection', (reason) => {
  logger.error('主进程未处理的 Promise 拒绝', { reason });
  void shutdownAll('主进程未处理的 Promise 拒绝', 1);
});

main().catch((e: unknown) => {
  // 启动失败必须是**非 0 退出码** + 明确原因。
  // 这里最可能的错误来自 assertRequiredConfig()：把它的多行提示原样打出来。
  logger.error('主进程启动失败', { err: e });
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
