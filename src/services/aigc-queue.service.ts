import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Command } from 'ioredis';
import { env } from '../config/env.js';
import { getRedis } from '../db/redis.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export const AI_ANSWER_TIMEOUT_MS = 195_000;
const LEASE_MS = AI_ANSWER_TIMEOUT_MS + 15_000;
const POLL_INTERVAL_MS = 150;
const REDIS_COMMAND_TIMEOUT_MS = 500;
const KEYS = ['mp:aigc:{answer}:waiting', 'mp:aigc:{answer}:active'] as const;

// 等待集合按入队时间排序。分数同时是过期时间，使用 Redis 时钟让各 worker 口径一致。
const ADMIT_SCRIPT = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000000 + tonumber(time[2])
local ticket = ARGV[1]
local waitMs = tonumber(ARGV[5])
local leaseMs = tonumber(ARGV[6])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)

if redis.call('ZSCORE', KEYS[2], ticket) then return 1 end
if ARGV[2] == 'join' and not redis.call('ZSCORE', KEYS[1], ticket) then
  if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[4]) then return -1 end
  local deadline = now + waitMs * 1000
  local tail = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
  if tail[2] then deadline = math.max(deadline, tonumber(tail[2]) + 1) end
  redis.call('ZADD', KEYS[1], deadline, ticket)
  redis.call('PEXPIRE', KEYS[1], waitMs + 1000)
end

local rank = redis.call('ZRANK', KEYS[1], ticket)
if not rank then return -2 end
if rank == 0 and redis.call('ZCARD', KEYS[2]) < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[2], now + leaseMs * 1000, ticket)
  redis.call('PEXPIRE', KEYS[2], leaseMs)
  redis.call('ZREM', KEYS[1], ticket)
  return 1
end
return 0
`;

const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
return redis.call('ZREM', KEYS[2], ARGV[1])
`;

async function evalQueue(script: string, args: Array<string | number>): Promise<number> {
  const command = new Command('eval', [script, KEYS.length, ...KEYS, ...args]);
  command.setTimeout(REDIS_COMMAND_TIMEOUT_MS);
  return Number(await getRedis().sendCommand(command));
}

/** 跨 worker 排队，返回可安全重复调用的释放函数。Redis 中只保存随机票号。 */
export async function acquireAiAnswerSlot(signal: AbortSignal): Promise<() => Promise<void>> {
  signal.throwIfAborted();
  const { maxConcurrent, maxWaiting, waitTimeoutMs } = env.aigcQueue;
  const ticket = randomUUID();
  const deadline = performance.now() + waitTimeoutMs;
  let releasePromise: Promise<void> | undefined;
  const release = (): Promise<void> => {
    releasePromise ??= evalQueue(RELEASE_SCRIPT, [ticket]).then(() => undefined).catch((error: unknown) => {
      logger.warn('AI 排队名额未能立即释放，将自动过期', {
        reason: error instanceof Error ? error.message : String(error),
      });
    });
    return releasePromise;
  };

  try {
    let mode = 'join';
    while (true) {
      let outcome: number;
      try {
        outcome = await evalQueue(ADMIT_SCRIPT, [ticket, mode, maxConcurrent, maxWaiting, waitTimeoutMs, LEASE_MS]);
      } catch {
        throw AppError.rateLimitUnavailable('学习助手排队服务暂不可用，请稍后重试');
      }
      signal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (outcome === 1 && remaining > 0) return release;
      if (outcome === -1) throw AppError.tooManyRequests('学习助手排队已满，请稍后重试', 2);
      if (outcome === -2 || remaining <= 0) throw AppError.tooManyRequests('学习助手等待超时，请稍后重试', 2);
      mode = 'poll';
      await sleep(Math.min(POLL_INTERVAL_MS, remaining), undefined, { signal });
    }
  } catch (error) {
    await release();
    throw error;
  }
}
