# tj-mp-server · 天机学堂小程序独立后端

天机学堂**小程序端专用**的后端服务：**Elysia + Node.js + cluster 多进程**。

它**不经过** Java 网关，**直连**共享的 MySQL / Redis，并**自己签发、自己验证** token。
小程序 `TJ_Project_Mp` 直接打这个服务（上线后配 HTTPS 域名即可）。

> 为什么是这个形态、和 Java 侧的边界在哪 —— 见 [`docs/architecture.md`](docs/architecture.md) 与
> [`docs/diff-vs-java.md`](docs/diff-vs-java.md)。接口清单见 [`docs/api.md`](docs/api.md)。

---

## 一、30 秒跑起来

```bash
pnpm install
cp .env.example .env          # Windows: copy .env.example .env
#  ⚠️ .env 里 JWT_SECRET 必填（至少 32 字符），留空服务会**拒绝启动**
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"   # 生成一个填进去

# 依赖（MySQL 8 / Redis 7）。已有实例可跳过这一步
docker compose -f ../TJ_Project_Api/docker/docker-compose.yaml up -d tj-mysql tj-redis

# 建本服务自己的表（只加 mp_account，不改 Java 侧结构）
# 前提：tj_user 等 5 个库要先存在，建库语句见 db/migrations/001_mp_tables.sql 头部注释
# ⚠️ Windows 下 PowerShell 的 `<` 重定向会把 UTF-8 当 ANSI 读、中文会乱码入库，
#    用 cmd 包一层，或改用 MySQL 客户端手动 source
cmd /c "docker exec -i tj-mysql mysql -uroot -proot --default-character-set=utf8mb4 < db/migrations/001_mp_tables.sql"
pnpm run build
pnpm run start                # cluster 多进程启动
```

验证：

```bash
node scripts/verify-cluster.mjs    # 健康检查 + 多 worker 分发 + 错误路径（不需要登录）
node scripts/verify-api.mjs        # 全链路冒烟（会真的读写库，结束后自动清理）
```

`scripts/verify-api.mjs` 需要数据库已就绪；`verify-cluster.mjs` 不需要。

---

## 二、运行形态

| 命令 | 形态 | 用途 |
|:--|:--|:--|
| `pnpm run dev` | `tsx watch src/index.ts` | 开发（**仍然是 cluster**，改代码自动重启） |
| `pnpm run dev:single` | `tsx watch src/worker.ts` | 开发（单进程，断点/日志只有一份，最省心） |
| `pnpm run build` | `tsc` → `dist/` | 构建 |
| `pnpm run start` | `node dist/index.js` | 生产（cluster，`WEB_CONCURRENCY` 个 worker） |
| `pnpm run start:single` | `node dist/worker.js` | 单进程生产（小内存机器 / 容器限 1 核） |
| `pnpm run typecheck` | `tsc --noEmit` | 只做类型检查 |

### cluster 与端口共享（**这里是唯一一个"按平台降级"的地方，务必看懂**）

主进程负责三件事：fork N 个 worker、worker 崩溃后退避重启（并识别崩溃循环后放弃）、
把退出信号转成优雅关闭。

端口共享有两条路，`MP_PORT_SHARING` 控制：

| 值 | 行为 | 适用 |
|:--|:--|:--|
| `auto`（默认） | 启动时探测平台是否支持 `SO_REUSEPORT`，支持就用 `reuseport`，否则降级 `proxy` | 通用 |
| `reuseport` | 每个 worker 监听**同一个**端口，内核做负载均衡，**零转发开销** | Linux / macOS |
| `proxy` | 每个 worker 监听 `127.0.0.1` 随机端口，主进程在对外端口做**轮询反向代理** | Windows（被迫） |

**Windows 上必须用 `proxy`**，这不是配置问题而是平台限制，两条实测证据
（当时的复现脚本 `scripts/probe-*.mjs` 已随"移除脚本"删掉，结论保留 ——
它们记录的是 libuv 与 `node:cluster` 的平台行为，不随脚本消失）：

1. `listen({ port, reusePort: true })` → **ENOTSUP**。libuv 根本没在 Windows 上实现 `UV_TCP_REUSEPORT`。
2. 退而用 `node:cluster` 的句柄共享：4 个 worker 全部 listen 成功（没有 `EADDRINUSE`），
   但打 12 次请求**全部落在同一个 pid** —— `SCHED_NONE` 与 `SCHED_RR` 两种策略都一样。
   也就是说 Windows 上 cluster 的"连接分发"实际不发生。

所以 Windows 上要真正吃满多核，只能由主进程转发一层。这个降级是**自动**的，
且会在启动日志与 `/health` 的 `portSharing` 字段里**明确写出当前真实生效的形态** ——
不会有"以为在用 reusePort 其实没有"的错觉。

> 生产部署建议 Linux + `MP_PORT_SHARING=reuseport`，把这一层转发也省掉。

---

## 三、配置（`.env`）

完整的可配项与说明见 [`.env.example`](.env.example)（**不含任何真实凭据**）。要点：

| 变量 | 必填 | 说明 |
|:--|:--|:--|
| `PORT` / `HOST` | 否 | 默认 `8080` / `0.0.0.0`。cluster 下所有 worker 共享这一个对外端口 |
| `WEB_CONCURRENCY` | 否 | worker 数。默认 `min(CPU核数, 8)`；设 `1` = 完全绕开 cluster |
| `MP_PORT_SHARING` | 否 | `auto` / `reuseport` / `proxy`，见上一节 |
| `LOG_LEVEL` | 否 | `debug` / `info` / `warn` / `error` |
| `JWT_SECRET` | **是** | ≥32 字符，否则**拒绝启动** |
| `JWT_EXPIRE_SECONDS` | 否 | 访问令牌有效期，默认 **1800（30 分钟）**。⚠️ 曾默认 7 天，理由见 `docs/architecture.md` 第十节 |
| `JWT_REFRESH_EXPIRE_SECONDS` | 否 | refresh 会话有效期，默认 **2592000（30 天）**。必须大于上面的值 |
| `RATE_LIMIT_*` | 否 | 限流开关/阈值/降级策略，**默认开启**（登录 10/分+60/时，读 240/分，写 60/分）。理由见 `.env.example` |
| `MYSQL_*` | 否 | 默认 `root@127.0.0.1:3306`；`MYSQL_DB_*` 配分库名 |
| `MYSQL_POOL_SIZE` / `MYSQL_CONNECT_TIMEOUT_MS` | 否 | 默认 `5` / `3000`。⚠️ **每个 worker 各持一个池**，worker 数 × 池大小 = 实际连接数 |
| `REDIS_*` | 否 | 默认 `127.0.0.1:6379` 无密码 |
| `WX_MINIAPP_APPID` / `WX_MINIAPP_SECRET` | 否 | 不填**不影响启动**；打微信登录会得到"服务端未配置微信凭据"的明确 503 |
| `WXPAY_*` | 否 | 同上，不填时 `POST /api/pay/prepay` 返回明确 503 并列出缺哪几项 |
| `PAGE_SIZE_*` / `ORDER_PAY_TIMEOUT_MINUTES` / `MP_USER_AUTO_CREATE` | 否 | 业务阈值，都能在 `.env` 里调 |

**为什么 `WX_MINIAPP_*` 不是必填**：服务必须能在"还没来得及配凭据"的情况下正常起来，
并由 `/health` 区分"服务挂了"和"依赖/凭据没配"。把凭据做成必填会导致部署顺序被绑死。

### 关于请求签名：本项目**刻意不做**

`.env` 里**没有** `SIGN_ENFORCE` 之类的开关，代码里也没有验签中间件 —— 这是决策，不是遗漏。
详细论证（为什么 DPoP 类签名在小程序上防护价值归零）见
[`docs/why-no-request-signing.md`](docs/why-no-request-signing.md)。

---

## 四、接口一览

统一响应信封（**与 Java 侧 `R<T>` 完全一致**，前端一套解包逻辑即可）：

```json
{ "code": 200, "msg": "OK", "data": { }, "requestId": "ff6d66d7f618f000" }
```

`🔒` = 需要 `Authorization: Bearer <token>`；`👤` = 可选登录（登录后信息更全）。

### 运维

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| GET | `/` | 服务说明（含当前 worker pid 与端口共享形态） |
| GET | `/health` | 综合健康检查：**返回处理该请求的 worker pid**、MySQL/Redis/迁移状态、功能开关 |
| GET | `/health/live` | 存活探针（不碰任何依赖，供 `livenessProbe`） |
| GET | `/health/ready` | 就绪探针（依赖不可用 → **HTTP 503**，供 `readinessProbe`） |
| GET | `/version` | 版本与进程信息 |

### 认证 `/api/auth`

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| POST | `/wx-login` | `wx.login()` 的 `code` 换 openid → 签发**一对**令牌（`token` + `refreshToken`） |
| POST | `/phone-login` | `getPhoneNumber` 的 `code` 一键登录 |
| POST | `/refresh` | 用 `refreshToken` 换新的一对（**一次性轮换**；同一个用第二次 → 判定重放 → **吊销整条会话链**） |
| GET | `/config-status` | 前端预检：微信/支付凭据配了没、两种 token 的有效期 |
| GET | `/me` 🔒 | 当前账号 |
| POST | `/logout` 🔒 | 拉黑当前 access token + **吊销 refresh 会话**（不带 `refreshToken` 时吊销该账号全部会话） |
| GET | `/accounts/:accountId` 👤 | 按 id 查账号状态（**运维排查用**，只返回 4 个非敏感字段） |

> ⚠️ 前端并发 401 必须**单飞**（同一时刻只发一次刷新），否则自己把自己踢下线 ——
> 原因与做法见 `docs/api.md` 的 1.2 节。

### 课程 `/api/course`

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| GET | `/list` | 分页列表，支持 `categoryId` / `courseType` / `free` / `sort` |
| GET | `/detail/:id` 👤 | 详情（分类名、讲师、章节目录；登录后多 `purchased`） |
| GET | `/detail/:id/catalogues` | 只要目录（前端折叠面板按需拉取） |
| GET | `/categories` | 扁平分类（可按 `parentId` / `level` 筛） |
| GET | `/categories/tree` | 分类树（最多三级） |
| GET | `/recommend/:kind` | 推荐位：`best` / `new` / `free` |

### 搜索 `/api/search`

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| GET | `/courses` | 关键词搜索（`key` 必填，`%`/`_` 已转义不会命中全表） |
| GET | `/hot` | 热门词（Redis 周榜；Redis 挂了返回内置兜底词） |

> ⚠️ 当前的"搜索"是 `course.name LIKE`，**不是** Java 侧的 ES 全文检索。
> 这是刻意的取舍（见 `docs/architecture.md`），不要误以为搜索已经做完了。

### 学习 `/api/learning` 🔒

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| GET | `/my-courses` | 我的课程（`status` 1=在学 / 2=已学完） |
| GET | `/progress/:courseId` | 某门课的进度明细 |
| POST | `/progress` | 上报进度（播放器定时调用） |

### 订单 `/api/order` 🔒

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| POST | `/create` | 下单。⚠️ **不接受前端传的金额**，价格一律以库为准 |
| GET | `/list` | 我的订单（可按 `status` 筛） |
| GET | `/detail/:id` | 订单详情（含明细） |
| POST | `/close/:id` | 关闭订单（仅待支付可关） |

### 个人资料 `/api/profile` 🔒

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| GET | `/` | 查询（附带 `missingFields`，前端直接拿来渲染"完善资料"引导） |
| PUT | `/` | 更新。路径用 `PUT`（贴合前端习惯）但**语义是 PATCH**（只更新显式传了的字段） |

### 支付 `/api/pay`

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| GET | `/readiness` | 能力自检（无需登录，只返回"缺哪几个环境变量名"，不含密钥内容） |
| POST | `/prepay` 🔒 | 微信 V2 统一下单 + 二次签名 |
| GET | `/status` 🔒 | 查询支付状态（客户端轮询兜底，回调可能延迟） |
| POST | `/notify/wx` | 微信支付结果回调（**XML 报文 + API 密钥验签**，微信不可能带我们的 token） |

> ⚠️ **不要给 `/notify/wx` 加 `body` schema。** 验签需要请求体**原文**；
> Elysia 一旦解析 body 就会消费掉流，签名将**永久**校验失败，而报错只会是"签名校验失败"。
> 这条约束写在 `src/routes/pay.ts` 的文件头。

---

## 五、与 Java 侧的边界

| 维度 | 本服务（Elysia） | Java 侧（Spring Cloud） |
|:--|:--|:--|
| 小程序请求路径 | **直连本服务**，不经网关 | 网关 `StripPrefix=1` 后转发 |
| token | **自己签发、自己验证**（HS256 + `JWT_ISSUER`） | Java 自己的一套（互不认可） |
| 封装的响应 | `{code,msg,data,requestId}` —— **刻意与 `R<T>` 一致** | `R<T>` 同形 |
| 数据 | **直连共享 MySQL/Redis**，只读 Java 的表 | 自己的库表 |
| 写的表 | **只有 `tj_user.mp_account`** + 业务表 `tj_learning.*` / `tj_trade.*` / `tj_pay.*` | 自己的全部表 |
| 已有小程序登录/支付实现 | 本服务独立实现 | `tj-auth` 的 `POST /v2/accounts/wx/login`、`tj-pay` 等 **保留不动**（留作学习） |

**要点**：两边的小程序接口是**各自独立**的，不是"一个主一个备"。
Java 侧那套保留但没有被本服务调用，也没有被删除 —— 用户明确要求留着学习。
两边的 `out_trade_no` 命名空间分开（各自雪花 id），所以同时跑不会互相抢单；
但**同一个业务订单不要两边都发起支付**。

详见 [`docs/diff-vs-java.md`](docs/diff-vs-java.md)。

---

## 六、目录结构

```
src/
  index.ts          cluster 主进程：fork / 崩溃重启 / 代理 / 信号转发
  worker.ts         worker：起 Elysia、监听、优雅关闭
  app.ts            Elysia 装配（插件 + 路由），不碰数据库、不做启动校验
  config/env.ts     全项目**唯一**读 process.env 的地方 + 启动期校验
  routes/           薄路由：只用 TypeBox 校验入参 + 调 service + 包信封
  services/         业务规则（唯一能改业务的地方）
  db/               mysql.ts（连接池 + 参数化助手）/ redis.ts（快速失败 + 降级）
  middleware/       auth.ts（登录态）/ context.ts（requestId + reply）/ errors.ts（全局错误）
                    ratelimit.ts（Redis 计数限流：IP + 账号双维度 / 429 + Retry-After）
  utils/            jwt / client-ip / wxpay-sign / xml / http / errors / cast / logger / response / snowflake
db/migrations/      本服务自己的建表脚本（只加表，不改 Java 侧结构）
scripts/            verify-*.mjs（验收：api / cluster / refresh / ratelimit）
                    lib/harness.mjs = 验收脚本的公共脚手架（断言/请求/假微信）
docs/               架构、接口、与 Java 的差异、为什么不做请求签名（含证书固定为何做不到）
```

## 七、验收门禁

```bash
pnpm run typecheck                 # 必须 0 错误
pnpm run build                     # 必须通过
node scripts/verify-cluster.mjs    # 多 worker 分发 + 错误路径（不需要依赖）
node scripts/verify-api.mjs        # 全链路冒烟 86 项断言（需要 MySQL/Redis + 已迁移）
```

安全加固的两组专项实测（都需要服务端已启动，用法写在各自文件头）：

```bash
# refresh 轮换 / 重放检测 / 登出吊销 / 并发刷新语义
#   服务端要带假微信入口并把访问令牌 TTL 调到最小可配值（60 秒）：
#   JWT_EXPIRE_SECONDS=61, WX_MINIAPP_APPID/SECRET 任意值,
#   WX_CODE2SESSION_URL=http://127.0.0.1:18081/jscode2session
node scripts/verify-refresh.mjs http://127.0.0.1:8080

# 限流：429 + Retry-After、多 worker 计数共享、登录类更严、伪造 XFF 不能逃逸
#   服务端要把阈值调小（RATE_LIMIT_READ_PER_MINUTE=12 等，见文件头）
node scripts/verify-ratelimit.mjs http://127.0.0.1:8080            # 第 1~3 节
#   Redis 故障策略要单独跑（脚本不会替你去停 Redis）：
#   docker stop <redis> ; node scripts/verify-ratelimit.mjs --only=4 ; docker start <redis>
```

`verify-api.mjs` 会真的写库（用固定测试账号 `999999999999999999`，结束后连自己建的行一起删干净）；
`verify-refresh.mjs` 会写一行 mock 账号（`openid=mock-openid-verify-refresh`）并在结束时删除。
