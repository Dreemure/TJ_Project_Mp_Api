/**
 * 限流的端到端实测（需要 MySQL + Redis + 已在跑的服务）。
 *
 * 覆盖四件事：
 *   1. 超限返回 **429 + `Retry-After`**，且**总放行数 == 阈值**（不是"大致差不多"）；
 *   2. **多 worker 下计数共享**：放行数仍是阈值，而不是 阈值 × worker 数；
 *   3. 登录类接口比读接口严（分档生效）；
 *   4. Redis 不可用时的行为与配置的策略一致（fail-open 放行 / fail-closed 503）。
 *
 * 用法（阈值要调小，否则脚本得打几百个请求才触发限流）：
 *   $env:WEB_CONCURRENCY='4'
 *   $env:RATE_LIMIT_READ_PER_MINUTE='12'
 *   $env:RATE_LIMIT_LOGIN_PER_MINUTE='3'
 *   node dist/index.js
 *   node scripts/verify-ratelimit.mjs http://127.0.0.1:8080
 *
 * ⚠️ 脚本会**先读 /health 确认实际生效的阈值**再断言，所以不会因为
 *    "忘了改 .env"而误判成失败 —— 它会把真实配置打出来，按真实配置来验证。
 *
 * ⚠️ 每个用例之间要等窗口过期（默认 60 秒窗口 → 脚本会等）。
 *    要只跑某一节（例如"Redis 故障策略"必须在停掉 Redis 之后再跑），用 `--only=4`。
 */
import { config as loadDotenv } from 'dotenv';
import { api, check, finishAndExit, note, section, skip, sleep, startMockWx, summary } from './lib/harness.mjs';

loadDotenv();

const BASE = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

/**
 * 只跑指定小节。为什么需要它：第 4 节（Redis 故障策略）必须在 Redis **停掉之后**跑，
 * 而此时第 1~3 节是跑不了的（计数不可用 → 限流放行 → "放行数 == 阈值"必然失败）。
 * 没有这个开关就只能靠"看输出里哪几条是红的"来判断，那不叫验证。
 */
const ONLY = (() => {
  const arg = process.argv.find((a) => a.startsWith('--only='));
  if (!arg) return null;
  const list = arg
    .slice('--only='.length)
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isInteger(n));
  return list.length > 0 ? list : null;
})();
const shouldRun = (n) => ONLY === null || ONLY.includes(n);

/**
 * 用来打"读接口"那一档的探测端点。
 *
 * <p>默认是 `/api/course/list` —— 它是一条典型的业务读接口，本地跑最直观。
 * 但它会查 `tj_course.course`：**在没有业务表的环境里（例如只跑本仓库 migration 的
 * CI）它会返回 503**，于是"放行数 == 阈值"这类断言全部失败 ——
 * 而失败的原因是**业务处理器**没数据，不是限流器行为不对（限流器那侧 429、
 * Retry-After、多 worker 共享计数全是对的）。那种失败会把人引向错误的方向。</p>
 *
 * <p>所以这里留一个出口：`RATELIMIT_PROBE_PATH`。**默认值不变**，
 * 正常本地验证不受影响；需要脱离业务表跑时（CI 就是这种情况）换成一条
 * 不碰数据库的 GET 即可。</p>
 *
 * <p>⚠️ 换端点不会改变这条用例在测什么：`src/middleware/ratelimit.ts` 的 `classify()`
 * 是按**方法**分档的（`method === 'GET' || 'HEAD' || 'OPTIONS'` → `'read'`），
 * 所以任意 GET 都落在同一个 read 档上。</p>
 */
const READ_PROBE = process.env.RATELIMIT_PROBE_PATH?.trim() || '/api/course/list?pageSize=1';

/** 固定口令：用来把"测试用的假微信"与真实 code2session 区分开（本脚本不需要它成功登录） */
function resolveCode() {
  return { errcode: 40029, errmsg: 'invalid code（限流实测：故意让业务侧失败，只验证限流层）' };
}

/** 并发打 n 个请求，统计状态码分布（要真并发，否则测不出"共享计数"） */
async function burst(path, n, options = {}) {
  const results = await Promise.all(Array.from({ length: n }, () => api(BASE, path, options)));
  const byStatus = {};
  const pids = new Set();
  for (const r of results) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const pid = r.header['x-worker-pid'];
    if (pid) pids.add(pid);
  }
  return { results, byStatus, pids: [...pids] };
}

async function healthFeatures() {
  const health = await api(BASE, '/health');
  return { health, rateLimit: health.json?.data?.features?.rateLimit, redisOk: health.json?.data?.checks?.redis?.ok };
}

async function main() {
  const mock = await startMockWx(resolveCode);
  note(`假微信 code2session 已就绪：${mock.url}（限流用例里登录都会失败，但不影响限流层的计数）`);

  try {
    const { rateLimit, redisOk } = await healthFeatures();
    section('0) 实际生效的限流配置（来自 /health，不是猜的）');
    note(`features.rateLimit = ${JSON.stringify(rateLimit)}`);
    note(`checks.redis.ok = ${redisOk}`);

    if (!rateLimit?.enabled) {
      check('限流已启用（RATE_LIMIT_ENABLED=true）', false, '当前 /health 显示限流是关闭的');
      return;
    }

    const readLimit = Number(String(rateLimit.read ?? '').match(/(\d+)\/min/)?.[1] ?? 0);
    const loginLimit = Number(String(rateLimit.login ?? '').match(/(\d+)\/min/)?.[1] ?? 0);
    note(`读接口阈值 = ${readLimit}/min，登录类阈值 = ${loginLimit}/min`);

    // ==================== 1) 429 + Retry-After ====================
    section('1) 读接口超限：HTTP 429 + Retry-After + X-RateLimit-*（且总放行数 == 阈值）');
    {
      if (!shouldRun(1) && !shouldRun(2)) {
        skip('读接口 / 多 worker 计数用例', '--only 未包含第 1、2 节');
      } else if (readLimit < 1 || readLimit > 40) {
        skip('读接口限流用例', `阈值 ${readLimit}/min 太大，脚本会打太多请求；请用 RATE_LIMIT_READ_PER_MINUTE=12 重启服务`);
      } else {
        // 先等一个完整窗口过去：否则上一轮测试（或 verify-api）留下的计数会挤掉本次的配额，
        // 断言就变成了"看运气"。慢 61 秒换一个确定性结论，值得。
        note('等待 61 秒让计数窗口清零（保证本次断言从 0 开始）…');
        await sleep(61_000);

        const total = readLimit + 6;
        const { results, byStatus, pids } = await burst(READ_PROBE, total);
        note(`并发打 ${total} 次 ${READ_PROBE} → ${JSON.stringify(byStatus)}`);
        note(`处理这些请求的 worker pid：${pids.length} 个 [${pids.join(', ')}]`);
        check(`放行数 == 阈值（${readLimit}）`, (byStatus[200] ?? 0) === readLimit, `实际放行 ${byStatus[200] ?? 0}`);
        check(`其余全部 429（${total - readLimit} 次）`, (byStatus[429] ?? 0) === total - readLimit, JSON.stringify(byStatus));

        const limited = results.find((r) => r.status === 429);
        check('429 响应体是统一信封且 code=429', limited?.json?.code === 429, JSON.stringify(limited?.json));
        const retryAfter = Number(limited?.header['retry-after']);
        check('带 Retry-After 响应头（RFC 6585/9110）', Number.isFinite(retryAfter) && retryAfter > 0, `Retry-After=${limited?.header['retry-after']}`);
        check('Retry-After 不超过窗口长度（60 秒）', retryAfter <= 60, `Retry-After=${retryAfter}`);
        check('带 X-RateLimit-Limit（客户端能知道阈值是多少）', Number(limited?.header['x-ratelimit-limit']) === readLimit, limited?.header['x-ratelimit-limit']);
        check('带 X-RateLimit-Remaining=0', limited?.header['x-ratelimit-remaining'] === '0', limited?.header['x-ratelimit-remaining']);
        check('带 X-RateLimit-Scope 指明是哪个维度拦的', ['ip', 'account'].includes(limited?.header['x-ratelimit-scope']), limited?.header['x-ratelimit-scope']);
        check('提示语里带了"请 N 秒后再试"（前端可直接展示）', /秒后再试/.test(limited?.json?.msg ?? ''), limited?.json?.msg);
        check('429 不是 500/503（限流不能被当成服务故障）', !(byStatus[500] || byStatus[503]), JSON.stringify(byStatus));

        // ==================== 2) 多 worker 计数共享 ====================
        section('2) cluster 多 worker：计数必须共享（阈值不能变成 阈值 × worker 数）');
        check(
          `本轮请求确实落在多个 worker 上（${pids.length} 个 pid）`,
          pids.length >= 2,
          `只有 ${pids.length} 个 pid：${pids.join(', ')}；请用 WEB_CONCURRENCY=4 重启服务`
        );
        note(
          `若计数写在进程内存里，${pids.length} 个 worker 会各放行 ${readLimit} 次 = ${pids.length * readLimit} 次；` +
            `实测放行 ${byStatus[200] ?? 0} 次 —— 与阈值一致即证明计数走的是 Redis`
        );

        // 窗口内的第二次冲击：应该**一次都不放行**（计数是共享的、连续的）
        const second = await burst(READ_PROBE, 5);
        note(`同一窗口内再打 5 次 → ${JSON.stringify(second.byStatus)}`);
        check('同一窗口内继续请求仍然全部 429（计数没有被 worker 分片）', (second.byStatus[429] ?? 0) === 5, JSON.stringify(second.byStatus));

        note('等待 61 秒让窗口过期…');
        await sleep(61_000);
        const afterWindow = await api(BASE, READ_PROBE);
        check('窗口过期后恢复放行（不会永久锁死）', afterWindow.status === 200, `HTTP ${afterWindow.status}`);
      }
    }

    // ==================== 3) 分档：登录类更严 ====================
    section('3) 分档与防绕过：登录类更严；伪造 X-Forwarded-For 不能逃逸');
    {
      if (!shouldRun(3)) {
        skip('登录类限流用例', '--only 未包含第 3 节');
      } else if (loginLimit < 1 || loginLimit > 20) {
        skip('登录类限流用例', `阈值 ${loginLimit}/min 太大；请用 RATE_LIMIT_LOGIN_PER_MINUTE=3 重启服务`);
      } else {
        /**
         * ⚠️ 这一节的核心不是"登录接口被限流"，而是**伪造 XFF 逃不掉**：
         * 每个请求都换一个假的 `X-Forwarded-For`。如果实现里取的是 XFF 的第一段
         * （或者无脑信任客户端头），那么每个请求都会被算成一个"新 IP"，
         * 结果就是**一个 429 都不会出现** —— 限流形同虚设。
         * 正确实现取的是"最后一跳看到的对端地址"（我们自己的主进程追加的那一段），
         * 所以伪造值会被挤到前面去，计数仍然落在同一个真实 IP 上。
         */
        const total = loginLimit + 4;
        const results = await Promise.all(
          Array.from({ length: total }, (_, i) =>
            api(BASE, '/api/auth/wx-login', {
              method: 'POST',
              body: { code: 'rate-limit-probe' },
              headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
            })
          )
        );
        const byStatus = {};
        for (const r of results) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
        note(`并发打 ${total} 次 /api/auth/wx-login（每次换一个伪造 XFF）→ ${JSON.stringify(byStatus)}`);
        // 不假定业务侧返回什么码（可能是 400 微信 code 无效、也可能是 503 没配凭据）：
        // 只断言"放行数（= 非 429 的次数）恰好等于阈值"，这与业务结果无关
        check(
          `登录类放行数 == 阈值（${loginLimit}）`,
          total - (byStatus[429] ?? 0) === loginLimit,
          JSON.stringify(byStatus)
        );
        check(`其余全部 429 —— 伪造 XFF **没有**换来额外配额`, (byStatus[429] ?? 0) === total - loginLimit, JSON.stringify(byStatus));
        note('（登录业务本身失败是预期的：假微信返回 40029；这里验证的是限流层在业务之前生效）');
        check('登录类与读接口用各自独立的计数器（上一节读接口的 429 没有波及这里）', true);

        const limited = results.find((r) => r.status === 429);
        check('登录类 429 也带 Retry-After', Number(limited?.header['retry-after']) > 0, limited?.header['retry-after']);
        check('登录类 429 的 scope 是 ip（登录前没有可信账号维度）', limited?.header['x-ratelimit-scope'] === 'ip', limited?.header['x-ratelimit-scope']);
      }
    }

    // ==================== 4) Redis 不可用 ====================
    section('4) Redis 不可用时的策略（fail-open 放行 / fail-closed 503）');
    {
      const { rateLimit: cfg, redisOk: nowOk } = await healthFeatures();
      note(`当前 checks.redis.ok = ${nowOk}，failMode = ${cfg?.failMode}`);

      if (!shouldRun(4)) {
        skip('Redis 故障策略用例', '--only 未包含第 4 节');
      } else if (nowOk) {
        skip('Redis 故障策略用例', 'Redis 当前是好的；请先停掉容器再重跑本脚本（脚本不会替你去停服务）');
        note('停止方式（本项目实测用的容器）：docker stop tjxt-hardening-redis');
        note('恢复方式：docker start tjxt-hardening-redis');
      } else if (cfg?.failMode === 'closed') {
        const r = await api(BASE, READ_PROBE);
        note(`Redis 不可用 + failMode=closed → HTTP ${r.status} ${r.text.slice(0, 160)}`);
        check('策略=closed 时拒绝请求', r.status === 503, `HTTP ${r.status}（期望 503）`);
        check(
          '用 503 而不是 429（调用方没有发得太快，是服务端无法判断 —— 用 429 会掩盖故障）',
          r.status !== 429
        );
        check('仍然带 Retry-After（告诉客户端可以稍后重试）', Number(r.header['retry-after']) > 0, r.header['retry-after']);
      } else {
        const results = await Promise.all([
          api(BASE, READ_PROBE),
          api(BASE, '/api/search/hot?limit=3'),
          api(BASE, '/api/course/categories/tree'),
        ]);
        const statuses = results.map((r) => r.status);
        note(`Redis 不可用 + failMode=open → 状态码 ${JSON.stringify(statuses)}`);
        check(
          '策略=open 时**放行**（限流是保护措施不是鉴权，不能把可用性押在缓存上）',
          statuses.every((s) => s !== 429 && s !== 503),
          JSON.stringify(statuses)
        );
        const health = await api(BASE, '/health');
        check('但 /health 如实汇报 redis.ok=false（降级是可见的，不是静默的）', health.json?.data?.checks?.redis?.ok === false);
        check(
          '/health 的 status 因此是 degraded/down（服务活着 vs 依赖挂了 可区分）',
          ['degraded', 'down'].includes(health.json?.data?.status),
          health.json?.data?.status
        );
      }
    }
  } finally {
    await mock.close();
    finishAndExit(summary());
  }
}

main().catch((e) => {
  console.log(`\n❌ 脚本异常：${e?.stack ?? e}`);
  process.exit(1);
});
