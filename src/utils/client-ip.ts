/**
 * 真实客户端 IP 的判定 —— 限流按 IP 计数的**前置条件**。
 *
 * 这个文件存在的唯一理由：拿到一个**攻击者改不动**的 IP。
 * 如果这里判错，限流就是一个装饰品 —— 攻击者每次请求换一个
 * `X-Forwarded-For` 就能把"每 IP 10 次/分钟"变成"每次请求都是第 1 次"。
 *
 * ── 两条实测结论（都踩过，别凭印象改）──
 *
 * 1. **`server.requestIP()` 在本项目不可用。**
 *    `@elysia/node` 1.4.6 的 `requestIP()` 直接抛
 *    `This adapter doesn't support Bun requestIP method`；
 *    探测时 `server` 在 handler 上下文里也是 `null`。
 *    能用的是适配器挂在 Request 上的运行时信息：
 *    `request.runtime.node.req.socket.remoteAddress`（实测返回 `127.0.0.1`）。
 *    这属于适配器内部结构，所以用 try/catch 包住并给出降级值 ——
 *    适配器将来改了形状，应该是"限流退化成共享桶 + 一条 warn"，
 *    而不是每个请求 500。
 *
 * 2. **`X-Forwarded-For` 只有在"自己人写的"时候才可信。**
 *    · `proxy` 形态（Windows 上的默认形态，见 src/index.ts）：主进程转发时
 *      **追加**了真实 socket 地址（`src/index.ts` 的 startProxy），
 *      所以**最后一段**是我们自己写的，可信；
 *    · `single` / `reuseport` 形态：没有这一层，客户端可以随便伪造 XFF。
 *      这时信任它 = 把限流交给攻击者，所以**必须**退回 socket 地址。
 *    判据不是"有没有 XFF 头"，而是"我们是否真的在代理后面"，
 *    由 `MP_ACTIVE_PORT_SHARING`（主进程下发的**实际生效值**）决定：
 *      - auto：仅 proxy 形态信任 XFF；
 *      - true / false：部署者显式声明（例如 reuseport + 前面挂 Nginx）。
 *
 * 取"最后一段"而不是"第一段"的原因：每一跳都是**追加**（Nginx 的
 * `$proxy_add_x_forwarded_for`、我们主进程的拼接都是追加），
 * 所以最后一段永远是"最近一跳看到的对端地址" —— 客户端伪造的值会被挤到前面去。
 */
import { env } from '../config/env.js';

/** 拿不到真实 IP 时的兜底 subject。所有这类请求共用同一个桶（见下方说明） */
export const UNKNOWN_IP = 'unknown';

/**
 * 是否信任代理头。
 *
 * `auto` 之所以绑 `MP_ACTIVE_PORT_SHARING` 而不是 `NODE_ENV`：
 * 前者是主进程实测后下发的**实际形态**，后者只说明"是不是生产环境"，
 * 两者没有任何关系。生产环境完全可能跑单进程（小内存机器）。
 */
function trustProxyHeaders(): boolean {
  const mode = env.ratelimit.trustProxy;
  if (mode !== 'auto') return mode;
  return process.env.MP_ACTIVE_PORT_SHARING === 'proxy';
}

/** `::ffff:127.0.0.1` → `127.0.0.1`；同一个客户端在两种表示下必须落进同一个桶 */
function normalize(ip: string): string {
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  return mapped?.[1] ?? trimmed;
}

function looksLikeIp(value: string): boolean {
  if (value === '') return false;
  // 不追求完整的 IP 语法校验，只排除明显不是地址的东西（否则会造出无边界的 Redis 键）
  return /^[0-9a-fA-F.:]{3,45}$/.test(value);
}

/** 从 X-Forwarded-For / X-Real-IP 里取"最后一跳看到的对端地址" */
function fromProxyHeaders(request: Request): string | null {
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const parts = xff.split(',').map((p) => normalize(p));
    for (let i = parts.length - 1; i >= 0; i--) {
      const candidate = parts[i] ?? '';
      if (looksLikeIp(candidate)) return candidate;
    }
  }
  const realIp = request.headers.get('x-real-ip');
  if (realIp && looksLikeIp(normalize(realIp))) return normalize(realIp);
  return null;
}

/** 从适配器内部结构里取 TCP 对端地址（见文件头第 1 条） */
function fromSocket(request: Request): string | null {
  try {
    const runtime = (request as { runtime?: { node?: { req?: { socket?: { remoteAddress?: unknown } } } } }).runtime;
    const address = runtime?.node?.req?.socket?.remoteAddress;
    if (typeof address === 'string' && looksLikeIp(normalize(address))) return normalize(address);
  } catch {
    /* 适配器结构变了：走 unknown 兜底，而不是让请求 500 */
  }
  return null;
}

/**
 * 解析出用于计数的客户端标识。
 *
 * @returns 形如 `203.0.113.9` 的地址，或 `unknown`
 */
export function clientIpOf(request: Request): string {
  if (trustProxyHeaders()) {
    const proxied = fromProxyHeaders(request);
    if (proxied) return proxied;
  }
  return fromSocket(request) ?? UNKNOWN_IP;
}

/**
 * 当前是否处于"只能拿到 `unknown`"的降级形态 —— 供启动日志与 /health 如实汇报。
 *
 * ⚠️ 为什么降级形态要如实说出来：那时**所有**拿不到 socket 地址的请求会共用一个桶，
 * 阈值不再是"每 IP"而是"全局"。不写出来的话，运维看到 429 会去怀疑某个用户，
 * 而真实原因可能是配置形态不对。
 */
export function describeIpResolution(): string {
  const trusted = trustProxyHeaders();
  const mode = process.env.MP_ACTIVE_PORT_SHARING ?? env.portSharing;
  if (trusted) return `X-Forwarded-For（最后一跳，已信任：形态=${mode}）`;
  return `socket.remoteAddress（未信任代理头：形态=${mode}）`;
}
