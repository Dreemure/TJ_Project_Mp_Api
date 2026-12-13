/**
 * 委托令牌缓存（多副本共享 + 本地热缓存）。
 *
 * 结构是"两层缓存"：
 *   1. **本地 Map**：命中时零网络往返，高频调用不会给 Redis 添压力；
 *   2. **Redis**：键带 `mp:gw:token:` 前缀和 TTL，多个 worker / 多个 Pod 共用
 *      同一份有效令牌，避免每个副本各自签名。
 *
 * TTL 不是简单等于 token 的 exp，而是 `exp - now - skew`：
 * 剩余寿命不足 skew（默认 30s）的令牌会被视为未命中并提前重签，
 * 这样 Redis 里不会留下"取出来就已经快过期"的条目。
 *
 * ⚠️ 键里包含 `scope`（当前是 DPoP 公钥指纹 jkt）：
 * 令牌的 `cnf.jkt` 绑定了签名进程的 DPoP 公钥，不同 jkt 的令牌不能混用。
 * 多副本配置同一把 DPoP 私钥时 jkt 相同，缓存才真正跨副本复用；
 * 单机临时密钥时各副本各用各的命名空间，至少不会互相串用导致 401。
 *
 * 单飞（in-flight）只在**本进程**内生效：它挡的是同一进程里的并发签名风暴。
 * 跨副本的惊群没有加分布式锁 —— 最坏情况是 N 个副本各签一次，
 * 令牌 TTL 只有几分钟，收益不值得引入锁的超时/续期复杂度。
 */
import type { CoordinationStore } from '../db/coordination.js';
import { logger } from '../utils/logger.js';

export const TOKEN_CACHE_PREFIX = 'mp:gw:token:';

/** 剩余寿命低于该值即提前刷新（秒），与令牌服务原来的常量保持一致 */
export const DEFAULT_REFRESH_SKEW_SECONDS = 30;

export interface DelegationToken {
  token: string;
  /** JWT 的 exp（epoch 秒） */
  expiresAt: number;
}

export type DelegationTokenSigner = (userId: string, nowSeconds: number) => DelegationToken;

export interface TokenCacheStats {
  cachedUsers: number;
  inFlight: number;
  signed: number;
  distributed: boolean;
}

function isFresh(entry: DelegationToken, now: number, skewSeconds: number): boolean {
  return Number.isFinite(entry.expiresAt) && entry.expiresAt - now > skewSeconds;
}

function parseEntry(raw: string | null): DelegationToken | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown } | null;
    if (!parsed || typeof parsed.token !== 'string' || parsed.token === '') return null;
    if (typeof parsed.expiresAt !== 'number' || !Number.isFinite(parsed.expiresAt)) return null;
    return { token: parsed.token, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

/** 缓存键：前缀 + jkt scope + userId。userId 已由调用方校验为纯数字。 */
export function tokenCacheKey(scope: string, userId: string): string {
  return `${TOKEN_CACHE_PREFIX}${scope}:${userId}`;
}

export class DelegationTokenCache {
  private readonly local = new Map<string, DelegationToken>();
  private readonly inFlight = new Map<string, Promise<DelegationToken>>();
  private signed = 0;

  constructor(
    private readonly store: CoordinationStore,
    private readonly scope: string,
    private readonly signer: DelegationTokenSigner,
    private readonly skewSeconds: number = DEFAULT_REFRESH_SKEW_SECONDS,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private keyOf(userId: string): string {
    return tokenCacheKey(this.scope, userId);
  }

  private localFresh(userId: string, now: number): DelegationToken | null {
    const cached = this.local.get(userId);
    if (!cached) return null;
    if (isFresh(cached, now, this.skewSeconds)) return cached;
    this.local.delete(userId);
    return null;
  }

  private async readRemote(userId: string, now: number): Promise<DelegationToken | null> {
    const key = this.keyOf(userId);
    let raw: string | null;
    try {
      raw = await this.store.get(key);
    } catch (e) {
      // 共享存储本身是可降级的（ResilientCoordinationStore 已兜底），
      // 这里再兜一层是为了测试替身/未来换实现时不让缓存故障打断业务请求。
      logger.debug('委托令牌缓存读取失败，按未命中处理', {
        reason: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
    const entry = parseEntry(raw);
    if (!entry) return null;
    if (!isFresh(entry, now, this.skewSeconds)) {
      // 脏/过期数据不阻塞本次请求；下一次写入会覆盖它
      return null;
    }
    this.local.set(userId, entry);
    return entry;
  }

  private async writeRemote(userId: string, entry: DelegationToken, now: number): Promise<void> {
    const ttl = Math.max(1, Math.ceil(entry.expiresAt - now - this.skewSeconds));
    try {
      await this.store.set(this.keyOf(userId), JSON.stringify(entry), ttl);
    } catch (e) {
      // 写不进共享缓存只影响"别的副本能否复用"，本进程仍可返回刚签的令牌
      logger.debug('委托令牌缓存写入失败，本进程继续使用本地缓存', {
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 单飞签发。force=true 跳过缓存检查（401 刷新场景），但没有进行中的任务才重签。
   */
  private issue(userId: string, force: boolean): Promise<DelegationToken> {
    const pending = this.inFlight.get(userId);
    if (pending) return pending;

    const task = (async (): Promise<DelegationToken> => {
      const now = this.now();
      if (force) {
        this.local.delete(userId);
        try {
          await this.store.del(this.keyOf(userId));
        } catch (e) {
          logger.debug('委托令牌缓存删除失败（401 强制刷新继续）', {
            reason: e instanceof Error ? e.message : String(e),
          });
        }
      } else {
        // 加锁前可能已有别的副本写入：再查一次，避免重复签名
        const remote = await this.readRemote(userId, now);
        if (remote) return remote;
      }

      const entry = this.signer(userId, now);
      this.signed += 1;
      this.local.set(userId, entry);
      await this.writeRemote(userId, entry, now);
      return entry;
    })();

    this.inFlight.set(userId, task);
    const clear = (): void => {
      if (this.inFlight.get(userId) === task) this.inFlight.delete(userId);
    };
    task.then(clear, clear);
    return task;
  }

  /** 取令牌：本地 → 共享缓存 → 单飞签发。 */
  async get(userId: string): Promise<DelegationToken> {
    const now = this.now();
    const local = this.localFresh(userId, now);
    if (local) return local;

    // 缓存未命中时才访问 Redis；本地命中走零网络路径
    const remote = await this.readRemote(userId, now);
    if (remote) return remote;

    return this.issue(userId, false);
  }

  /** 401 后强制刷新；同一用户的并发 401 复用同一次签名。 */
  async refresh(userId: string): Promise<DelegationToken> {
    return this.issue(userId, true);
  }

  /** 诊断/冒烟用：本地缓存规模、在途签名数与累计签名次数。 */
  stats(): TokenCacheStats {
    return {
      cachedUsers: this.local.size,
      inFlight: this.inFlight.size,
      signed: this.signed,
      distributed: this.store.mode === 'redis',
    };
  }

  /**
   * 只清理**本进程**的缓存与在途状态。
   * 共享缓存里的条目会按自身 TTL 过期；刻意不做 `SCAN`/`KEYS` 全量删除，
   * 那在生产 Redis 上是阻塞操作，且一次误调用可能清掉所有用户的令牌。
   */
  clear(): void {
    this.local.clear();
    this.inFlight.clear();
    this.signed = 0;
  }
}
