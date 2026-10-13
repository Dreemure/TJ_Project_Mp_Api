# 架构说明

本文回答三个"为什么这么设计"的问题，以及几个**必须知道否则会踩**的约定。

---

## 一、为什么直连共享 MySQL/Redis，而不是调 Java 服务

这是用户拍板的形态，理由如下。

| 方案 | 问题 |
|:--|:--|
| 小程序 → Elysia → **gRPC/HTTP 调 Java 服务** | ① 多一跳网络 + 一次协议转换，延迟翻倍；② Elysia 变成纯转发层，**没有任何存在价值** —— 那还不如让小程序直接打网关；③ 要同步维护两边的 proto/DTO，Java 侧改一个字段就可能悄悄打断小程序 |
| 小程序 → Elysia → **直连共享库（本方案）** | 一次查询就够；Elysia 真正承载业务逻辑；边界靠"只读别人的表、只写自己的表"这条纪律来守 |

**代价与对应的纪律**（这是本方案唯一真正危险的地方）：

1. **同一份数据被两套代码写**，任何一侧改了语义，另一侧不会报错，只会数据不对。
   → 所以：**写操作只碰本服务负责的表**。
   本服务**唯一**新建并写入的"别人的库"里的表是 `tj_user.mp_account`；
   其余写入都落在 `tj_learning` / `tj_trade` / `tj_pay` 里本服务自己负责的业务表，
   且**从不修改 Java 侧既有表的结构**（`db/migrations` 只允许 `CREATE TABLE IF NOT EXISTS`）。
2. **Java 侧的表结构可能演进**，本服务不会跟着变。
   → 所以本项目**不用 ORM**（见下面第三节），SQL 全部显式写出。
   表结构变了会在**第一次请求时**立刻报 `ER_BAD_FIELD_ERROR`，而不是安静地算出错的数据。
3. **账号体系是共享的**。本服务用 `mp_account.link_user_id` 表达
   "这个小程序账号对应到 `tj_user.user.id` 的哪一行"，**按手机号只读匹配**，
   匹配不到就是纯小程序账号。这样老学员用手机号登录能看到自己原有的课程与订单（数据连续），
   纯新用户则完全独立、不污染 Java 侧账号表。

---

## 二、为什么 token 由 Elysia 自己签发、自己验证

| 方案 | 问题 |
|:--|:--|
| 复用 Java 的 token（同一个 JWT 密钥/同一套会话） | ① 密钥要在两侧共享，**任一侧泄露都是全量泄露**，而且轮换密钥需要两边同时停机改配置；② 小程序是**独立的安全边界**（用户群体、风控策略、封禁逻辑都不同），把它和后台管理端绑在同一套凭据上没有任何好处 |
| **自己签发（本方案）** | 密钥只有本服务知道；改动只影响小程序端；两边的 token **互不认可**（`JWT_ISSUER` 不同，见下） |

实现要点：

- HS256（`node:crypto` 的 HMAC），`JWT_SECRET` 至少 32 字符，**否则服务拒绝启动**
  （短密钥可被离线爆破，等于把"自己签发自己验证"的安全性归零）。
- 校验 `iss`（`JWT_ISSUER`，默认 `tj-mp-server`）：**防止别的系统签的 token 被本站接受**。
  这一条很关键 —— 两边都用 HS256 时，如果碰巧密钥相同或校验方漏检 `iss`，
  就会变成"谁都能签"。`scripts/verify-api.mjs` 里专门有"签发方不匹配 → 401"的用例。
- 每个 token 带 `jti`，登出时把 `jti` 写进 Redis 黑名单。
  **用 Redis 而不是进程内存**：cluster 下各 worker 内存不共享，
  只记在进程内会出现"在 worker A 登出、下一个请求落到 worker B 又通过了"。
- Redis 不可用时**吊销检查 fail-open**（放行 + 记 warn），这是明确的取舍：
  fail-closed 意味着一次 Redis 抖动把全部在线用户踢下线，对这个小程序来说
  可用性损失远大于"个别已登出的 token 在 Redis 故障期间仍可用"的风险
  （token 本身仍有有效期上限）。

---

## 三、数据访问：存量手写 SQL，**新增持久化代码用 Drizzle ORM**

> ⚠️ **这一节的结论在 2026-10 被项目负责人修订过，读之前先看这条边界**：
> · **存量代码**（`db/mysql.ts` + 现有 7 个 service 里的全部 SQL）**保持手写参数化 SQL，不迁移**；
> · **以后新增的持久化代码一律用 [Drizzle ORM](https://orm.drizzle.team/)**（见本节末尾"新增持久化代码怎么接"）；
> · 也就是说下面"为什么不用 ORM"论证的是**为什么当初选显式 SQL、以及为什么不去重写存量**，
>   它**不再**是"以后也不要用 ORM"的意思。

### 3.1 为什么当初选显式 SQL（存量代码的由来）

Java 侧用 MyBatis-Plus，它有三条**隐式约定**：逻辑删除（自动补 `deleted = 0`）、
字段自动填充（`create_time` / `updater`）、主键自动生成（雪花）。

在 Node 侧复刻这些约定，只要有一处与 MyBatis-Plus 的版本行为对不上
（例如 `deleted = 0` 加在 JOIN 的哪一侧、`update_time` 由数据库还是应用赋值），
就会产生"看起来跑了、数据却不对"的问题 —— 而这类问题**不报错**，最难查。
而且本服务**跨 5 个库、多数表是只读别人的**，同一个 ORM 模型的收益远不如单体应用。

所以存量代码选择**显式写 SQL**：`deleted = 0` 由人写在每条 SQL 里，字段填充由 SQL 显式赋值。

### 3.2 为什么不去重写存量（修订后的边界）

1. **收益不对称**：存量 SQL 已经跑通并被 86 项断言 + 两组安全实测钉住；
   重写一遍只换来"写法更现代"，却让全部回归基线重新洗牌。
2. **跨库只读的建模成本**：`tj_course` / `tj_user` / `tj_learning` / `tj_trade` / `tj_pay`
   分属 5 个 database，Drizzle 的 MySQL 方言是"一个实例对一个 schema"，
   要为每个库各建一份 schema 与实例；只读别人的表却要维护 5 份模型，不划算。
3. **按需接入纪律**：不为"用上某个库"而重写能正常工作的代码（这条在本项目是通用纪律）。

### 3.3 必须遵守的 SQL 约定（**存量 SQL 照抄即可；Drizzle 查询同样要满足**）

| 表 | 必须带 | 绝对不要加 |
|:--|:--|:--|
| `tj_course.course` | `deleted = 0`；上架课程 `status = 2` | — |
| `tj_course.category` | `deleted = 0` | — |
| `tj_course.course_catalogue` | `deleted = 0` | — |
| `tj_course.course_teacher` | `deleted = 0`，且 `is_show = 1` | — |
| `tj_learning.learning_lesson` | — | ⚠️ **没有 `deleted` 列** |
| `tj_user.user_detail` | — | ⚠️ **没有 `deleted` 列** |

给没有 `deleted` 列的表加 `deleted = 0` 会直接 `ER_BAD_FIELD_ERROR`。

其它约定：

- **`price` 单位是分**，整数。前端展示前自行 `/100`。
- **所有 id 都以字符串收发**（见下一节）。
- **写操作绝不碰 Java 侧既有表**，只碰 `mp_account` 与本服务自己的业务表。

### 3.4 注入防护

所有外部输入**只允许**通过 `?` 占位符传入（Drizzle 的 `sql` 模板与 `eq()` 等同样走参数绑定）。
唯一被拼进 SQL 文本的是：

1. **库名** —— 类型上是封闭集合（`DbName = 'user' | 'course' | ...`），
   运行期再兜一层 `/^[A-Za-z0-9_]+$/` 校验；
2. **分页 LIMIT/OFFSET** —— 先 `Number.isInteger` 校验 + 夹紧到合法区间再拼。

禁止任何形式的字符串拼接构造 WHERE 子句。

### 3.5 新增持久化代码怎么接 Drizzle（照这个顺序做）

```bash
pnpm add drizzle-orm          # 查询层（必需）
pnpm add -D drizzle-kit       # 只在需要生成迁移时加
# ⚠️ pnpm 11 的供应链策略可能拦新包；按 SKILL/.env 的做法**定点豁免**该包，
#    不要全局关掉 trustPolicy（见 pnpm-workspace.yaml 的注释）
```

1. **复用现有连接池**，不要新建第二个池：
   `drizzle-orm/mysql2` 的 `drizzle(pool)` 可以直接包住 `src/db/mysql.ts` 里已有的池。
   cluster 下每个 worker 各持一个池，"再建一个池"会让连接数**翻倍**
   （`MYSQL_POOL_SIZE × worker 数` 已经是要盯的账）。
2. **一个 database 一个 drizzle 实例**（MySQL 方言下 `mysqlSchema('tj_course')` 决定表前缀）：
   需要哪个库就 `drizzle(pool, { schema, mode: 'default' })` 建哪一个，**不要**试图用一个实例跨库。
3. ⚠️ **雪花 id 必须保持字符串**：定义 schema 时所有 BIGINT 主键用
   `bigint('id', { mode: 'string' })`。用 `mode: 'number'` 会重演本项目踩过的坑
   （2^53 精度丢失 → "明明存在却查不到"，见第四节）。
   连接池已有的 `supportBigNumbers` / `bigNumberStrings` 要继续保留。
4. **迁移仍然只有一个入口**：`db/migrations/*.sql`（加性、可评审、可 `--dry-run`）。
   用 drizzle-kit 时只让它 **generate 出 SQL 放进 `db/migrations/`**，
   **不要**在服务启动时调用 Drizzle 的 `migrate()` —— cluster 下 N 个 worker 会同时抢着迁移。
5. **逻辑删除自己写**：Drizzle **不会**自动补 `deleted = 0`（这正是当初不用 MyBatis-Plus
   那套约定的原因）。用 `where(and(eq(t.deleted, 0), ...))` 显式带上，或封一个
   `notDeleted(table)` 助手，别指望 ORM 记住这件事。
6. 新代码同样要过 `pnpm run typecheck` / `verify-api.mjs`；
   `db/schema/` 放 Drizzle 模型定义（**只定义本服务会读写的表**，不要照抄整库）。

---

## 四、BIGINT 与时间：两个"不这么设就静默出错"的开关

`src/db/mysql.ts` 里有四项配置是**必须**的，缺任一项都会静默产生错数据：

| 配置 | 不设会怎样 |
|:--|:--|
| `supportBigNumbers: true` + `bigNumberStrings: true` | 雪花 id 是 19 位（> 2^53），mysql2 默认转成 JS `number` 会**丢精度**，表现为"刚插入的记录按 id 查不到" |
| `dateStrings: true` | `datetime` 默认转成 JS `Date`，`JSON.stringify` 时按 UTC 输出（`2024-01-01 10:00:00` → `2024-01-01T02:00:00.000Z`），前端显示的日期差 8 小时 |
| `multipleStatements: false` | 显式写出来，防止有人为了"方便跑迁移"打开它 —— 那会重新打开一条注入路径 |

> 这一条**实测踩过**：`scripts/verify-api.mjs` 早期自己的连接没开 `bigNumberStrings`，
> 拿到的课程 id 末几位被改写（…857 → …900），
> 于是下单接口正确地回了 404「课程不存在」，而脚本报了一堆"下单失败"。
> **测试自己算错了还怪被测对象** —— 这类问题最难查。
> 修法就是让验证脚本与 `src/db/mysql.ts` 用**完全一致**的连接配置。
> 同理，开了 `bigNumberStrings` 之后 `COUNT(*)` 回来的是字符串 `'0'`，
> 用 `=== 0` 判断会永远为 false，必须 `Number()` 转换。

---

## 五、运行时：cluster 与端口共享

```
                    ┌──────────────────────────────┐
小程序 ──HTTPS──▶   │ 主进程 (cluster primary)      │
                    │  · fork N 个 worker           │
                    │  · 崩溃退避重启 / 崩溃循环检测 │
                    │  · 信号 → 优雅关闭            │
                    │  · (proxy 模式) 轮询反向代理   │
                    └───────┬──────────────────────┘
                            │ IPC
              ┌─────────────┼─────────────┬─────────────┐
              ▼             ▼             ▼             ▼
           worker0       worker1       worker2       worker3
        (Elysia + 各自的 MySQL 连接池 + Redis 连接)
```

- **`reuseport`**（Linux/macOS）：每个 worker 绑同一端口，内核用 `SO_REUSEPORT`
  做负载均衡，**零转发开销**。
- **`proxy`**（Windows 被迫）：每个 worker 绑 `127.0.0.1` 的**随机**端口，
  主进程在对外端口做轮询反向代理。

**为什么 Windows 必须降级**（两条实测证据，复现脚本在 `scripts/probe-*.mjs`）：
① `listen({ port, reusePort: true })` 直接 `ENOTSUP` —— libuv 没在 Windows 上实现
`UV_TCP_REUSEPORT`；② 退回 `node:cluster` 的句柄共享后，4 个 worker 都 listen 成功，
但 12 次请求**全部落在同一个 pid**（`SCHED_NONE` 与 `SCHED_RR` 都一样）。
两种"零拷贝"方案都不可用，只能由主进程转发。

代理为什么做成 HTTP 层代理（而不是裸 TCP 透传）：需要注入
`X-Forwarded-For` / `X-Real-IP`（统一下单的 `spbill_create_ip` 要用真实客户端 IP），
且在没有就绪 worker 时能回一个**可读的 503**而不是掐断连接
（掐断在客户端看来是"网络错误"，排查成本高得多）。

proxy 模式的 worker 端口为什么用 `port: 0` 而不是 `PORT + index`：
固定偏移会与机器上别的服务撞端口，而**Elysia 的适配器会把 listen 错误吞掉**
（srvx 内部 `serve().catch(() => {})`），表现为"worker 起来了但永远收不到请求"、
没有任何报错。

**雪花 id 与 cluster**：id 结构里有 5 bit worker 编号，主进程 fork 时通过
`MP_WORKER_ID` 下发序号，保证每个 worker 的 `(datacenter, worker)` 组合不同。
不然两个进程在同一毫秒生成同一个 id，只在插入时撞主键 —— 并发高时偶发，极难复现。

---

## 六、分层与职责

| 层 | 允许做 | **不允许**做 |
|:--|:--|:--|
| `routes/` | TypeBox 校验入参、调 service、用 `reply()` 包信封 | 写 SQL、写业务判断 |
| `services/` | 业务规则（唯一能改业务的地方） | 拼 HTTP 响应、读 `process.env` |
| `db/` | 连接池、参数化查询助手、错误翻译 | 业务判断 |
| `config/env.ts` | **全项目唯一**读 `process.env` 的地方 | — |
| `middleware/` | 登录态、requestId、错误映射 | 业务逻辑 |

为什么 `env.ts` 必须唯一：环境变量是字符串且可能缺省，散落读取会让
`string | undefined` 一路渗透到业务代码，最后在某个 SQL 参数里变成字面量 `"undefined"`。
集中在 `env.ts` 后，部署时想核对"到底有哪些可配项"，只看这一个文件 + `.env.example` 就够。

---

## 七、健康检查的语义（三种状态 + 三种端点）

| 端点 | 用途 | 依赖不可用时 |
|:--|:--|:--|
| `/health` | 人看 / 排查 | **永远 200**，用 `status` 字段说清是"服务挂了"还是"依赖挂了" |
| `/health/live` | `livenessProbe` | 永远 200（只证明进程还在事件循环里） |
| `/health/ready` | `readinessProbe` | **503**，让负载均衡把流量摘走 |

`/health` 为什么不用 503 表示退化：K8s / LB / 监控探针看到 5xx 通常会直接重启或摘掉实例，
而"Redis 连不上"重启进程没有任何用（问题在 Redis 侧），反而会把一个还能提供大部分功能的
实例打掉。所以**状态码交给探针配置去判断，`/health` 只把事实说清楚** ——
真正需要"摘流量"的场景由 `/health/ready` 的 503 表达。

`/health` 返回 `pid` 与 `portSharing`：前者让"cluster 真的在并行"可被一条 curl 证明，
后者保证报的是**真实生效**的形态而不是配置里的期望值。

> 信封的 `code` 必须与 HTTP 状态码一致。实测踩过 `/health/ready` 返回
> `HTTP 503 + code:200`：只看 body 不看状态码的探针会误判成健康。
> 现在 `reply(data, code, msg)` 支持指定信封码，默认值不变。

---

## 八、依赖不可用时的行为

**硬要求：连不上时要快速失败并说清是哪个依赖，绝不挂死。**

| 依赖 | 不可用时的行为 |
|:--|:--|
| MySQL | 连接超时 `MYSQL_CONNECT_TIMEOUT_MS`（默认 3s）快速失败；业务接口回 **503**；`/health` 报 `status=down`；`/health/ready` 回 503 |
| Redis | 关闭 `enableOfflineQueue`（否则命令会一直排队 → 请求**挂住**）、`maxRetriesPerRequest: 1`；登出吊销检查 fail-open、热门词走内置兜底词、**限流 fail-open**（见第十一节）、**登录降级为"只签发访问令牌"**（`refreshToken: null`）；但 **refresh 轮换与登出吊销 fail-closed**（回 503），见第十节 |

两个必须知道的坑：

1. **ioredis 实例会 emit `'error'`。没有 error 监听者时，EventEmitter 会把 `'error'`
   当未捕获异常直接终止进程。** 容器没起来时每个 worker 都会因此挂掉，
   表现为"服务起不来但看不出原因"。所以 `db/redis.ts` 里必须挂一个监听者。
2. **mysql2 连接池的 `'error'` 事件同理**，没有监听者会以
   "Unhandled 'error' event" 直接把进程干掉。

凭据缺失（微信 / 微信支付）与依赖不可用**分开表达**：
前者回 `503 NOT_CONFIGURED` 并**列出缺哪几个环境变量名**（重试无用，要改配置），
后者回 `503 DEPENDENCY`（可重试）。两者都不是 500，也都不带堆栈 ——
堆栈只进日志，回给前端会暴露表名、字段名、文件路径。

---

## 九、已知的简化与未做的部分

| 项 | 现状 | 说明 |
|:--|:--|:--|
| **搜索** | `course.name LIKE` | **不是**全文检索。Java 侧用 ES，本服务刻意不引 ES：为了一个关键词搜索多维护一个 ES 集群 + 索引同步不划算。数据量上来后再考虑，届时可换成 MySQL 全文索引或接 Java 侧的 `tj-search` |
| **课程列表的"还能买"过滤** | 不过滤 `purchase_end_time` | schema 里的种子数据 `purchase_end_time` 大多在 2023 年，按"还能买"过滤会让本地开发看到空列表 |
| **限流** | ✅ 已做（Redis 计数，IP + 账号双维度） | 见第十一节。局限也写在那里（固定窗口、NAT 共用出口 IP、`unknown` 共享桶） |
| **token TTL / refresh 轮换** | ✅ 已做（30 分钟 access + 30 天一次性 refresh + 重放吊销） | 见第十节 |
| **证书固定** | ❌ **做不到**（不是"未做"） | 小程序不暴露任何证书相关 API。论证见 [`why-no-request-signing.md`](why-no-request-signing.md) 第三节之二 |
| **请求签名** | **刻意不做** | 见 [`why-no-request-signing.md`](why-no-request-signing.md) |
| **refresh token 的设备绑定** | 未做 | 见第十节的"挡得住/挡不住" |
| **ORM** | 存量手写 SQL；**新增持久化代码用 Drizzle ORM** | 决策边界与接入清单见第三节（3.5）；存量**不迁移** |

---

## 十、登录态：短 TTL 访问令牌 + 一次性 refresh 轮换

### 10.1 为什么要把 7 天改成 30 分钟

JWT 是**无状态**的：一旦签发，服务端没有便宜的办法把它单独收回
（唯一的办法是维护一份黑名单 —— 那又变回有状态了）。
所以"泄露窗口"就等于"TTL"，缩短 TTL 是**唯一不增加服务端状态**的对策。

原来是 7 天。小程序把 token 存在**明文 Storage** 里（没有 Keychain/Keystore 可用，
见 `why-no-request-signing.md`），一旦被读走，攻击者就有 7 天可用窗口。
现在：

| | TTL | 形态 | 存在哪 |
|:--|:--|:--|:--|
| 访问令牌 | **30 分钟**（`JWT_EXPIRE_SECONDS`） | HS256 JWT（自包含，可无状态校验） | 客户端 |
| refresh token | **30 天**（`JWT_REFRESH_EXPIRE_SECONDS`） | 随机串 `rt.<chainId>.<secret>`（**不是 JWT**） | 客户端 + 服务端 Redis |

refresh 之所以**不能**是 JWT：它的三条要求全都需要服务端状态 ——
一次性使用、可吊销、可检测重放。用 JWT 只会得到"签名有效但早已失效"的假象。

### 10.2 Redis 键设计与轮换协议

```
mp:auth:rtc:{chainId}          HASH { accountId, uid, currentHash, currentJti, issuedAt }  TTL=refresh
mp:auth:rtu:{chainId}:{hash}   已用标记（"这个 token 曾经存在且被用掉了"）                    TTL=refresh
mp:auth:rtacct:{accountId}     SET of chainId（登出时按账号吊销全部会话）                     TTL=refresh
mp:auth:revoked:{jti}          被拉黑的访问令牌（登出、重放吊销都写这里）                      TTL=剩余有效期
```

- **只存 `sha256(token)`**，Redis 被拖走也换不出可用 token；
- `chainId` 明文写在 token 里（服务端要一次往返定位到链），泄露它没有价值 ——
  校验的是整串 token 的哈希；
- `parseRefreshToken` 的**正则校验是安全边界**：chainId 会拼进 Redis 键名，
  放任任意字符就等于允许键注入（`../../../` 之类），所以只允许 base64url 字符集 + 固定长度。

轮换是**一段 Lua 脚本**（原子）：
读链元数据 → 若 `currentHash == sha256(带来的 token)`：写新 hash/新 jti、把旧 hash 标成已用、续期 → 成功；
否则若"已用标记存在" → **重放**，删除链元数据（整条链吊销）；
否则 → 无效。

⚠️ 为什么必须是 Lua 而不是"先 GET 再 SET"：两条命令之间有窗口，
两个并发请求会**都以为自己成功**、各自签发一对新 token —— 一次性保证当场失效。

### 10.3 重放检测（这套方案唯一真正提升安全性的部分）

只做"轮换 + 一次性"是不够的：攻击者用旧 token 刷新成功后，真实用户下次刷新会失败，
但**没有任何人知道发生过泄露** —— 泄露被静默地"消化"掉了。

加上重放检测之后，同一个 refresh token 的**第二次**使用会被判定为泄露信号：

1. 删除链元数据（该会话的 refresh 立即全部失效）；
2. 把链上那条 access token 的 `jti` 写进黑名单（残余窗口从"最长 30 分钟"压到 **0**）；
3. 记一条 `warn` 日志（`检测到 refresh token 重放…`，带 accountId/chainId，不带 token 本身）。

用户被迫重新登录 —— 这是**正确**的结果：既然无法区分"用户"和"拿到旧 token 的攻击者"，
就让两边都下线。**这条日志应当接监控告警**，它是账号可能已被入侵的唯一信号。

### 10.4 Redis 不可用时的取舍（三个操作三种策略）

| 操作 | 策略 | 理由 |
|:--|:--|:--|
| 登录（签发 refresh 链） | **降级**：照常登录，`refreshToken: null` | 登录是唯一入口，缓存抖动不该让所有人进不来。代价只是这次会话不能续期 |
| 刷新 | **fail-closed**：503 | fail-open 会让"一次性"失效（同一个 refresh 可以被无限次使用），那不是可用性问题而是安全问题 |
| 登出 | **fail-closed**：503（原有行为） | 用户主动发起、有明确预期结果。回"登出成功"而实际没生效，是安全问题 |

### 10.5 挡得住什么 / 挡不住什么（如实说明）

**挡得住**：
- token 泄露后的可用窗口：从 7 天压到 **≤30 分钟**（无需服务端状态）；
- 会话续命：refresh token 可在服务端瞬间吊销（登出、禁用账号、重放检测）；
- 静默泄露：refresh 重放会强制两边下线并留下告警日志；
- 封禁绕过：账号 `status=0` 时刷新会失败（不然封禁可以被续期绕过）。

**挡不住**（这些是方案的边界，不是 bug）：
- **同一个明文 Storage 里的两个 token 会一起被偷**。refresh 换来的是"可吊销 + 短窗口"，
  **不是**"更抗偷"。攻击者拿到 refresh token 后可以在用户下次刷新之前一直续期；
- **30 分钟内拿到的 access token 无法被单独吊销**（除非它恰好是重放检测时被拉黑的那一条）；
- 没有**设备绑定 / DPoP**：任何持有 refresh token 的进程都能刷新（小程序做不到，
  理由与"不做请求签名"完全相同 —— 没有硬件密钥库）；
- **并发刷新是"重放"**：客户端必须单飞。这不是遗憾，而是"一次性 + 重放检测"的必然代价：
  放宽成"几秒内允许重复使用"就等于把重放检测废掉。

---

## 十一、限流（Redis 计数，HTTP 429）

Java 网关侧有 Sentinel；本服务对应的是 `middleware/ratelimit.ts`。

### 11.1 三条硬约束

1. **计数必须走 Redis**。cluster 默认 min(核数, 8) 个 worker，
   进程内存计数等于把阈值静默放大成 `阈值 × worker 数`（单进程调试时完全看不出来）。
2. **IP 与账号两个维度**。只按 IP：同一个 NAT 出口的用户会互相挤掉配额；
   只按账号：一个 IP 打一万个账号完全不受限。登录类接口只有 IP 维度 ——
   **登录前根本不知道是谁**，这是身份问题不是遗漏。
3. **Redis 不可用时默认放行（fail-open）**。限流是保护措施而不是鉴权：
   它挡的是"用得太快"，不是"没有资格"。fail-closed 会让一次缓存抖动升级成整站不可用
   （攻击者甚至不用出手）。需要反过来时 `RATE_LIMIT_FAIL_MODE=closed`，
   此时回 **503**（不是 429 —— 调用方并没有发得太快，用 429 会掩盖故障）。

### 11.2 阈值与依据

| 档位 | 阈值（默认） | 维度 | 依据 |
|:--|:--|:--|:--|
| 登录 `wx-login` / `phone-login` | 10/分钟 + 60/小时 | 仅 IP | 正常用户一天登录个位数次、失败重试 ≤5 次；10/分钟容得下重试与多设备，60/小时把持续暴力试 code 压到 1440 次/天 |
| 刷新 `refresh` | 20/分钟 + 120/小时 | 仅 IP | 正常客户端 30 分钟才刷一次，且做了单飞；任何高频都属异常 |
| 读（GET/HEAD/OPTIONS） | 240/分钟 | IP + 账号 | 首页一次要打 4~6 个接口，连续浏览 1 分钟最多几十次；240 有 3 倍以上余量，同时仍能挡住批量爬取 |
| 写（POST/PUT/DELETE） | 60/分钟 | IP + 账号 | 写操作都是用户主动动作、量级小但代价大；60 也容得下"边看视频边上报进度"（2~4 次/分钟）|

登录类接口用**两个窗口**（分钟 + 小时）：分钟窗挡突发，小时窗挡"每分钟刚好卡在阈值下"的慢速爆破。
读写在分钟内足够。

### 11.3 实现细节（都踩过，别改）

- **算法是固定窗口**（`INCR` + 首次 `EXPIRE`，一段 Lua 保证原子）。
  最坏情况是跨窗口边界时放行到 `2×阈值`；对本项目的威胁模型无害，
  不值得为它引入令牌桶/滑动窗口的复杂度。`Retry-After` 直接取窗口剩余 TTL。
- **必须是 Lua**：`INCR` 与 `EXPIRE` 之间进程若挂掉，这个键**永不过期** →
  该客户端被永久限流，且没人知道为什么。
- **豁免探针路径**（`/health*`、`/version`）：给编排系统的探针限流会制造
  "实例健康却被摘掉"的假故障。
- **IP 的取法见 `utils/client-ip.ts`**：`server.requestIP()` 在 `@elysia/node` 上**不可用**
  （实测抛 "This adapter doesn't support Bun requestIP method"），
  真实地址在 `request.runtime.node.req.socket.remoteAddress`；
  而 `X-Forwarded-For` 只有在**我们自己**处于 proxy 形态时才可信
  （那时主进程会追加真实地址，所以取**最后一段**）。单进程/reuseport 形态下
  客户端可以随便伪造 XFF，信任它 = 把限流交给攻击者。
- **先 IP 后账号**：IP 先拦，被限流的来源就不会顺带烧掉目标账号的配额
  （否则攻击者可以用"打到限流"的方式帮某个用户锁死账号）。
- **账号维度只认验签通过的 `sub`**：用伪造 token 里的 sub 计数，
  等于让任何人用别人的账号 id 消耗别人的配额。

### 11.4 观测与排查

- 每条 429 都带 `Retry-After` / `X-RateLimit-Limit` / `X-RateLimit-Remaining` /
  `X-RateLimit-Reset` / `X-RateLimit-Scope` / `X-RateLimit-Rule`；
- 服务端记一条 `warn`（含 scope、subject、rule、path、retryAfter）；
- `/health` 的 `features.rateLimit` 暴露**实际生效**的档位与 failMode；
- 每个响应都带 `X-Worker-Pid`，用来判断"这个请求落在哪个 worker 上"
  （限流/缓存类问题排查的第一步）。
