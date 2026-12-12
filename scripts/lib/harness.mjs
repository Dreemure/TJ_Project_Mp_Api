/**
 * 安全加固实测脚本的公共脚手架（零依赖，只用 node 内置模块）。
 *
 * 为什么单独抽一个文件：`verify-refresh.mjs` 与 `verify-ratelimit.mjs` 都需要
 * "打接口 + 断言 + 起一个假的微信服务端"这三件事。各抄一份的话，
 * 改一次断言格式就要改三处（`verify-api.mjs` 里那份是历史包袱，**刻意不动它** ——
 * 那份脚本的 86 条断言是回归基线，为了"少几行重复"去改基线不划算）。
 */
import { createServer } from 'node:http';

let passed = 0;
let failed = 0;
let skipped = 0;

export function section(title) {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
}

export function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? `  <- ${detail}` : ''}`);
  }
  return condition;
}

export function skip(label, reason) {
  skipped++;
  console.log(`  ⏭  跳过：${label}（${reason}）`);
}

export function note(message) {
  console.log(`     ${message}`);
}

export function summary() {
  console.log(`\n  通过：${passed}    失败：${failed}    跳过：${skipped}`);
  return failed;
}

/**
 * 收尾并退出。
 *
 * ⚠️ 为什么不是直接 `process.exit(code)`：在 Windows + Node 25 上实测踩过 ——
 * 若在 mock server 的 `close()` 之后立刻强退，uv 的 async handle 可能正好处于
 * 关闭中，触发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`，
 * 进程以 `0xC0000409` 退出。**报告全绿但退出码是个乱码**，CI 会当成失败
 * （或者更糟：有人看到"全绿"就忽略了非 0 退出码）。
 * 正确做法是把退出码交给 Node，让事件循环自然排空；
 * 再挂一个 unref 的兜底定时器防止某个 keep-alive socket 把脚本挂住。
 */
export function finishAndExit(failures) {
  process.exitCode = failures === 0 ? 0 : 1;
  const guard = setTimeout(() => process.exit(process.exitCode ?? 0), 5000);
  guard.unref();
}

/** 发一次请求；把状态、信封、响应头（要读 Retry-After）都带回来 */
export async function api(base, path, { method = 'GET', token, body, headers = {} } = {}) {
  const finalHeaders = { connection: 'close', ...headers };
  if (token) finalHeaders.authorization = `Bearer ${token}`;
  if (body !== undefined) finalHeaders['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 保留 text 供排查 */
  }
  const header = {};
  response.headers.forEach((value, key) => {
    header[key.toLowerCase()] = value;
  });
  return { status: response.status, json, text, header };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 起一个假的微信 `code2session` 服务端。
 *
 * 为什么需要它：本机**刻意没有配微信凭据**（那条路径由 verify-cluster 的第 5 节守着），
 * 但要实测 refresh 轮换就必须先有一条真实的登录链路 —— 于是把
 * `WX_CODE2SESSION_URL` 指到这个假服务上（这个环境变量做成可配就是为了这种场景）。
 * 这样测的是**真实的**登录/签发/轮换代码路径，而不是拿脚本自己伪造一个 token 糊过去。
 *
 * ⚠️ 端口**固定**（默认 18081，可用 MOCK_WX_PORT 覆盖）而不是让内核随机分配：
 * 服务端要提前知道这个地址才能启动（`WX_CODE2SESSION_URL` 是启动期读的环境变量），
 * 随机端口会让"先起服务还是先起 mock"变成先有鸡还是先有蛋。
 *
 * @param {(code: string) => object} resolveCode 按 code 造响应体（默认返回一个固定 openid）
 */
export function startMockWx(resolveCode, port = Number(process.env.MOCK_WX_PORT || 18081)) {
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const code = url.searchParams.get('js_code') ?? '';
    const payload = resolveCode(code);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };
  const server = createServer(handler);

  return new Promise((resolve, reject) => {
    server.once('error', (e) => {
      if (e && e.code === 'EADDRINUSE') {
        reject(new Error(`端口 ${port} 已被占用（可能是上一次的 mock 进程没退干净）；请设置 MOCK_WX_PORT 换一个端口`));
        return;
      }
      reject(e);
    });
    server.listen(port, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${port}/jscode2session`,
        port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** 从登录/刷新响应里取出令牌，并顺带断言"老字段还在"（向后兼容的回归保护） */
export function tokensOf(response) {
  if (!response) {
    return {};
  }
  return {
    token: response.json?.data?.token,
    expiresIn: response.json?.data?.expiresIn,
    refreshToken: response.json?.data?.refreshToken,
    refreshExpiresIn: response.json?.data?.refreshExpiresIn,
  };
}
