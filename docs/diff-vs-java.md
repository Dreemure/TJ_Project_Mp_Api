# 与 Java 侧的差异说明

> 一句话：两套**独立**的小程序后端实现，共用同一个 MySQL/Redis 实例，
> 但**互不调用、互不认 token**。Java 侧那套保留用于学习，本服务不依赖它、也不删它。

---

## 一、为什么要写第二个后端

用户拍板的形态（见 `.dsh/skills/tjxt-four-ends/WORKSTREAMS.md` §3.1）：

| 项 | 决策 |
|:--|:--|
| 数据访问 | **直连共享 MySQL/Redis**，不调 Java 服务 |
| token | **Elysia 自己签发自己验证**，Java 侧不参与 |
| 小程序请求路径 | **直连 Elysia**，不经 Java 网关 |
| 服务边界 | 独立负责小程序全部业务 |
| 运行时 | Node.js + cluster 多进程（**不用 Bun**） |

最直接的好处：小程序不再被网关的**免认证白名单**卡住。
Java 网关的白名单（`tj.auth.exclude-path`）只放行登录/文档类接口，
`/search/**`、`/course/**` 都要求 token —— 而小程序在拿到 token 之前什么都读不了。
独立后端把这层耦合彻底去掉。

---

## 二、逐项差异

### 2.1 请求入口与路径

| | Java 侧 | 本服务 |
|:--|:--|:--|
| 入口 | `tj-gateway`（Spring Cloud Gateway，`StripPrefix=1`） | **直连 Elysia** |
| 前缀 | 服务名前缀，如 `/auth/**`、`/search/**`、`/course/**` | 统一 `/api/**` |
| 免认证 | 网关白名单，只放行登录与文档 | 无需网关，路由自己声明是否要登录 |

已探明的 Java 侧小程序接口（**经网关的完整路径**）与本服务的对照：

| 用途 | Java 侧（经网关） | 本服务 |
|:--|:--|:--|
| 账号密码登录 | `POST /auth/v2/accounts/login` | —（小程序没有密码登录） |
| **小程序微信登录** | `POST /auth/v2/accounts/wx/login`（入参 `type` 区分 openid/手机号） | `POST /api/auth/wx-login` |
| 手机号登录 | 同上（`type` 区分） | `POST /api/auth/phone-login` |
| 热门搜索词 | `GET /search/v2/search/trending` | `GET /api/search/hot` |
| 精品好课 | `GET /search/v2/recommend/best` | `GET /api/course/recommend/best` |
| 新课推荐 | `GET /search/v2/recommend/new` | `GET /api/course/recommend/new` |
| 免费课程 | `GET /search/v2/recommend/free` | `GET /api/course/recommend/free` |
| 课程分页查询 | `GET /search/v2/courses/portal` | `GET /api/course/list` |
| 按名查课程 | `GET /search/v2/courses/name` | `GET /api/search/courses` |
| 课程点赞/点踩 | `POST /search/v2/courses/up` / `down` | **未实现**（小程序端暂无此交互） |
| 兴趣相关课程 | `GET /search/v2/interests/{id}/courses` | **未实现** |
| 分类列表 | `GET /course/v2/categorys/all` | `GET /api/course/categories` / `/categories/tree` |
| 订单 | `/trade/**` | `/api/order/**` |
| 支付 | `/pay/**` | `/api/pay/**` |

> 名字对不上是**故意的**：小程序前端接的是本服务，路径短、语义直白即可，
> 不需要为了"对齐"去背 Java 侧的服务名前缀。
> ⚠️ 这意味着 **`TJ_Project_Mp` 的 `src/api/*.ts` 必须按本服务的路径写**，
> 不能照抄老项目里打网关的路径。

### 2.2 token 机制

| | Java 侧 | 本服务 |
|:--|:--|:--|
| 算法 | **RS256**（RSA 非对称，`JwtIssuer`） | **HS256**（对称 HMAC，`node:crypto`） |
| 密钥分发 | 公钥走 JWKS（`/auth/v2/jwks`），网关/各服务拉公钥验签 | 一把对称密钥，只有本服务知道（`JWT_SECRET`） |
| `iss` | `tj-auth` | `tj-mp-server` |
| 访问令牌 TTL | 由 `tj-auth` 配置（较长） | **30 分钟**（`JWT_EXPIRE_SECONDS`）—— 小程序把 token 存在明文 Storage，泄露窗口必须短 |
| 刷新 | 有 `refresh` 接口 | 有（`POST /api/auth/refresh`），且是**一次性轮换 + 重放检测**（再用即吊销整条会话链） |
| 登出 | Redis 吊销 | Redis 吊销（`jti` 黑名单）**+ 吊销 refresh 会话链** |
| 限流 | 网关侧 Sentinel | 本服务内 Redis 计数（IP + 账号双维度，429 + `Retry-After`），见 `architecture.md` 第十一节 |

**两边互不认可对方签的 token**，这是有意的：`iss` 不同 + 算法/密钥不同，双重隔离。
`scripts/verify-api.mjs` 里有专门的用例断言"签发方不匹配 → 401"。

为什么本服务不用 RS256：RS256 的价值在"验签方拿不到签名密钥"（多服务场景）；
本服务**只有一个进程同时做签发与验签**，非对称只是多一对密钥要管。
HS256 + ≥32 字符密钥（启动强制校验）在这里是等价的、更省事的。
将来若出现第二个验签方（例如 Java 网关也想认这个 token），再换 RS256 不迟。

### 2.3 数据访问

| | Java 侧 | 本服务 |
|:--|:--|:--|
| 数据库 | 自己的库表，MyBatis-Plus | **直连同一实例**，显式 SQL（理由见 `architecture.md` 第三节） |
| 读别人的表 | — | ✅ 只读（`tj_course.*`、`tj_user.user`） |
| 写别人的表 | — | ⚠️ **只写 `tj_user.mp_account`**（本服务新建的表） |
| 账号体系 | `tj_user.user`（`cell_phone` 与 `username` 都 NOT NULL 且唯一） | `mp_account`，用 `link_user_id` **按手机号只读匹配**到 `tj_user.user.id` |

**为什么必须新建 `mp_account`**（核对过 `db/schema.sql`）：

- `tj_user.user` **没有 `openid` / `unionid` 字段** —— 微信登录拿到的 openid 无处可存；
- `cell_phone` 是 `NOT NULL` 且与 `type` 组成唯一键，`username` 同样 `NOT NULL` + 唯一 ——
  微信登录在用户没授权手机号时**没法**安全地插一条记录。

所以本服务建自己的账号表，字段名刻意与 `tj_user.user_detail` 同名同义
（`email` / `birthday` / `province` / `city` / `intro`），
将来若要把小程序账号"归并"进主账号体系，迁移脚本不用做映射表。

### 2.4 响应信封

**刻意保持一致**（都是 `{code, msg, data, requestId}`，成功码都是 200）。
理由：同一个小程序前端将来可能同时对接两套后端，
两套响应格式会让 `request.ts` 里长出一堆分支判断。保持一致，前端只写一套解包逻辑。

错误码也尽量对齐 Java 侧的 `ErrorInfo.Code`（400/401/403/404/409/500），
另外增加了两个 **503 的细分**：

| code | 含义 | Java 侧的对应 |
|:--|:--|:--|
| 503 `DEPENDENCY` | 依赖不可用（MySQL/Redis/微信接口连不上），**可重试** | 无直接对应 |
| 503 `NOT_CONFIGURED` | 服务端配置缺失（如没配微信凭据），**重试无用** | 无直接对应 |

这两个细分是为了让前端能区分"稍后重试"和"别试了，找管理员" ——
Java 侧目前统一走异常处理器，没有这个区分。

### 2.5 支付

| | Java 侧 `tj-pay` | 本服务 |
|:--|:--|:--|
| 实现 | IJPay（`WxPayKit.miniAppPrepayIdCreateSign`） | **不用 SDK**，按微信官方 V2 规则手写（`utils/wxpay-sign.ts`） |
| 版本 | V2 | V2（**只需 APIv2 密钥，不需要证书**） |
| 签名算法 | `SignUtils.signForWxPay` | 逐条对齐（MD5 拼 `&key=`；HMAC-SHA256 不拼） |
| 支付单 | `tj_pay.pay_order` | **同一张表**，但 `out_trade_no` 命名空间**分开**（各自雪花 id） |
| 桥接字段 | — | 复用 `expand_json` 存 openid 与 prepay_id，**不加列** |

为什么用 V2 而不是 V3：V3 需要商户 API 证书做请求签名与回调验签
（要管证书轮换、要挂 p12），对这个小程序是纯增负担。
⚠️ 代价：V2 报文是 XML（所以有 `utils/xml.ts`），且官方已不推荐新接入。
这是**刻意的取舍**，不是没跟上版本。

**同一个业务订单不要两边都发起支付** —— 虽然 `out_trade_no` 不冲突，
但两个回调会各自去改同一个 `tj_trade.order`，结果不可预期。

### 2.6 请求签名

| | Java 侧 | 本服务 |
|:--|:--|:--|
| 请求签名（ES256 / DPoP 风格） | **保留**（`tj-auth` 的 `SignKeyController`、`RequestSignUtils`、`docs/request-signing.md`） | **刻意不做**（曾经实现过，已删除） |

小程序端不做签名的理由见 [`why-no-request-signing.md`](why-no-request-signing.md)：
小程序没有硬件密钥后端，私钥只能与 token 存在同一个明文 `Storage` 里，
两者必然一起泄露 → 防护价值归零。

Java 侧那套保留用于**将来出原生 App 时**（有 Keychain/Keystore + 生物识别，签名才有意义），
**不要删除**。

---

## 三、跨侧一致性要求（改东西之前先看这一节）

### 3.1 可以不一致的

- **路由前缀**：本服务用 `/api/**`，不抄 Java 的服务名前缀。
- **token 算法与密钥**：互不认可，各自独立。
- **搜索实现**：Java 用 ES，本服务用 `LIKE`（见 `architecture.md` 第九节）。

### 3.2 **必须**一致的

| 项 | 约束 |
|:--|:--|
| 响应信封 | `{code, msg, data, requestId}`，成功码 200 |
| 数据语义 | `price` 单位是**分**；上架课程 `status = 2`；逻辑删除 `deleted = 0` |
| 表结构 | 本服务**只加表，不改 Java 侧既有表的结构**（`db/migrations` 只允许 `CREATE TABLE IF NOT EXISTS`） |
| 渠道编码 | `pay_channel` / `pay_channel_code` 用 `wechat`（= Java 侧 `PayConstants.WX_CHANNEL_CODE`） |
| 订单状态 | `tj_trade.order.status` 的 1~6 语义两边共用一套 |

### 3.3 已知会导致"数据不对但不报错"的地方

1. **`tj_user.user_detail` 没有 `deleted` 列，`tj_learning.learning_lesson` 也没有。**
   给它们加 `deleted = 0` 会 `ER_BAD_FIELD_ERROR`（这一条会报错，还算好）。
2. **个人资料的归属**：本服务改的是 `mp_account`，Java 侧改的是 `user_detail`。
   同一个用户在两边的昵称可能不同 —— 这是**有意的**（各自维护），
   需要打通时应由用户决定由哪一侧做单向同步，**不要**两边互相写。
3. **账号匹配是按手机号的只读匹配**。用户在 Java 侧改了手机号，
   本服务的 `link_user_id` 不会跟着变 —— 这是当前实现的一个已知边界。
