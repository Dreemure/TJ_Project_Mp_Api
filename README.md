# tj-mp-api · 天机学堂小程序 BFF

天机学堂**小程序端专用 BFF**：**Elysia + Node.js**。

小程序只访问本服务。BFF 自己负责微信登录、短 TTL 会话、刷新轮换、限流和移动端展示模型；
课程、搜索、学习、订单、支付、用户资料统一通过 Java 网关访问领域服务。BFF 不直接查询
Java 的业务表。

唯一保留的数据层写入是 `tj_user.mp_account`：Java 用户表没有 openid/unionid，纯微信用户
必须由小程序身份域单独承载。BFF 专用 Redis 保存刷新会话、令牌吊销记录、限流计数和微信凭据缓存。

> 为什么是这个形态、和 Java 侧的边界在哪 —— 见 [`docs/architecture.md`](docs/architecture.md) 与
> [`docs/diff-vs-java.md`](docs/diff-vs-java.md)。接口清单见 [`docs/api.md`](docs/api.md)。

---

## 一、启动与验证

BFF 随后端的 [Kubernetes 部署](../TJ_Project_Api/docs/deployment/kubernetes.md) 启动。集群的 Job 自动创建 `mp_account` 表，配置由 `mp-api-config` 和 `mp-api-secret` 提供。访问 BFF 时先转发端口：

~~~powershell
kubectl -n tj port-forward svc/tj-mp-api 8080:8080
~~~

另开终端查看 `http://localhost:8080/health/ready`。开发 BFF 代码时可使用 `pnpm run dev`，通过端口转发连接学习集群的 MySQL、专用 Redis 和网关，并按 [.env.example](.env.example) 配置本地环境。 `JWT_SECRET` 至少 32 字符，`GATEWAY_JWT_PRIVATE_KEY_PATH` 指向与 auth 公钥配对的私钥。

~~~bash
pnpm install
pnpm run verify:openapi
node scripts/verify-cluster.mjs
~~~

多 worker 验证需要用多 worker 模式启动开发实例。小程序完整业务验证还需要 Java 服务和合法微信凭据。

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
| `RATE_LIMIT_*` | 否 | 限流开关/阈值/降级策略，**默认开启**（验证码 10/分、登录 10/分+60/时、读 240/分、写 60/分）。理由见 `.env.example` |
| `MYSQL_*` | 否 | 默认 `root@127.0.0.1:3306`；`MYSQL_DB_*` 配分库名 |
| `MYSQL_POOL_SIZE` / `MYSQL_CONNECT_TIMEOUT_MS` | 否 | 默认 `5` / `3000`。⚠️ **每个 worker 各持一个池**，worker 数 × 池大小 = 实际连接数 |
| `REDIS_URL` / `REDIS_*` | 否 | `REDIS_URL` 优先；未配置时用 host/port/password/db。完全没配 Redis 会退回进程内存（仅单进程），多副本必须配 |
| `AIGC_QUEUE_*` | 否 | AI 文字回复共用队列，默认并发 4、等待 32、最多等 4 秒。所有 BFF 实例使用相同配置 |
| `GATEWAY_BASE_URL` | 否 | Java 网关地址，默认 `http://127.0.0.1:10010` |
| `GATEWAY_JWT_PRIVATE_KEY_PATH` | **是** | BFF 专用 RS256 私钥。K8s 从 `mp-gateway-signing-key` 挂载 |
| `GATEWAY_JWT_ISSUER` | 否 | 固定使用网关认可的 `tj-mp-gateway` |
| `GATEWAY_TOKEN_TTL_SECONDS` | 否 | 下游 token TTL，默认 300 秒，前端不可见 |
| `GATEWAY_TIMEOUT_MS` | 否 | 单次上游调用超时，默认 8000ms，范围 500~60000 |
| `GATEWAY_DPOP_PRIVATE_KEY_PATH` | 多副本**是** | DPoP EC P-256 私钥文件。多副本必须挂同一把，否则令牌缓存无法跨副本复用；本地可留空用临时密钥 |
| `GATEWAY_MAX_RETRIES` / `GATEWAY_RETRY_DELAY_MS` | 否 | 幂等请求重试次数（默认 1，0~5）与固定退避（默认 120ms，0~5000） |
| `GATEWAY_READINESS_TIMEOUT_MS` | 否 | `/health` 探测网关的超时，默认 3000ms，范围 500~30000 |
| `GATEWAY_CIRCUIT_FAILURE_THRESHOLD` / `GATEWAY_CIRCUIT_OPEN_MS` | 否 | 熔断阈值（默认 5 次，1~100）与打开时长（默认 30000ms）。状态按 worker 各自持有 |
| `GATEWAY_CACHE_STALE_MIN_SECONDS` / `GATEWAY_CACHE_STALE_MAX_SECONDS` | 否 | 回源失败时过期缓存保留下限（默认 300s）与上限（默认 604800s） |
| `METRICS_RETENTION_SECONDS` | 否 | 指标键在 Redis 的保留时长，默认 604800 秒（7 天），范围 60~2592000 |
| `WX_MINIAPP_APPID` / `WX_MINIAPP_SECRET` | 否 | 不填**不影响启动**；打微信登录会得到"服务端未配置微信凭据"的明确 503 |
| `PAGE_SIZE_*` / `ORDER_PAY_TIMEOUT_MINUTES` / `MP_USER_AUTO_CREATE` | 否 | 业务阈值，都能在 `.env` 里调 |

微信支付凭据只配置在 Java `tj-pay`。BFF 不持有 `WXPAY_API_KEY` 或商户证书。

### 多副本一致性（Redis）

限流计数、委托令牌缓存、HTTP 指标都走同一套共享存储抽象：

| 数据 | Redis 键 | TTL | 未配置 Redis 时 |
|:--|:--|:--|:--|
| 限流固定窗口 | `mp:rl:<档位>:<窗口秒>:<维度>:<主体>` | 窗口长度（60s / 3600s） | 进程内存，仅单进程有效 |
| 委托令牌缓存 | `mp:gw:token:<DPoP jkt>:<userId>` | token 剩余寿命 - 30s | 进程内存 + 每个副本各自签名 |
| 指标总数 | `mp:metrics:http:requests:total` | `METRICS_RETENTION_SECONDS`（每次自增续期） | 进程内存 |
| 指标分状态 | `mp:metrics:http:responses:<2xx|3xx|4xx|5xx>` | 同上 | 进程内存 |

- **限流**：配了 Redis 但连接未就绪时**不会**退回内存（否则"每 IP 10 次/分"会静默放大成"每 worker 10 次/分"），按 `RATE_LIMIT_FAIL_MODE` 503 或放行。
- **令牌缓存 / 指标**：Redis 单次操作失败会退回进程内存并打一次 warn；恢复后自动切回。多副本必须配置 `GATEWAY_DPOP_PRIVATE_KEY_PATH` 为同一把私钥，否则令牌的 `cnf.jkt` 不同，缓存键天然隔离（安全但无法共享）。
- 详细参数与默认值见 [`.env.example`](.env.example) 和 [`docs/multi-replica.md`](docs/multi-replica.md)。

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
| POST | `/logout` 🔒 | 按已验签的会话 ID 撤销登录。带 `refreshToken` 时退出当前会话，省略时退出该账号全部会话 |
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
| GET | `/hot` | 热门词（由 BFF 经 Java 网关读取 tj-search 的热门课程） |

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

## 五、BFF 与 Java 侧的边界

| 维度 | 本服务（Elysia） | Java 侧（Spring Cloud） |
|:--|:--|:--|
| 小程序请求路径 | **直连 BFF** | BFF 再经 Java 网关调用领域服务 |
| 用户 token | BFF HS256 token（30 分钟 + refresh 轮换） | 网关 RS256 token |
| 下游身份 | BFF 生成 5 分钟 RS256 委托 token（带 `cnf.jkt`），每个请求附 DPoP proof，前端不可见 | 网关验签并校验 proof 后注入 `user-info` |
| 封装的响应 | `{code,msg,data,requestId}` —— **刻意与 `R<T>` 一致** | `R<T>` 同形 |
| 业务数据 | 通过网关调用 `tj-course/search/learning/trade/pay/user` | 各自领域服务拥有数据 |
| 自有数据 | **仅 `tj_user.mp_account`** + Redis 会话/限流 state | 自己的业务表 |
| 支付 | BFF 转发预下单、状态查询和 XML 回调 | `tj-pay` 负责商户密钥、验签、幂等与订单流转 |

**要点**：MP 的表结构、路径和响应仍由 BFF 稳定输出，但业务事实只由 Java 领域服务写。
BFF 不直接更新 `tj_learning`、`tj_trade`、`tj_pay` 或 `tj_course`。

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
  bff/              移动端聚合与模型转换，全部调用 Java 网关
  services/         小程序账号、刷新会话、微信登录、网关 token 与 HTTP 客户端
  db/               mysql.ts（连接池 + 参数化助手）/ redis.ts（快速失败 + 降级）
  middleware/       auth.ts（登录态）/ context.ts（requestId + reply）/ errors.ts（全局错误）
                    ratelimit.ts（Redis 计数限流：IP + 账号双维度 / 429 + Retry-After）
  utils/            jwt / client-ip / wxpay-sign / xml / http / errors / cast / logger / response / snowflake
db/migrations/      本服务自己的建表脚本（只加表，不改 Java 侧结构）
scripts/            verify-*.mjs（验收：api / cluster / refresh / ratelimit）
                    mock-gateway.mjs = CI 用的 Java /actuator/health 契约 mock
                    lib/harness.mjs = 验收脚本的公共脚手架（断言/请求/假微信）
docs/               架构、接口、与 Java 的差异、为什么不做请求签名（含证书固定为何做不到）
openapi/            Apifox 可直接导入的 OpenAPI 3.0.3 文件
```

## 七、Apifox / OpenAPI

生成并校验：

```powershell
pnpm run openapi
pnpm run verify:openapi
```

导入文件：

```text
TJ_Project_Mp_Api/openapi/mp-api.openapi.json
```

在 Apifox 中选择“导入 → OpenAPI/Swagger”，鉴权方式选择 Bearer Token。接口文件包含
33 个操作与完整核心模型。

## 八、验收必须通过的检查

```bash
pnpm run typecheck                 # 必须 0 错误
pnpm run build                     # 必须通过
pnpm run verify:openapi            # OpenAPI 可解析、operationId 唯一
pnpm run verify:gateway-token      # RS256、issuer、claims 与雪花 userId 精度
node scripts/verify-cluster.mjs    # 多 worker 分发 + 错误路径（不需要依赖）
# 全业务冒烟需要 Java 服务、网关、MySQL、Redis 和 auth 私钥同时就绪。
```

GitHub Actions 的 refresh 与限流 job 会启动
`scripts/mock-gateway.mjs`，只实现 Java 网关 `/actuator/health`。
这样 CI 不需要跨仓库启动完整 Spring Cloud，同时仍会真实执行 BFF 的
关键依赖判断。详细说明见 [`docs/ci.md`](docs/ci.md)。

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
#   在独立测试环境暂停 tj-mp-redis 工作负载，从本机运行脚本的 --only=4，再恢复 Redis。
```

`verify-refresh.mjs` 会写一行 mock `mp_account`（`openid=mock-openid-verify-refresh`）并在结束时删除。
业务课程/订单/支付数据由 Java 端集成测试负责，BFF 不再直接写这些表。

## 九、许可

本项目采用 [MIT License](LICENSE) 开源。

Copyright (c) 2026 TJ Project contributors

本项目最初用于学习与技术研究，部分业务场景复刻自黑马程序员「天机学堂」课程项目；第三方依赖、课程素材与商标仍归各自权利人所有。

## 安全

漏洞报告方式与支持版本见 [SECURITY.md](SECURITY.md)。
