/**
 * 雪花 ID 生成器。
 *
 * 为什么必须自己生成 id：核对了 `db/schema.sql`，`tj_trade.order`、`order_detail`、
 * `tj_pay.pay_order`(pay_order_no 业务号)、`tj_user.user` 等表的 `id` 都是
 * `bigint NOT NULL` 且 **没有 AUTO_INCREMENT** —— 也就是说 id 由应用侧分配
 * （Java 侧走 MyBatis-Plus 的 ASSIGN_ID，同样是雪花）。走自增会在跨端写入时撞车。
 *
 * 结构（63 bit，最高位留给正数）：
 *   41 bit 毫秒时间戳（可用约 69 年）
 *    5 bit 数据中心
 *    5 bit 机器/worker
 *   12 bit 序列号（同一毫秒内最多 4096 个）
 *
 * ⚠️ **cluster 下必须保证每个 worker 的 (datacenter, worker) 组合不同**，
 * 否则两个进程在同一毫秒生成同一个 id，插入时才会撞主键 ——
 * 而且这种 bug 只在并发高的时候偶发，极难复现。所以：
 *   - 主进程 fork 时通过环境变量 `MP_WORKER_ID` 下发 worker 序号（0..N-1）；
 *   - 单进程模式回退到 `pid % 32`，配合 `MP_DATACENTER_ID` 区分不同部署。
 *
 * ⚠️ 返回**字符串**而不是 number：雪花 id 是 19 位十进制，超过
 * `Number.MAX_SAFE_INTEGER`(2^53≈9e15)。转成 number 会静默丢精度，
 * 表现为"插入成功但查不到"。数据库 BIGINT 列也应按字符串绑定。
 */

const EPOCH = 1704067200000; // 2024-01-01T00:00:00Z，缩短时间戳位数，延长可用年限
const WORKER_BITS = 5n;
const DATACENTER_BITS = 5n;
const SEQUENCE_BITS = 12n;
const MAX_WORKER = (1n << WORKER_BITS) - 1n;
const MAX_DATACENTER = (1n << DATACENTER_BITS) - 1n;
const MAX_SEQUENCE = (1n << SEQUENCE_BITS) - 1n;
const WORKER_SHIFT = SEQUENCE_BITS;
const DATACENTER_SHIFT = SEQUENCE_BITS + WORKER_BITS;
const TIMESTAMP_SHIFT = SEQUENCE_BITS + WORKER_BITS + DATACENTER_BITS;

function resolveWorkerId(): bigint {
  const fromEnv = process.env.MP_WORKER_ID;
  if (fromEnv !== undefined && fromEnv !== '') {
    const parsed = Number(fromEnv);
    if (Number.isInteger(parsed) && parsed >= 0) {
      return BigInt(parsed) & MAX_WORKER;
    }
  }
  // 单进程模式：用 pid 散列。同一台机器上不同进程 pid 不同，5 bit 足够（最多 32 个进程不撞）
  return BigInt(process.pid % 32) & MAX_WORKER;
}

function resolveDatacenterId(): bigint {
  const parsed = Number(process.env.MP_DATACENTER_ID ?? '1');
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 31) {
    throw new Error('MP_DATACENTER_ID 必须是 0~31 的整数');
  }
  return BigInt(parsed) & MAX_DATACENTER;
}

const workerId = resolveWorkerId();
const datacenterId = resolveDatacenterId();
let lastTimestamp = -1n;
let sequence = 0n;

/**
 * 生成下一个 id（十进制字符串）。
 *
 * 时钟回拨的处理：**等待**而不是抛错或直接用旧时间戳。
 * 用旧时间戳会生成重复 id；抛错会让整个请求失败，而回拨通常只有几毫秒
 * （NTP 校时）。这里最多自旋等待 5ms，超过就抛错让上层重启进程 ——
 * 大幅回拨说明机器时钟出了严重问题，继续发号会污染数据。
 */
export function nextId(): string {
  let now = BigInt(Date.now() - EPOCH);

  if (now < lastTimestamp) {
    const drift = lastTimestamp - now;
    if (drift > 5n) {
      throw new Error(
        `检测到时钟回拨 ${drift}ms，为避免生成重复 id 已拒绝发号；请检查服务器时间同步（NTP）`
      );
    }
    while (now < lastTimestamp) now = BigInt(Date.now() - EPOCH);
  }

  if (now === lastTimestamp) {
    sequence = (sequence + 1n) & MAX_SEQUENCE;
    if (sequence === 0n) {
      // 同一毫秒内序列号用尽：自旋到下一毫秒
      while (BigInt(Date.now() - EPOCH) <= lastTimestamp) {
        /* busy wait，最长 1ms */
      }
      now = BigInt(Date.now() - EPOCH);
    }
  } else {
    // 换到新的毫秒，序列号从 0 开始。
    // 不从随机数开始：随机化会让"同一毫秒内 id 递增"这个有用性质消失，
    // 而 5bit worker 已经能区分进程，不需要靠随机起点避免冲突。
    sequence = 0n;
  }

  lastTimestamp = now;
  const id = (now << TIMESTAMP_SHIFT) | (datacenterId << DATACENTER_SHIFT) | (workerId << WORKER_SHIFT) | sequence;
  return id.toString();
}

/** 便于排查：当前进程使用的 (datacenter, worker)，写进启动日志 */
export function snowflakeIdentity(): { datacenterId: string; workerId: string; pid: number } {
  return { datacenterId: datacenterId.toString(), workerId: workerId.toString(), pid: process.pid };
}
