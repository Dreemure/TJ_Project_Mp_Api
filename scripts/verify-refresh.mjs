/**
 * refresh 轮换 / 重放检测 / 登出吊销 的端到端实测（需要 MySQL + Redis + 已在跑的服务）。
 *
 * 用法：
 *   # 1) 用**固定的假微信地址**（端口 18081）启动服务，并把访问令牌 TTL 调到很小
 *   #
 *   #     ⚠️ 这里**不能**写 3：`config/env.ts` 的 assertRequiredConfig 规定了
 *   #     `JWT_EXPIRE_SECONDS >= 60`（过短的访问令牌会让每个请求都在刷新、
 *   #     客户端来不及用就过期）。传小于 60 服务会**拒绝启动**。
 *   #     用 60 —— 这是下限，代价是第 2 节要真等约一分钟。
 *   $env:JWT_EXPIRE_SECONDS='60'
 *   $env:WX_MINIAPP_APPID='wx-mock-appid'; $env:WX_MINIAPP_SECRET='mock-secret'
 *   $env:WX_CODE2SESSION_URL='http://127.0.0.1:18081/jscode2session'
 *   node dist/index.js
 *
 *   # 2) 跑本脚本（它会在 18081 上起那个假微信服务，并按 openid 清理测试账号）
 *   node scripts/verify-refresh.mjs http://127.0.0.1:8080
 *
 * ⚠️ 本脚本会**真的写库**（`tj_user.mp_account` 里一行 mock 账号），
 *    结束时按 openid 删掉（见 cleanup()）。它用的 openid 一眼能认出来，
 *    不会与真实数据混淆。
 */
import mysql from 'mysql2/promise';
import Redis from 'ioredis';
import { config as loadDotenv } from 'dotenv';
import { api, check, finishAndExit, note, section, skip, sleep, startMockWx, summary, tokensOf } from './lib/harness.mjs';

loadDotenv();

const BASE = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
/** 一眼看出是测试数据的 openid（清理按它来） */
const MOCK_OPENID = 'mock-openid-verify-refresh';
const MOCK_CODE = 'verify-refresh-code';

const db = {
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
};

/** 固定 openid：多次登录落在**同一个账号**上，这样才能测"同账号的多条会话链" */
function resolveCode(code) {
  if (code === 'bad-code') {
    // 模拟微信返回错误码：用来验证登录接口的失败路径（第 6 节）
    return { errcode: 40029, errmsg: 'invalid code' };
  }
  return { openid: MOCK_OPENID, session_key: 'mock-session-key', unionid: null };
}

const redis = new Redis({
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: Number(process.env.REDIS_PORT || 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  db: Number(process.env.REDIS_DB || 0),
});
redis.on('error', () => {});

/**
 * 登录前先拿一张验证码：图片由服务端生成，答案在这里直连 Redis 读回来。
 * （服务端校验时用 GETDEL，一次性消费。）
 */
async function loginWithCaptcha(code = MOCK_CODE) {
  const issued = await api(BASE, '/api/auth/captcha');
  const captchaId = issued.json?.data?.captchaId;
  const captchaCode = captchaId ? await redis.get(`mp:captcha:${captchaId}`) : null;
  if (!captchaId || !captchaCode) {
    throw new Error(`取验证码失败：HTTP ${issued.status} ${String(issued.text).slice(0, 200)}`);
  }
  return api(BASE, '/api/auth/wx-login', {
    method: 'POST',
    body: { code, captchaId, captchaCode },
  });
}

/** token 是不是"自包含的 JWT"：三段式 **且** 载荷能 base64url 解出 JSON 对象 */
function isJwtLike(token) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload === 'object' && payload !== null;
  } catch {
    return false;
  }
}

async function cleanup(conn) {
  const [result] = await conn.query('DELETE FROM `tj_user`.`mp_account` WHERE openid = ?', [MOCK_OPENID]);
  return result.affectedRows;
}

async function main() {
  let conn;
  try {
    conn = await mysql.createConnection(db);
  } catch (e) {
    console.log(`❌ 无法连接 MySQL（${e.code}）：${e.message}`);
    process.exit(1);
  }

  // 上一次跑崩留下的残留先清掉（同一 openid 会让首次登录走到"已存在"分支）
  await cleanup(conn);

  const mock = await startMockWx(resolveCode);
  note(`假微信 code2session 已就绪：${mock.url}`);
  note('⚠️ 服务端必须用 WX_CODE2SESSION_URL 指向它（见文件头用法），否则第 1 节会失败');

  let loggedIn = false;

  try {
    // ==================== 1) 前置条件与登录 ====================
    section('1) 登录：短 TTL 访问令牌 + 一次性 refresh token（老字段必须还在）');
    {
      const cfg = await api(BASE, '/api/auth/config-status');
      const accessTtl = cfg.json?.data?.tokenExpireSeconds;
      note(`服务端访问令牌 TTL = ${accessTtl} 秒；refresh TTL = ${cfg.json?.data?.refreshExpireSeconds} 秒`);

      if (!check('config-status 暴露了 refreshExpireSeconds（前端据此决定要不要留 refreshToken）', typeof cfg.json?.data?.refreshExpireSeconds === 'number')) {
        return;
      }
      if (accessTtl > 300) {
        check(
          '服务端访问令牌 TTL 必须 <= 300 秒才能实测"过期后用 refresh 换新 token"（下限 60）',
          false,
          `当前 ${accessTtl} 秒。请用 JWT_EXPIRE_SECONDS=60 重启服务后重跑（脚本不会替你等 7 天）`
        );
        return;
      }

      const login = await loginWithCaptcha();
      note(`POST /api/auth/wx-login -> HTTP ${login.status}`);
      check('微信登录成功（走的是真实 code2session → 建号 → 签发链路）', login.status === 200, login.text.slice(0, 300));

      const tokens = tokensOf(login);
      // 向后兼容：这两个老字段一个字都不能变
      check('老字段 token 仍在且非空', typeof tokens.token === 'string' && tokens.token.length > 20);
      check('老字段 expiresIn 仍在且等于配置的 TTL', tokens.expiresIn === accessTtl, `expiresIn=${tokens.expiresIn}`);
      check('新增字段 refreshToken 非空', typeof tokens.refreshToken === 'string' && tokens.refreshToken.length > 40);
      check(
        '新增字段 refreshExpiresIn 远大于访问令牌 TTL（否则"续期"没有意义）',
        Number(tokens.refreshExpiresIn) > accessTtl
      );
      /**
       * ⚠️ 这里判的是"**载荷不能是 base64url(JSON)**"，而不是"有没有两个点"。
       * refresh token 的形态是 `rt.<chainId>.<secret>`（也有两个点），
       * 但它**不是** JWT：没有任何自包含的声明，服务端只存它的 sha256。
       * 用"能不能 base64 解出 JSON"来判，才是真正想验证的性质。
       */
      check(
        'refreshToken 不是自包含的 JWT（载荷解不出 JSON）—— 它必须是可吊销的服务端状态',
        !isJwtLike(tokens.refreshToken)
      );

      const me = await api(BASE, '/api/auth/me', { token: tokens.token });
      check('刚登录的访问令牌可用（GET /api/auth/me -> 200）', me.status === 200, `HTTP ${me.status}`);
      loggedIn = true;

      // ==================== 2) 过期 → 用 refresh 换新 ====================
      section('2) 访问令牌过期后：用 refresh 换到新的一对 token');
      {
        const waitMs = (accessTtl + 1) * 1000;
        note(`等待 ${waitMs}ms 让访问令牌自然过期（等的是真实时间，不是伪造 exp）…`);
        await sleep(waitMs);

        const expired = await api(BASE, '/api/auth/me', { token: tokens.token });
        check('旧访问令牌已过期 → 401', expired.status === 401, `HTTP ${expired.status} ${expired.text.slice(0, 160)}`);

        const refreshed = await api(BASE, '/api/auth/refresh', {
          method: 'POST',
          body: { refreshToken: tokens.refreshToken },
        });
        note(`POST /api/auth/refresh -> HTTP ${refreshed.status}`);
        check('用 refresh 换新 token 成功', refreshed.status === 200, refreshed.text.slice(0, 300));
        const next = tokensOf(refreshed);
        check('返回了新的访问令牌（与旧的不是同一个）', typeof next.token === 'string' && next.token !== tokens.token);
        check('返回了新的 refresh token（**轮换**：不是原来那个）', typeof next.refreshToken === 'string' && next.refreshToken !== tokens.refreshToken);
        check('新 refresh token 的 TTL 仍然很长（续期是滑动的）', Number(next.refreshExpiresIn) > accessTtl);

        const meNow = await api(BASE, '/api/auth/me', { token: next.token });
        check('新访问令牌立刻可用', meNow.status === 200, `HTTP ${meNow.status}`);
        check('响应里带 userInfo（前端不必再多打一次 /api/auth/me）', meNow.json?.data?.accountId !== undefined);

        // ---- 重放检测：这是本脚本最该证明的一条 ----
        section('3) 🔴 重放检测：同一个 refresh 用第二次 → 拒绝 + 整条链吊销');
        const replay = await api(BASE, '/api/auth/refresh', {
          method: 'POST',
          body: { refreshToken: tokens.refreshToken }, // 第 1 次已经用掉了它
        });
        note(`重复使用旧 refreshToken -> HTTP ${replay.status} ${replay.text.slice(0, 220)}`);
        check('重放被拒绝（401）', replay.status === 401, `HTTP ${replay.status}`);
        check(
          '错误信息明确说出"重复使用/强制下线"（而不是含混的"登录已失效"）',
          /重复使用|强制下线/.test(replay.json?.msg ?? ''),
          replay.json?.msg
        );

        const afterReplay = await api(BASE, '/api/auth/refresh', {
          method: 'POST',
          body: { refreshToken: next.refreshToken }, // 重放前的那条"当前有效" token
        });
        note(`重放后用最新的 refreshToken -> HTTP ${afterReplay.status} ${afterReplay.text.slice(0, 200)}`);
        check('整条链已被吊销：最新那个 refresh 也失效了（必须重新登录）', afterReplay.status === 401, `HTTP ${afterReplay.status}`);

        const accessAfterReplay = await api(BASE, '/api/auth/me', { token: next.token });
        check(
          '会话撤销后，尚未过期的访问令牌也失效',
          accessAfterReplay.status === 401,
          `HTTP ${accessAfterReplay.status}`
        );
      }
    }

    // ==================== 4) 并发刷新：服务端语义 ====================
    section('4) 并发使用同一个 refresh token：服务端只放行 1 个（前端因此必须单飞）');
    {
      const login = await loginWithCaptcha();
      const tokens = tokensOf(login);
      check('重新登录拿到新的一条会话链', login.status === 200 && typeof tokens.refreshToken === 'string');

      const attempts = 5;
      const results = await Promise.all(
        Array.from({ length: attempts }, () =>
          api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: tokens.refreshToken } })
        )
      );
      const ok = results.filter((r) => r.status === 200).length;
      const rejected = results.filter((r) => r.status === 401).length;
      note(`并发 ${attempts} 次刷新 → 成功 ${ok} 次，401 ${rejected} 次`);
      check('并发用同一个 refresh token：恰好 1 次成功（Lua 脚本的原子性）', ok === 1, `成功 ${ok} 次`);
      check('其余全部被拒（并触发重放吊销）', rejected === attempts - 1, `401 ${rejected} 次`);

      const winner = results.find((r) => r.status === 200);
      const winnerToken = tokensOf(winner).refreshToken;
      const afterChainKill = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: winnerToken } });
      check(
        '这就是前端必须单飞的原因：并发刷新会让"赢家"的那对新令牌也一起被吊销',
        afterChainKill.status === 401,
        `HTTP ${afterChainKill.status}`
      );
    }

    // ==================== 5) 登出吊销 ====================
    section('5) 登出：撤销会话及其访问和刷新凭证');
    {
      // 5.1 带 refreshToken 登出：只吊销这一条链
      const loginA = await loginWithCaptcha();
      const a = tokensOf(loginA);
      const loginB = await loginWithCaptcha();
      const b = tokensOf(loginB);
      check('同一账号存在两条会话链（模拟两台设备）', loginA.status === 200 && loginB.status === 200);

      const refreshA = await api(BASE, '/api/auth/refresh', {
        method: 'POST',
        body: { refreshToken: a.refreshToken },
      });
      check('设备 A 成功刷新', refreshA.status === 200, `HTTP ${refreshA.status}`);
      const currentA = tokensOf(refreshA);

      const logout = await api(BASE, '/api/auth/logout', {
        method: 'POST',
        token: currentA.token,
        body: { refreshToken: a.refreshToken },
      });
      note(`POST /api/auth/logout（带 refreshToken）-> HTTP ${logout.status} ${logout.text.slice(0, 200)}`);
      check('登出成功', logout.status === 200, logout.text.slice(0, 200));
      check('登出响应说明了吊销范围（便于排查）', logout.json?.data?.refreshRevoked?.mode === 'chain', JSON.stringify(logout.json?.data));

      const aAfter = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: currentA.refreshToken } });
      check('被登出那条链的 refresh 立刻失效', aAfter.status === 401, `HTTP ${aAfter.status}`);
      const earlierAccess = await api(BASE, '/api/auth/me', { token: a.token });
      check('同一会话在刷新前签发的 access token 也失效', earlierAccess.status === 401, `HTTP ${earlierAccess.status}`);
      const bAfter = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: b.refreshToken } });
      check('另一台设备仍可刷新', bAfter.status === 200, `HTTP ${bAfter.status}`);

      // 5.2 不带 body 登出（老客户端 / verify-api.mjs 的调用方式）：必须仍然 200，且吊销全部会话
      const loginC = await loginWithCaptcha();
      const c = tokensOf(loginC);
      const bCurrent = tokensOf(bAfter).refreshToken;
      const logoutNoBody = await api(BASE, '/api/auth/logout', { method: 'POST', token: c.token });
      note(`POST /api/auth/logout（不带 body，老客户端行为）-> HTTP ${logoutNoBody.status} ${logoutNoBody.text.slice(0, 200)}`);
      check('不带 body 的登出仍然 200（向后兼容：body 是可选的）', logoutNoBody.status === 200, `HTTP ${logoutNoBody.status}`);

      const bKilled = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: bCurrent } });
      check('不带 refreshToken 登出 → 该账号的**全部**会话被吊销（不留能续命的后门）', bKilled.status === 401, `HTTP ${bKilled.status}`);
      const cKilled = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: c.refreshToken } });
      check('发起登出的那条链同样失效', cKilled.status === 401, `HTTP ${cKilled.status}`);
      const cAccess = await api(BASE, '/api/auth/me', { token: c.token });
      check('登出后 access token 立刻不可用（原有行为没有回退）', cAccess.status === 401, `HTTP ${cAccess.status}`);
    }

    // ==================== 6) 失败路径 ====================
    section('6) 无效 refresh token：一律 401，且不泄露"它到底存不存在"');
    {
      const fake = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: `rt.${'A'.repeat(22)}.${'B'.repeat(43)}` } });
      check('结构合法但从未签发过的 token → 401', fake.status === 401, `HTTP ${fake.status}`);

      const malformed = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: 'not-a-token' } });
      check('格式非法的 token → 400（参数校验拦下，比 401 更准确）', malformed.status === 400, `HTTP ${malformed.status}`);

      const injection = await api(BASE, '/api/auth/refresh', {
        method: 'POST',
        body: { refreshToken: 'rt.mp:auth:rtc:evil.evil:key' },
      });
      check('带 Redis 键分隔符的 token 被格式校验挡住（键注入防护）', injection.status === 400, `HTTP ${injection.status}`);

      const login = await loginWithCaptcha();
      const t = tokensOf(login);
      const wrongIssuer = await api(BASE, '/api/auth/me', { token: `${t.token}x` });
      check('篡改过的访问令牌 → 401（签名校验没被 refresh 改造破坏）', wrongIssuer.status === 401, `HTTP ${wrongIssuer.status}`);
    }

    // ==================== 7) 账号被禁用后不能再续期 ====================
    section('7) 账号被禁用：refresh 也必须失败（否则封禁可以被续期绕过）');
    {
      const login = await loginWithCaptcha();
      const t = tokensOf(login);
      await conn.query('UPDATE `tj_user`.`mp_account` SET status = 0 WHERE openid = ?', [MOCK_OPENID]);
      const disabled = await api(BASE, '/api/auth/refresh', { method: 'POST', body: { refreshToken: t.refreshToken } });
      note(`账号 status=0 后刷新 -> HTTP ${disabled.status} ${disabled.text.slice(0, 160)}`);
      check('被禁用的账号无法续期（403/401）', [401, 403].includes(disabled.status), `HTTP ${disabled.status}`);
      await conn.query('UPDATE `tj_user`.`mp_account` SET status = 1 WHERE openid = ?', [MOCK_OPENID]);
    }
  } finally {
    section('8) 清理测试数据');
    try {
      const removed = await cleanup(conn);
      note(`删除 mock 账号 ${removed} 行（openid=${MOCK_OPENID}）`);
      const [left] = await conn.query('SELECT COUNT(*) AS c FROM `tj_user`.`mp_account` WHERE openid = ?', [MOCK_OPENID]);
      check('库里已无测试账号', Number(left[0].c) === 0, `剩余 ${left[0].c}`);
    } catch (e) {
      check('清理测试数据', false, e.message);
    }
    await mock.close();
    if (!loggedIn) note('（本次没有成功登录过，可能与 WX_CODE2SESSION_URL 配置有关）');
    await conn.end();
    await redis.quit();
    finishAndExit(summary());
  }
}

main().catch(async (e) => {
  console.log(`\n❌ 脚本异常：${e?.stack ?? e}`);
  process.exit(1);
});
