/**
 * 数据库返回值 → JS 值的转换助手。
 *
 * 这些函数看起来琐碎，但每一个都对应一个真实的类型坑。集中在这里，
 * 是为了让"这个字段到底该怎么取"只有一个答案，避免每个 service 各写一套判断。
 */

/**
 * `bit(1)` → boolean。
 *
 * ⚠️ mysql2 把 `bit(1)` 取成 **Buffer**（`<Buffer 01>`）而不是 boolean 或 number。
 * `if (row.finished)` 这种写法恒为 true（Buffer 对象总是真值），
 * 于是"未完成"的课时也被算成已完成 —— 这个 bug 不会报错，只会让进度永远 100%。
 * `learning_record.finished` / `note.is_private` 都是 bit(1)。
 */
export function toBool(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (Buffer.isBuffer(value)) return value.length > 0 && value[0] !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'string') return value !== '' && value !== '0' && value.toLowerCase() !== 'false';
  return Boolean(value);
}

/**
 * 任意数值型列 → number。
 *
 * ⚠️ 两个坑：
 *   1. `BIGINT`/`DECIMAL` 在 mysql2 里配了 `bigNumberStrings` 后是**字符串**；
 *   2. `course.media_duration` 是 `int(10) unsigned zerofill` ——
 *      ZEROFILL 会让 MySQL 把它按**补零后的字符串**返回，例如 `"0000002904"`。
 *      直接当数字用会得到 NaN 或字符串拼接。`Number("0000002904")` 才是对的。
 */
export function toNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'bigint') return Number(value);
  const parsed = Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 任意列 → string；null/undefined 变成 null（而不是字面量 "null"） */
export function toStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * id 型列 → 字符串。
 * BIGINT 一律以字符串对外暴露：19 位雪花 id 超过 2^53，
 * 序列化成 JSON number 后前端 `Number()` 会丢精度，
 * 表现为"详情页查不到刚下单的订单"。前端按字符串比较即可。
 */
export function toId(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return String(value);
  return String(value);
}

/** 可空 id：空值返回 null，避免前端把 "" 当成一个合法 id 去请求 */
export function toIdOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = toId(value);
  return str === '' ? null : str;
}

/** `datetime`/`date` 列 → ISO 风格字符串。连接层已开 dateStrings，这里只做空值归一 */
export function toDateString(value: unknown): string | null {
  const str = toStr(value);
  return str === '' ? null : str;
}

/** 把 1970 风格的 0/'0'/null 时间统一成 null（有些历史数据用 0 表示"无"） */
export function toDateStringOrNull(value: unknown): string | null {
  const str = toStr(value);
  if (!str || str === '0' || str.startsWith('0000-00-00')) return null;
  return str;
}

/** JSON 列：mysql2 会自动 parse；但空串/非法内容要兜住，不能让它抛出去 */
export function parseJsonColumn<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value as T;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return fallback;
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}
