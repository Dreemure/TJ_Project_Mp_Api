/**
 * 端到端冒烟测试（需要 MySQL + Redis 已启动，且已跑过 db/migrations）。
 *
 * 覆盖范围：
 *   · 公开读接口：课程列表 / 详情 / 章节 / 分类树 / 搜索（真实读库）
 *   · 认证：用**与 src/utils/jwt.ts 完全相同的算法**签一个 token，
 *     验证 /api/auth/me、/api/profile 的读取与更新
 *   · 业务写路径：下单（免费课）→ 自动开通 → 我的课程 → 上报进度 → 我的订单
 *   · 错误路径：支付缺凭据、重复购买、越权访问
 *
 * ⚠️ 这个脚本会**真的写库**（tj_learning / tj_trade）。为此它做了两件事：
 *   1. 用一个固定的、一眼能认出来的测试账号 id（全 9），不会与真实数据混淆；
 *   2. 结束后把该账号产生的所有行**删干净**（见 cleanup()），并打印删除条数。
 * 如果中途崩了没清理，重新跑一次就会清理（cleanup 在开头也会执行一次）。
 *
 * 为什么不用 wx-login 走通登录：本机没配微信凭据（这是刻意的，见 .env）。
 * 直接签 token 能覆盖 token 验证链路，且不依赖外部网络。
 */
import { createHmac, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { config as loadDotenv } from 'dotenv';

loadDotenv();

const BASE = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
/** 全 9 的固定 id：既符合 BIGINT 范围，又一眼看出是测试数据 */
const TEST_ACCOUNT_ID = '999999999999999999';
const TEST_NAME = `MP_SMOKE_${Date.now()}`;

const db = {
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  multipleStatements: false,
  /**
   * ⚠️ 这三项**必须**与 `src/db/mysql.ts` 的连接池保持一致，否则这个脚本会自己骗自己。
   *
   * 实测踩过：不加 `bigNumberStrings` 时 mysql2 把 BIGINT 当 JS number 返回，
   * 而课程 id 是雪花 id（1549025085494521857 ≈ 1.5e18，远超 2^53≈9e15），
   * 落到 number 上会变成 …900 —— **末几位被静默改写**。
   * 用这个被改写过的 id 去调下单接口，服务端会正确地回 404「课程不存在」，
   * 于是脚本报了一堆"下单失败"，而真正的 bug 在脚本自己这一侧。
   * （服务端是 `bigNumberStrings: true`，所以它拿到的 id 一直是准的。）
   * 这类"测试自己算错了还怪被测对象"的问题最难查，务必保持两边配置一致。
   */
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
};

let passed = 0;
let failed = 0;

function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? `  <- ${detail}` : ''}`);
  }
  return condition;
}

function section(title) {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
}

/** 与 src/utils/jwt.ts 保持一致的 HS256 签发（这是"自己签发自己验证"的验证手段） */
function mintToken({ accountId, userId, secret, issuer }) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: accountId, uid: userId, typ: 'mp', jti: randomUUID().replace(/-/g, ''), iss: issuer, iat: now, exp: now + 3600 })
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

async function api(path, { method = 'GET', token, body } = {}) {
  const headers = { connection: 'close' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 保留 text 供排查 */
  }
  return { status: response.status, json, text };
}

/**
 * 清理该测试账号产生的一切数据。
 * 顺序：从"明细/子表"到"主表"。库里虽然没建外键，但保持这个顺序能让脚本
 * 在将来加了外键后依然可用。
 * 表名一律写全限定名（`库`.`表`），因为连接没有指定默认库。
 */
async function cleanup(conn) {
  const counts = {};
  const targets = [
    ['learning_record', 'DELETE FROM `tj_learning`.`learning_record` WHERE user_id = ?'],
    ['learning_lesson', 'DELETE FROM `tj_learning`.`learning_lesson` WHERE user_id = ?'],
    ['order_detail', 'DELETE FROM `tj_trade`.`order_detail` WHERE user_id = ?'],
    ['order', 'DELETE FROM `tj_trade`.`order` WHERE user_id = ?'],
    ['pay_order', 'DELETE FROM `tj_pay`.`pay_order` WHERE biz_user_id = ?'],
    ['mp_account', 'DELETE FROM `tj_user`.`mp_account` WHERE id = ?'],
  ];
  for (const [label, sql] of targets) {
    const [result] = await conn.query(sql, [TEST_ACCOUNT_ID]);
    counts[label] = result.affectedRows;
  }
  return counts;
}

async function main() {
  const secret = process.env.JWT_SECRET;
  const issuer = process.env.JWT_ISSUER || 'tj-mp-server';
  if (!secret) {
    console.log('❌ .env 里没有 JWT_SECRET，无法签测试 token');
    process.exit(1);
  }

  let conn;
  try {
    conn = await mysql.createConnection(db);
  } catch (e) {
    console.log(`❌ 无法连接 MySQL（${e.code}）：${e.message}`);
    console.log('   本脚本需要真实数据库，请先启动 MySQL/Redis 并执行 node scripts/migrate.mjs');
    process.exit(1);
  }

  // 先清一遍：上次跑崩了留下的残留
  await cleanup(conn);

  const token = mintToken({ accountId: TEST_ACCOUNT_ID, userId: TEST_ACCOUNT_ID, secret, issuer });
  const MYSQL_DB_COURSE = process.env.MYSQL_DB_COURSE || 'tj_course';

  try {
    section('0) 准备测试账号（写入本服务自己的 mp_account 表）');
    await conn.query(
      'INSERT INTO `tj_user`.`mp_account` (id, openid, cell_phone, name, gender, status, last_login_time) VALUES (?, NULL, NULL, ?, 1, 1, NOW())',
      [TEST_ACCOUNT_ID, TEST_NAME]
    );
    check('测试账号已创建', true, `id=${TEST_ACCOUNT_ID}`);

    section('1) 公开读接口：课程列表（真实读 tj_course.course）');
    {
      const r = await api('/api/course/list?pageNo=1&pageSize=5');
      check('HTTP 200', r.status === 200, `实际 ${r.status} ${r.text.slice(0, 200)}`);
      check('信封 code=200', r.json?.code === 200);
      const page = r.json?.data;
      check('返回分页结构', page && typeof page.total === 'number' && Array.isArray(page.list));
      check('有真实课程数据', (page?.total ?? 0) > 0, `total=${page?.total}`);
      const first = page?.list?.[0];
      if (first) {
        check('course.id 是字符串（雪花/BIGINT 不丢精度）', typeof first.id === 'string');
        check('price 是分为单位的整数', Number.isInteger(first.price), `price=${first.price}`);
        check('priceText 已格式化', /^\d+\.\d{2}$/.test(first.priceText ?? ''), `priceText=${first.priceText}`);
        console.log(`     示例：${first.id} ${first.name} ¥${first.priceText}（${first.price} 分）`);
      }
      check('列表不含下架课程', (page?.list ?? []).every((c) => c.status === 2));
    }

    section('2) 课程详情 + 章节目录 + 分类树 + 讲师');
    {
      const list = await api('/api/course/list?pageSize=1');
      const courseId = list.json?.data?.list?.[0]?.id;
      const r = await api(`/api/course/detail/${courseId}`);
      check('课程详情 HTTP 200', r.status === 200, `实际 ${r.status} ${r.text.slice(0, 200)}`);
      const d = r.json?.data;
      check('含分类名对象', d?.categories && typeof d.categories === 'object');
      check('含讲师数组（可能为空）', Array.isArray(d?.teachers));
      check('含章节树数组', Array.isArray(d?.catalogues));
      check('未登录时 purchased=false', d?.purchased === false);
      if (d?.catalogues?.length) {
        const chapter = d.catalogues[0];
        check('章节点带 children 数组', Array.isArray(chapter.children));
        console.log(`     示例：章「${chapter.name}」下 ${chapter.children.length} 节`);
      }

      const c = await api(`/api/course/detail/${courseId}/catalogues`);
      check('单独的目录接口可用', c.status === 200 && Array.isArray(c.json?.data));

      const t = await api('/api/course/categories/tree');
      check('分类树 HTTP 200', t.status === 200);
      check('分类树非空', Array.isArray(t.json?.data) && t.json.data.length > 0, `count=${t.json?.data?.length}`);
      const cat = t.json?.data?.[0];
      if (cat) console.log(`     示例：一级分类「${cat.name}」下 ${cat.children?.length ?? 0} 个二级`);

      const flat = await api('/api/course/categories?level=1');
      check('扁平分类可按 level 筛选', flat.status === 200 && Array.isArray(flat.json?.data));

      const detail404 = await api('/api/course/detail/999999999999');
      check('不存在的课程返回 404 信封', detail404.status === 404 && detail404.json?.code === 404);
    }

    section('3) 搜索（LIKE 复用课程表）+ 热门词（Redis 周榜/兜底）');
    {
      /**
       * ⚠️ 关键词**从库里现取**，不要写死。
       * 写死一个词（例如「课程」）时，只要种子数据里没有同名课程，
       * 这条用例就会以"命中 0 条"通过 —— 看起来是绿的，实际上
       * 搜索链路一次都没被真正走到。这里改成：取一门上架课程名字的前两个字，
       * 再断言**必须命中至少 1 条**，这样搜索真的被验证了。
       */
      const [anyCourse] = await conn.query(
        `SELECT name FROM \`${MYSQL_DB_COURSE}\`.course WHERE deleted = 0 AND status = 2 AND name IS NOT NULL AND name <> '' LIMIT 1`
      );
      if (check('库里有可用于搜索的课程名', anyCourse.length > 0)) {
        const keyword = String(anyCourse[0].name).slice(0, 2);
        const r = await api(`/api/search/courses?key=${encodeURIComponent(keyword)}`);
        check('搜索 HTTP 200', r.status === 200, r.text.slice(0, 200));
        check('搜索返回分页结构', Array.isArray(r.json?.data?.list));
        check(
          `关键词「${keyword}」命中 ≥1 条（确实走通了 LIKE 查询）`,
          (r.json?.data?.total ?? 0) >= 1 && (r.json?.data?.list ?? []).length >= 1,
          `total=${r.json?.data?.total}`
        );
        // 命中项里每一条都必须真的含这个关键词，否则就是 LIKE 拼接出了问题
        check(
          '命中结果确实包含关键词',
          (r.json?.data?.list ?? []).every((c) => String(c.name).includes(keyword))
        );
      }

      const empty = await api('/api/search/courses?key=');
      check('空关键词被拒绝（不返回全表）', empty.status === 400, `实际 ${empty.status}`);

      const hot = await api('/api/search/hot?limit=5');
      check('热门词 HTTP 200', hot.status === 200);
      check('热门词返回非空（Redis 挂了也有兜底词）', Array.isArray(hot.json?.data?.list) && hot.json.data.list.length > 0);

      const scored = await api('/api/search/hot?limit=3&withScore=true');
      check('带权重版本可用', scored.status === 200 && Array.isArray(scored.json?.data?.scored));

      // 通配符注入防护：% 应被转义成字面量，不能命中全表
      const wildcard = await api('/api/search/courses?key=%25');
      check('LIKE 通配符已被转义（搜 % 不会命中全表）', (wildcard.json?.data?.total ?? -1) !== (await api('/api/course/list?pageSize=1')).json?.data?.total, `total=${wildcard.json?.data?.total}`);
    }

    section('4) 认证：token 校验链路（自己签发、自己验证）');
    {
      const noToken = await api('/api/auth/me');
      check('无 token → 401', noToken.status === 401, `实际 ${noToken.status}`);

      const badToken = await api('/api/auth/me', { token: 'a.b.c' });
      check('伪造 token → 401', badToken.status === 401);

      const badSig = await api('/api/auth/me', { token: mintToken({ accountId: TEST_ACCOUNT_ID, userId: TEST_ACCOUNT_ID, secret: 'x'.repeat(64), issuer }) });
      check('密钥不对的 token → 401', badSig.status === 401);

      const badIss = await api('/api/auth/me', { token: mintToken({ accountId: TEST_ACCOUNT_ID, userId: TEST_ACCOUNT_ID, secret, issuer: 'someone-else' }) });
      check('签发方不匹配的 token → 401', badIss.status === 401);

      const me = await api('/api/auth/me', { token });
      check('有效 token → 200', me.status === 200, me.text.slice(0, 200));
      check('返回自己的账号', me.json?.data?.accountId === TEST_ACCOUNT_ID, `accountId=${me.json?.data?.accountId}`);
      check('userId 已解析（无手机号时等于账号 id）', me.json?.data?.userId === TEST_ACCOUNT_ID);
      check('linked=false（没关联主站账号）', me.json?.data?.linked === false);
      check('响应里没有 openid 之外的敏感字段泄露（无密码/密钥字段）', !JSON.stringify(me.json).match(/password|secret|apiKey/i));
    }

    section('5) 个人资料：读取 + 更新（PATCH 语义）');
    {
      const g = await api('/api/profile', { token });
      check('读取资料 HTTP 200', g.status === 200, g.text.slice(0, 200));
      check('含 missingFields 提示', Array.isArray(g.json?.data?.missingFields));

      const u = await api('/api/profile', { token, method: 'PUT', body: { name: '小程序冒烟', gender: 2, city: '北京' } });
      check('更新资料 HTTP 200', u.status === 200, u.text.slice(0, 300));
      check('返回更新过的字段列表', Array.isArray(u.json?.data?.updated) && u.json.data.updated.includes('name'));

      const g2 = await api('/api/profile', { token });
      check('更新已持久化', g2.json?.data?.name === '小程序冒烟', `name=${g2.json?.data?.name}`);
      check('未传的字段没被清空（PATCH 语义）', g2.json?.data?.gender === 2);

      const badField = await api('/api/profile', { token, method: 'PUT', body: { status: 0 } });
      check('未知字段被拒绝（不能改 status/link_user_id）', badField.status === 400, `实际 ${badField.status}`);

      const badEmail = await api('/api/profile', { token, method: 'PUT', body: { email: 'not-an-email' } });
      check('邮箱格式校验生效', badEmail.status === 400);

      const badIcon = await api('/api/profile', { token, method: 'PUT', body: { icon: 'javascript:alert(1)' } });
      check('头像必须是 http(s)（挡掉 javascript: 协议）', badIcon.status === 400);
    }

    section('6) 下单：免费课程下单即开通 → 我的课程 → 上报进度 → 我的订单');
    let orderId = null;
    let courseId = null;
    {
      // 找一门**免费**课程（free=1 且 price=0），避免走支付
      const [freeRows] = await conn.query(
        `SELECT id, name, valid_duration FROM \`${MYSQL_DB_COURSE}\`.course WHERE deleted = 0 AND status = 2 AND free = 1 AND price = 0 LIMIT 1`
      );
      if (freeRows.length === 0) {
        check('库里有免费课程可用于测试', false, '没有 free=1 且 price=0 的已上架课程，跳过下单验证');
      } else {
        courseId = String(freeRows[0].id);
        console.log(`     使用免费课程：${courseId} ${freeRows[0].name}`);

        const created = await api('/api/order/create', { token, method: 'POST', body: { courseIds: [courseId] } });
        check('下单 HTTP 200', created.status === 200, created.text.slice(0, 300));
        orderId = created.json?.data?.id;
        check('返回 needPay=false（免费课不生成待支付单）', created.json?.data?.needPay === false);
        check('订单金额为 0', created.json?.data?.totalAmount === 0);
        check('订单状态=已支付(2)', created.json?.data?.status === 2, `status=${created.json?.data?.status}`);
        check('订单明细含课程名', Array.isArray(created.json?.data?.details) && created.json.data.details.length === 1);

        const again = await api('/api/order/create', { token, method: 'POST', body: { courseIds: [courseId] } });
        check('重复购买被拒绝（409）', again.status === 409, `实际 ${again.status} ${again.text.slice(0, 200)}`);

        const notFound = await api('/api/order/create', { token, method: 'POST', body: { courseIds: ['999999999999'] } });
        check('不存在的课程 → 404', notFound.status === 404, `实际 ${notFound.status}`);

        const emptyOrder = await api('/api/order/create', { token, method: 'POST', body: { courseIds: [] } });
        check('空课程列表被校验拦下', emptyOrder.status === 400, `实际 ${emptyOrder.status}`);

        const mine = await api('/api/learning/my-courses', { token });
        check('我的课程 HTTP 200', mine.status === 200, mine.text.slice(0, 300));
        const lesson = mine.json?.data?.list?.find((x) => x.courseId === courseId);
        check('刚下单的课程已出现在我的课程里', Boolean(lesson), `list=${JSON.stringify(mine.json?.data?.list?.map((x) => x.courseId))}`);
        if (lesson) {
          check('进度初始为 0%', lesson.progressPercent === 0, `progress=${lesson.progressPercent}`);
          check('progressPercent 是 0~100 的整数', Number.isInteger(lesson.progressPercent));
        }

        const inProgress = await api('/api/learning/my-courses?status=0', { token });
        check('可按状态筛选（0=未学习）', inProgress.status === 200 && Array.isArray(inProgress.json?.data?.list));

        // 找一个小节来上报进度
        const [sections] = await conn.query(
          `SELECT id FROM \`${MYSQL_DB_COURSE}\`.course_catalogue WHERE course_id = ? AND deleted = 0 AND type IN (2,3) ORDER BY c_index LIMIT 1`,
          [courseId]
        );
        if (sections.length > 0) {
          const sectionId = String(sections[0].id);
          const rep = await api('/api/learning/progress', {
            token,
            method: 'POST',
            body: { courseId, sectionId, moment: 30, finished: true },
          });
          check('上报进度 HTTP 200', rep.status === 200, rep.text.slice(0, 300));
          check('已完成小节数 >= 1', (rep.json?.data?.learnedSections ?? 0) >= 1, `learned=${rep.json?.data?.learnedSections}`);
          check('finished 被记为 true', rep.json?.data?.finished === true);

          // 反向上报：拖回开头不应把 finished 改回 false
          const back = await api('/api/learning/progress', {
            token,
            method: 'POST',
            body: { courseId, sectionId, moment: 0, finished: false },
          });
          check('已完成状态不会被回退（拖回开头仍为 finished）', back.json?.data?.finished === true, `finished=${back.json?.data?.finished}`);

          const prog = await api(`/api/learning/progress/${courseId}`, { token });
          check('进度明细 HTTP 200', prog.status === 200, prog.text.slice(0, 300));
          check('进度明细含小节记录', Array.isArray(prog.json?.data?.sections) && prog.json.data.sections.length > 0);
        } else {
          check('该课程有可用于测试的小节', false, '课程没有 type=2/3 的目录，跳过进度上报验证');
        }

        // 越权：别人的课程进度应该被拒绝
        const forbidden = await api('/api/learning/progress/999999999999', { token });
        check('读别人的课程进度被拒绝（403/404）', [403, 404].includes(forbidden.status), `实际 ${forbidden.status}`);

        const orders = await api('/api/order/list', { token });
        check('我的订单 HTTP 200', orders.status === 200, orders.text.slice(0, 300));
        check('订单列表包含刚下的单', (orders.json?.data?.list ?? []).some((o) => o.id === orderId));

        const detail = await api(`/api/order/detail/${orderId}`, { token });
        check('订单详情 HTTP 200', detail.status === 200);
        check('订单详情含课程明细', (detail.json?.data?.details ?? []).length === 1);
      }
    }

    section('7) 支付：缺凭据时给出明确错误（而不是 500 堆栈）');
    {
      const readiness = await api('/api/pay/readiness');
      check('能力自检无需登录', readiness.status === 200, `实际 ${readiness.status}`);
      check('列出缺失的环境变量名', Array.isArray(readiness.json?.data?.missing) && readiness.json.data.missing.includes('WXPAY_API_KEY'), JSON.stringify(readiness.json?.data));

      const prepay = await api('/api/pay/prepay', { token, method: 'POST', body: { orderId: orderId ?? '1' } });
      check('预下单返回 503（服务端未配置）', prepay.status === 503, `实际 ${prepay.status} ${prepay.text.slice(0, 200)}`);
      check('错误信息说明缺哪一项且无堆栈', /未配置微信支付凭据/.test(prepay.json?.msg ?? '') && !/\bat \w+ \(/.test(prepay.text), prepay.json?.msg);
    }

    section('8) 请求签名：确认小程序端**已彻底不做**（决策已变更，这是回归保护）');
    {
      // 背景：上一轮按"小程序也做请求签名（ES256）"实现过 /api/auth/sign-keys 与
      // 验签中间件，后来明确决定不做（论证见 docs/why-no-request-signing.md）。
      // 这一节不是"测签名能用"，而是**测签名相关入口真的不存在了** ——
      // 防止将来有人把代码从 git 历史里捡回来又接上，让小程序端莫名其妙 401。
      const reg = await api('/api/auth/sign-keys', {
        token,
        method: 'POST',
        body: { keyId: 'smoke-test-key-0001', publicKey: 'AAAA', algorithm: 'ES256' },
      });
      check('POST /api/auth/sign-keys 已不存在 → 404', reg.status === 404, `实际 ${reg.status} ${reg.text.slice(0, 200)}`);

      const list = await api('/api/auth/sign-keys', { token });
      check('GET /api/auth/sign-keys 已不存在 → 404', list.status === 404, `实际 ${list.status}`);

      const one = await api('/api/auth/sign-keys/smoke-test-key-0001');
      check('GET /api/auth/sign-keys/:keyId 已不存在 → 404', one.status === 404, `实际 ${one.status}`);

      // 带上签名头也必须被**忽略**（而不是被拒）：既然不做签名，
      // 服务端就不该对外来的 X-Tj-* 头有任何反应 —— 那才叫"真的删干净了"。
      const withSignHeaders = await fetch(`${BASE}/api/auth/me`, {
        method: 'GET',
        headers: {
          connection: 'close',
          authorization: `Bearer ${token}`,
          'x-tj-key-id': 'smoke-test-key-0001',
          'x-tj-timestamp': Math.floor(Date.now() / 1000).toString(),
          'x-tj-nonce': randomUUID().replace(/-/g, ''),
          'x-tj-signature': 'not-a-real-signature',
        },
      });
      check('携带伪造签名头仍按普通请求放行（签名链路已移除）', withSignHeaders.status === 200, `实际 ${withSignHeaders.status}`);

      const health = await api('/health');
      check('健康检查不再暴露 signEnforce 开关', health.json?.data?.features?.signEnforce === undefined, JSON.stringify(health.json?.data?.features));
      const cfg = await api('/api/auth/config-status');
      check('config-status 不再暴露 signEnforce 开关', cfg.json?.data?.signEnforce === undefined, JSON.stringify(cfg.json?.data));
    }

    section('9) 登出：token 被拉黑后不能再使用');
    {
      const before = await api('/api/auth/me', { token });
      check('登出前可用', before.status === 200);
      const out = await api('/api/auth/logout', { token, method: 'POST' });
      check('登出 HTTP 200', out.status === 200, out.text.slice(0, 200));
      const after = await api('/api/auth/me', { token });
      check('登出后同一 token → 401', after.status === 401, `实际 ${after.status}`);
    }
  } finally {
    section('10) 清理测试数据');
    const counts = await cleanup(conn);
    for (const [key, value] of Object.entries(counts)) {
      console.log(`  删除 ${key}: ${value} 行`);
    }
    // 确认清干净了
    const [left] = await conn.query('SELECT COUNT(*) AS c FROM `tj_user`.`mp_account` WHERE id = ?', [TEST_ACCOUNT_ID]);
    // ⚠️ 必须 Number() 转换再比：连接开了 bigNumberStrings，COUNT(*) 是 BIGINT，
    //    回来的是字符串 '0'，用 `=== 0` 判断会永远为 false。
    //    （这正是上面那个"id 精度"问题的同一类陷阱：类型不对，逻辑再对也白搭。）
    check('mp_account 里已无测试账号', Number(left[0].c) === 0, `剩余 ${left[0].c}`);
    await conn.end();
  }

  section('汇总');
  console.log(`  通过：${passed}    失败：${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.log(`\n❌ 脚本异常：${e?.stack ?? e}`);
  process.exit(1);
});
