/**
 * 极简结构化日志。
 *
 * 为什么不用 pino / winston：
 *   这个服务的日志需求只有"带级别 + 带 worker 标识 + 带 requestId 的 JSON 行"，
 *   引一个日志框架会带来 worker 间传输、序列化器配置等额外复杂度。
 *   20 行原生实现就够，而且**没有额外依赖**。
 *
 * ⚠️ cluster 下每个 worker 都往同一个 stdout 写。Node 对单次 `process.stdout.write`
 * 是原子的（小于 PIPE_BUF 时不会交错），所以用 `write(一行JSON + \n)` 一次性输出，
 * 不要用多次 console.log 拼一行 —— 那会在高并发下把两行日志切成碎片。
 */
import { env } from '../config/env.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

const threshold = LEVELS[env.logLevel] ?? LEVELS.info;

/** 进程标识：cluster 下用它区分是哪个 worker 打的日志，排查时是关键信息 */
const processTag = `${process.pid}${process.env.MP_WORKER_INDEX ? `#w${process.env.MP_WORKER_INDEX}` : ''}`;

type Fields = Record<string, unknown>;

function write(level: LogLevel, msg: string, fields?: Fields): void {
  if (LEVELS[level] < threshold) return;

  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    pid: processTag,
    msg,
  };
  if (fields) {
    for (const [k, v] of Object.entries(fields)) {
      // Error 默认 JSON.stringify 成 {}（它的字段不可枚举），必须显式摊开，
      // 否则日志里只剩 "err": {} —— 等于没有堆栈。
      record[k] =
        v instanceof Error ? { name: v.name, message: v.message, code: (v as { code?: string }).code, stack: v.stack } : v;
    }
  }

  let line: string;
  try {
    line = JSON.stringify(record);
  } catch {
    // 循环引用等序列化失败不能把日志本身搞崩
    line = JSON.stringify({ ts: record.ts, level, pid: processTag, msg, note: '日志序列化失败' });
  }
  process.stdout.write(line + '\n');
}

export const logger = {
  debug: (msg: string, fields?: Fields) => write('debug', msg, fields),
  info: (msg: string, fields?: Fields) => write('info', msg, fields),
  warn: (msg: string, fields?: Fields) => write('warn', msg, fields),
  error: (msg: string, fields?: Fields) => write('error', msg, fields),
  /** 给子日志器加固定字段（例如每个请求的 requestId），避免每行都手写 */
  child(base: Fields) {
    return {
      debug: (msg: string, fields?: Fields) => write('debug', msg, { ...base, ...fields }),
      info: (msg: string, fields?: Fields) => write('info', msg, { ...base, ...fields }),
      warn: (msg: string, fields?: Fields) => write('warn', msg, { ...base, ...fields }),
      error: (msg: string, fields?: Fields) => write('error', msg, { ...base, ...fields }),
    };
  },
};

export type Logger = typeof logger;
