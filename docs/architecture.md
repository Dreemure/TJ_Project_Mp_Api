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

## 三、为什么不用 ORM

Java 侧用 MyBatis-Plus，它有三条**隐式约定**：逻辑删除（自动补 `deleted = 0`）、
字段自动填充（`create_time` / `updater`）、主键自动生成（雪花）。

在 Node 侧复刻这些约定，只要有一处与 MyBatis-Plus 的版本行为对不上
（例如 `deleted = 0` 加在 JOIN 的哪一侧、`update_time` 由数据库还是应用赋值），
就会产生"看起来跑了、数据却不对"的问题 —— 而这类问题**不报错**，最难查。

所以选择**显式写 SQL**：`deleted = 0` 由人写在每条 SQL 里，字段填充由 SQL 显式赋值。

### 必须遵守的 SQL 约定（照抄即可）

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

### 注入防护

所有外部输入**只允许**通过 `?` 占位符传入。唯一被拼进 SQL 文本的是：

1. **库名** —— 类型上是封闭集合（`DbName = 'user' | 'course' | ...`），
   运行期再兜一层 `/^[A-Za-z0-9_]+$/` 校验；
2. **分页 LIMIT/OFFSET** —— 先 `Number.isInteger` 校验 + 夹紧到合法区间再拼。

禁止任何形式的字符串拼接构造 WHERE 子句。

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
| Redis | 关闭 `enableOfflineQueue`（否则命令会一直排队 → 请求**挂住**）、`maxRetriesPerRequest: 1`；登出吊销检查 fail-open、热门词走内置兜底词 |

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
| **限流** | 未做 | 没有 Sentinel 对应物。上线前应在前面挂一层（Nginx / 网关）或在本服务加计数限流 |
| **证书固定** | 未做（在前端） | 属于 `TJ_Project_Mp` 的 `request.ts` |
| **token TTL** | 默认 7 天、无 refresh | 见 `why-no-request-signing.md` 的「已知缺口」 |
| **请求签名** | **刻意不做** | 见 [`why-no-request-signing.md`](why-no-request-signing.md) |
