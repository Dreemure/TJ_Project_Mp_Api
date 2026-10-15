/**
 * cluster 多进程实测脚本（零依赖，只用 node 内置模块）。
 *
 * 目的：**证明请求真的被分发到了不同 worker**，而不是只看日志"fork 了 N 个"。
 * 做法：连续打 N 次 /health，收集响应里的 pid，统计去重个数。
 *
 * 用法：
 *   node scripts/verify-cluster.mjs                       # 默认 http://127.0.0.1:8080
 *   node scripts/verify-cluster.mjs http://127.0.0.1:9090 20
 */
const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const rounds = Number(process.argv[3] ?? 12);

/** 发一次请求，返回 { status, body, json } */
async function hit(path) {
  const started = Date.now();
  const response = await fetch(`${base}${path}`, {
    // 显式关掉 keep-alive：保留连接会让请求固定落在同一个 worker 上，
    // 那样测出来的"只有一个 pid"是**测试方法的问题**，不是实现的。
    // （L4/L7 负载均衡按"连接"分发是最常见的形态。）
    headers: { connection: 'close' },
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 也能看 status */
  }
  return { status: response.status, ms: Date.now() - started, body: text, json };
}

function section(title) {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
}

const results = [];
section(`1) /health × ${rounds}（证明请求被分发到多个 worker）`);

for (let i = 0; i < rounds; i++) {
  try {
    const r = await hit('/health');
    const pid = r.json?.data?.pid ?? null;
    const status = r.json?.data?.status ?? null;
    const portSharing = r.json?.data?.portSharing ?? null;
    const workerIndex = r.json?.data?.workerIndex ?? null;
    results.push({ i: i + 1, http: r.status, pid, workerIndex, status, portSharing, ms: r.ms });
    console.log(
      `  #${String(i + 1).padStart(2)}  HTTP ${r.status}  pid=${pid}  workerIndex=${workerIndex}  health=${status}  portSharing=${portSharing}  ${r.ms}ms`
    );
  } catch (e) {
    results.push({ i: i + 1, error: e.message });
    console.log(`  #${String(i + 1).padStart(2)}  请求失败：${e.message}`);
  }
}

const pids = [...new Set(results.map((r) => r.pid).filter(Boolean))];
console.log(`\n  去重后的 worker pid 个数：${pids.length}  ->  ${pids.join(', ')}`);
console.log(pids.length >= 2 ? '  ✅ 分发到多个 worker' : '  ❌ 只落在一个 worker 上');

section('2) 请求体信封与 requestId（验证响应封装与链路 id）');
{
  const r = await hit('/version');
  console.log(`  HTTP ${r.status}  X-Request-Id=${r.json?.requestId ?? '(缺失)'}`);
  console.log(`  body=${r.body}`);
  const envelopeOk =
    r.json && typeof r.json.code === 'number' && typeof r.json.msg === 'string' && 'data' in r.json && r.json.requestId;
  console.log(envelopeOk ? '  ✅ 信封为 {code,msg,data,requestId}' : '  ❌ 信封字段不符合预期');
}

section('3) 404：不存在路由应返回**信封**而不是 HTML/纯文本');
{
  const r = await hit('/api/not-exist-at-all');
  console.log(`  HTTP ${r.status}  body=${r.body}`);
  console.log(r.json?.code === 404 ? '  ✅ 404 也走了统一错误处理' : '  ❌ 未走统一错误处理');
}

section('4) 参数校验：不合法入参应返回 400 + 字段级说明');
{
  const r = await hit('/api/course/list?pageNo=0&pageSize=999');
  console.log(`  HTTP ${r.status}  code=${r.json?.code}  msg=${r.json?.msg}`);
  console.log(r.status === 400 ? '  ✅ 校验生效并给出可读提示' : '  ⚠️ 期望 400，实际见上');
}

section('5) 微信登录不可用时应返回"说明原因"的错误，而不是 500 堆栈');
{
  const response = await fetch(`${base}/api/auth/wx-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ code: 'test-code-not-real' }),
  });
  const text = await response.text();
  console.log(`  HTTP ${response.status}`);
  console.log(`  body=${text}`);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }

  /*
   * ⚠️ 这里**不能**只认一种文案。同一条"微信不可用"的链路有两条分支，取决于服务是怎么起的：
   *   · 没配 WX_MINIAPP_APPID / SECRET → msg 说明"服务端未配置微信凭据"；
   *   · 配了凭据但微信侧连不上（本地用假入口、或 CI 里那个 mock 已经停了）
   *     → msg 说明"调用 code2session 失败：网络不可达"。
   *
   * 原实现写死了 `/未配置/`，于是在"配了凭据"的环境里**必然报 ❌** ——
   * 而那种 ❌ 与代码质量无关，纯粹是环境不同，属于会让人误判的假告警
   * （实测：CI 里必须设微信凭据才能登录，所以这条一直是 ❌）。
   *
   * 这条断言真正要守的是三件事，两条分支都适用：
   *   ① 状态码是 503（不是 500）；② 信封里有**可读的原因**；③ 不吐堆栈。
   */
  const ok =
    response.status === 503 &&
    json?.code === 503 &&
    /未配置|失败|不可达|超时|网络/.test(json?.msg ?? '') &&
    !/\bat \w/.test(text);
  console.log(ok ? '  ✅ 明确说明了失败原因，且没有堆栈' : '  ❌ 不符合预期（期望 503 + 可读原因、无堆栈）');
}

section('6) 依赖不可用：MySQL/Redis 未启动时应表现为 degraded 而不是服务崩溃');
{
  const r = await hit('/health');
  const d = r.json?.data;
  console.log(`  HTTP ${r.status}  status=${d?.status}`);
  console.log(`  mysql.ok=${d?.checks?.mysql?.ok}  mysql.error=${d?.checks?.mysql?.error}`);
  console.log(`  redis.ok=${d?.checks?.redis?.ok}  redis.error=${d?.checks?.redis?.error}`);
  console.log(`  migrations.ok=${d?.checks?.migrations?.ok}`);
  console.log(
    r.status === 200
      ? '  ✅ 依赖挂了但服务仍能响应并说清是哪个依赖（服务活着 vs 依赖挂了 可区分）'
      : '  ❌ 服务未能响应'
  );
}

section('7) 就绪探针：依赖不可用返回 503');
{
  const r = await hit('/health/ready');
  console.log(`  HTTP ${r.status}  body=${r.body}`);
}

section('8) 支付缺凭据：/api/pay/readiness 与 /api/pay/prepay');
{
  const r1 = await hit('/api/pay/readiness');
  console.log(`  GET /api/pay/readiness -> HTTP ${r1.status}  未配置项=${JSON.stringify(r1.json?.data?.missing ?? null)}`);
  const response = await fetch(`${base}/api/pay/prepay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ orderId: '1' }),
  });
  const text = await response.text();
  console.log(`  POST /api/pay/prepay -> HTTP ${response.status}  body=${text}`);
}

section('9) 未登录访问受保护接口：应为 401');
{
  const r = await hit('/api/learning/my-courses');
  console.log(`  HTTP ${r.status}  code=${r.json?.code}  msg=${r.json?.msg}`);
  console.log(r.status === 401 ? '  ✅ 正确拒绝' : '  ❌ 期望 401');
}

section('10) 微信支付回调：XML 原文可读 + 未配凭据时明确拒绝');
{
  const xml = '<xml><return_code><![CDATA[SUCCESS]]></return_code><out_trade_no>1</out_trade_no><total_fee>100</total_fee></xml>';
  const response = await fetch(`${base}/api/pay/notify/wx`, {
    method: 'POST',
    headers: { 'content-type': 'text/xml', connection: 'close' },
    body: xml,
  });
  const text = await response.text();
  console.log(`  HTTP ${response.status}  content-type=${response.headers.get('content-type')}`);
  console.log(`  body=${text}`);
  console.log(
    response.headers.get('content-type')?.includes('xml') && text.includes('return_code')
      ? '  ✅ 回调走的是 XML 通路（证明 body 没被 Elysia 提前解析掉）'
      : '  ❌ 回调响应不是 XML，body 可能被解析层消费了'
  );
}

section('汇总');
console.log(`  打到不同 worker 的 pid：${pids.length} 个  ${pids.join(', ')}`);
console.log(`  总请求数：${results.length}`);
const failures = results.filter((r) => r.error);
console.log(`  失败请求：${failures.length}`);
process.exit(0);
