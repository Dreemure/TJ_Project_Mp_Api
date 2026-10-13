/**
 * 日志脱敏：把凭据与个人信息从"要写进日志的字符串"里抹掉。
 *
 * <h3>为什么需要单独一个模块</h3>
 * 这个服务有两类东西**绝对不能**进日志：
 *
 * 1. **凭据** —— 微信的 `secret` / `access_token` 是拼在 **URL 查询串**里发出去的
 *    （见 `wechat.service.ts` 的 code2session 与 cgi-bin/token）。
 *    而 `utils/http.ts` 会把 `url` 整个写进日志，其中 `logger.error` 那条
 *    **任何日志级别都会输出**。所以只要微信配了凭据，**任何一次网络抖动**
 *    都会把 secret 落进日志文件。
 * 2. **个人信息** —— `openid` 与手机号。`routes/auth.ts` 的注释里明确写着
 *    "日志里只留账号 id …不打 code / openid"，但代码里有几处没做到。
 *    文档与代码不一致本身就是缺陷，所以这里统一提供工具、把那句话变成真的。
 *
 * <h3>脱敏口径</h3>
 * 一律**保留首尾少量字符**（便于和真实数据对账，例如"这两条日志说的是同一个
 * openid 吗"），中间用 `***` 代替。不要把整段替换成固定字符串 ——
 * 那样日志就失去了排查价值。
 */

/** 查询串里"值必须抹掉"的参数名（大小写不敏感） */
const SENSITIVE_QUERY_KEYS = new Set([
  'secret',
  'access_token',
  'refresh_token',
  'session_key',
  'js_code',
  'code',
  'appsecret',
  'ticket',
]);

/**
 * 通用敏感串脱敏：保留前 `keep` 位与后 `keep` 位。
 *
 * 太短的值（长度 <= keep*2）整体打掉 —— 否则"保留首尾"就等于把整个值还原了。
 */
export function maskSecret(value: string | null | undefined, keep = 3): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value.length <= keep * 2) return '***';
  return `${value.slice(0, keep)}***${value.slice(-keep)}`;
}

/**
 * 手机号脱敏：`13812345678` → `138****5678`。
 *
 * 手机号在国内是 11 位定长，直接按位置截即可 —— 不用走 `maskSecret` 的
 * "保留首尾 3 位"，那样会露出 6 位、接近一半。
 */
export function maskPhone(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value.length < 7) return '***';
  return `${value.slice(0, 3)}****${value.slice(-4)}`;
}

/**
 * URL 脱敏：把敏感查询参数的值换成 `***`，其余原样保留。
 *
 * 保留路径与非敏感参数 —— 排查时"请求打到哪个接口、带了哪些业务参数"仍然要看得到，
 * 只有凭据部分必须消失。
 *
 * 不是合法 URL 时退化为"整体过一遍 maskSecret"，宁可少露也不漏。
 */
export function redactUrl(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    let touched = false;
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        u.searchParams.set(key, '***');
        touched = true;
      }
    }
    return touched ? u.toString() : raw;
  } catch {
    // 拼不成 URL（少见）：只保留开头，避免把整串凭据打出去
    return maskSecret(raw, 24) ?? '';
  }
}

/**
 * 把对象里指定的键脱敏，返回一个**新对象**（不改原对象）。
 *
 * 用法：`logger.info('...', redactFields({ accountId, openid, cellPhone }))`
 *
 * @param masks 每个键用哪个脱敏函数；未指定的键原样保留
 */
export function redactFields<T extends Record<string, unknown>>(
  obj: T,
  masks: Record<string, (v: never) => unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...obj };
  for (const [key, fn] of Object.entries(masks)) {
    if (key in out) {
      // 这里刻意收窄成 any：调用方传进来的一定是 string | null | undefined，
      // 而脱敏函数本身对空值是安全的，没必要在类型上把每个调用点都写一遍
      out[key] = (fn as (v: unknown) => unknown)(out[key]);
    }
  }
  return out;
}
