# MP BFF 接口清单

> 机器可读契约以 [`../openapi/mp-api.openapi.json`](../openapi/mp-api.openapi.json) 为准，
> 可直接导入 Apifox。课程、搜索、学习、订单、支付和用户资料均经 Java 网关访问；
> BFF 只保留 `mp_account`、刷新会话与限流状态。

> 基准地址：`http://127.0.0.1:8080`（`PORT` 可配）。
> 本文只写**会给小程序端用**的部分；运维端点也列在最后。

---

## 学习助手

`/api/aigc` 提供会话创建、历史、消息、改名、删除、提问和停止生成。须登录，BFF 使用当前用户的下游令牌调用 Java 网关。`POST /answer` 返回完整回复与工具结果，`POST /stream` 逐段返回。两条接口共用 Redis 等候队列，默认同时处理 4 个请求，最多等待 32 个，等待超过 4 秒或队列已满时返回 `429` 和 `Retry-After`。Redis 不可用时返回 `503`。流式请求在结束或断开时释放名额。

## 一、通用约定

### 1.1 响应信封（与 Java 侧 `R<T>` 同形）

成功：

```json
{ "code": 200, "msg": "OK", "data": { }, "requestId": "ff6d66d7f618f000" }
```

失败：

```json
{ "code": 401, "msg": "请先登录后再操作", "data": null, "requestId": "d8eaf8df29523d1b" }
```

- `code` **与 HTTP 状态码一致**（前端看哪个都行）。
- `requestId` 同时回在响应头 `X-Request-Id` 里。**报障时带上它**，能直接定位到那一条日志。
- 分页数据的 `data` 形状固定：

```json
{ "total": 42, "pageNo": 1, "pageSize": 10, "list": [ ] }
```

> ⚠️ **没有 `pages` 字段**（曾经在本文件里写成有，是错的）。
> 当前返回 `total` / `pageNo` / `pageSize` / `list` 四项。
> 前端判断"还有没有下一页"请用：
>
> ```js
> const hasMore = pageNo * pageSize < total
> ```
>
> 或用更稳的"本页返回条数不足 `pageSize`"作为兜底 —— 后者不依赖 `total` 是否准确，
> 在数据被并发增删时也不会多请求一页空的。
> 若将来后端要补 `pages`，那属于**新增字段**（向后兼容），但在此之前
> **不要按"它有 `pages`"来写前端**。

### 1.2 认证

需要登录的接口带：

```
Authorization: Bearer <token>
```

token 由 `/api/auth/wx-login` 或 `/api/auth/phone-login` 返回，**由本服务自己签发**。
⚠️ Java 侧签发的 token 在本服务**无效**（算法与 `iss` 都不同），反之亦然。

**一对令牌**（登录与刷新都返回这一对）：

| 字段 | 是什么 | 默认有效期 | 存哪 |
|:--|:--|:--|:--|
| `token` | 访问令牌（HS256 JWT），每个业务请求都带它 | **30 分钟**（`JWT_EXPIRE_SECONDS`） | 客户端内存/Storage |
| `refreshToken` | 刷新令牌，**只**用于 `POST /api/auth/refresh` | **30 天**（`JWT_REFRESH_EXPIRE_SECONDS`） | 客户端 Storage + 服务端 Redis |

**续期流程**（前端的正确做法）：

```
业务请求 → 401 → POST /api/auth/refresh（带 refreshToken）
        → 拿到新的一对 → 用新 token **重放**刚才那个请求
```

⚠️ **三条硬约束，写错了会出安全问题或把用户踢下线**：

1. **refresh token 是一次性的**：换到新的一对之后，旧的那个立即失效；
2. **并发刷新必须单飞**：同一个 refresh token 用第二次会被判定为**重放**，
   服务端会**吊销整条会话链**（该会话下的 access token 一起拉黑，用户必须重新登录）。
   所以小程序端 `utils/request.ts` 里并发 401 只发**一次**刷新请求，
   所有等待者共享结果后各自重放自己的原请求；
3. **refresh 接口不要带 Authorization**：来续期的客户端持有的正是已经过期的 access token，
   带不带都不影响，但带上会让日志里多一条无用的 401。

### 1.3 错误码

> ⚠️ 下表按**实现**逐条核对过（`utils/errors.ts` 的 `ErrorCode` +
> `middleware/errors.ts` 的 `onError` 分支 + 各 service 的 `throw`）。
> 曾经写错的两处特别危险，已在表里标出：**账号被禁用是 403 不是 401**、
> **401 里混着"格式不对"与"真的过期"两种情况**。

| code | 含义 | 前端该怎么办 |
|:--|:--|:--|
| 400 | 参数不对。含三种：TypeBox 校验失败（`请求参数校验失败 → pageNo: …`）、业务参数非法（`msg` 直接说明，如 `status 只能是 0(未学习)/…`）、**请求体不是合法 JSON**（`请求体格式错误（期望合法的 JSON）`） | 展示 `msg`，它是**写给用户看的一句话**，不要再拼"错误码 400" |
| 401 | **未登录 / 登录已失效**，一个码覆盖多个分支：没带 `Authorization` 头（`请先登录后再操作`）、token 格式/签名/`iss` 不对或已过期（`登录凭证…，请重新登录`）、jti 已被拉黑（`登录已失效，请重新登录`）、refresh 凭证字符集非法（`刷新凭证格式不正确，请重新登录`）、**刷新重放检测触发** | 有 `refreshToken` 就先刷新并重放原请求；刷新失败再清 token + 跳登录页。⚠️ **不要按 `msg` 文案分支** —— 文案是给用户看的，会改；要分支就看 `code` |
| 403 | **不只是"越权"。两个完全不同的来源：**<br>① 越权：读别人的订单、`/api/learning/progress/:courseId` 读没买过的课（`你还没有购买该课程`）、已过学习有效期；<br>② **账号被禁用**（`账号已被禁用，请联系管理员`）—— 任何要查账号的接口都会走这条 | 展示 `msg`，**不要重试、更不要刷新**。⚠️ ②**尤其别当成"登录过期"**：`/api/auth/refresh` 对它同样返回 403，去刷 token 只会白刷一次，用户的账号不会因此解封 |
| 404 | 资源不存在（`课程不存在或已下架` / `订单不存在`…），**路由不存在也是 404**（`接口不存在：GET /api/xxx`） | 展示 `msg`；若 `msg` 是"接口不存在"，那是前端路径写错了（404 不代表业务空数据） |
| 409 | 冲突（`你已拥有以下课程，无需重复购买：…`、订单状态不允许关闭） | 展示 `msg`，引导去"我的课程" |
| 429 | **请求过于频繁（限流）** | 读 `Retry-After`（秒）提示用户稍后再试；**不要自动重试**，更不要循环重试 |
| 503 | **分三种**：依赖不可用 / 服务端没配凭据 / 限流计数不可用（登录、刷新和写接口在 Redis 故障时直接返回，读接口可用 `RATE_LIMIT_FAIL_MODE=closed` 全部拒绝） | 看 `msg`：含"未配置"就是配置问题，不要自动重试 |
| 500 | 服务内部错误 | 提示 + 带上 `requestId` 让用户反馈；**不会返回堆栈** |

**429 的响应头**（限流触发时一定带）：

```
Retry-After: 37                 # 还要等多少秒（RFC 9110）
X-RateLimit-Limit: 240          # 该档位的阈值
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 37
X-RateLimit-Scope: ip | account # 是哪个维度拦的（按 IP 还是按账号）
X-RateLimit-Rule: read/1m:ip    # 哪条规则拦的，排查时用
```

> 阈值与分档理由见 `.env.example` 的"限流"一节与 `docs/architecture.md` 第十节。

### 1.4 所有 id 都是字符串

雪花 id 是 19 位十进制，超过 JS 的 `Number.MAX_SAFE_INTEGER`（2^53 ≈ 9e15）。
所以**请求与响应里的 id 一律是字符串**，前端不要 `Number()` 转换，
否则末几位会被静默改写（表现为"明明存在却查不到"）。
URL 参数也不例外（`/api/course/detail/1549025085494521857`）。

### 1.5 时间与金额

- 时间是**库里的原样字符串**（`YYYY-MM-DD HH:mm:ss`），不做时区换算。
- `price` 单位是**分**（整数）；同时给一个 `priceText`（如 `"199.00"`）供直接展示，
  服务端用整数除法拼串，避免浮点误差。

---

## 二、认证 `/api/auth`

### POST `/wx-login`

`wx.login()` 的 `code` 换 openid，首次登录自动建 `mp_account`。

```json
{ "code": "081xxx", "nickName": "可选", "avatarUrl": "可选" }
```

`code` 是**一次性**的，用第二次微信会报错。

**200 响应**：

```json
{
  "token": "eyJ...",
  "expiresIn": 1800,
  "refreshToken": "rt.xxxxxxxxxxxxxxxxxxxxxx.yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
  "refreshExpiresIn": 2592000,
  "userInfo": { "accountId": "…", "userId": "…", "name": "…", "icon": "…", "linked": false }
}
```

`linked=true` 表示按手机号匹配到了 Java 侧的老账号（`userId` = `link_user_id`）。

> `refreshToken` / `refreshExpiresIn` 是**新增字段**：原来的 `token` / `expiresIn` 名字与含义都没变，
> 老客户端忽略新字段即可照常工作（只是会在 30 分钟后需要重新登录）。
> 服务端 Redis 不可用时 `refreshToken` 会返回 `null`（**照常登录**，只是这一次没有续期能力）——
> 登录是唯一的入口，缓存抖动不该让所有人进不来。

**503**：服务端没配 `WX_MINIAPP_APPID` / `WX_MINIAPP_SECRET` 时返回，`msg` 会说清缺什么。
前端可以先打 `/config-status` 预检，避免用户点了按钮才报错。

### POST `/phone-login`

`getPhoneNumber` 回调返回的 `code`（新版接口用 `code`，不是 `encryptedData`）。

```json
{ "code": "…" }
```

响应形状与 `/wx-login` 相同。⚠️ 手机号登录的账号**没有 openid**，
调 `/api/pay/prepay` 会得到明确提示（小程序支付必须要 openid）。

### POST `/refresh`

用 refresh token 换**新的一对** token。**不需要登录**（来续期的正是已过期的一方）。

```json
{ "refreshToken": "rt.…" }
```

**200**：与登录同形（`token` / `expiresIn` / `refreshToken` / `refreshExpiresIn` / `userInfo`）。

**错误**（三行 401 的来源完全不同，前端一律按 `code` 分支，**不要按 `msg` 文案分支**）：

| HTTP | 什么时候 | msg |
|:--|:--|:--|
| 400 | `refreshToken` 长度不合法（< 40 或 > 256）／不是字符串／请求体不是合法 JSON | `请求参数校验失败 → refreshToken: …` —— **TypeBox 在进业务代码之前就拦掉了** |
| 401 | **长度合法、但字符集不合法**（不是 `rt.<22位>.<43位>` 这个形状，含键注入尝试） | `刷新凭证格式不正确，请重新登录` —— 由 `parseRefreshToken` 判空后抛出 |
| 401 | token 在 Redis 里不存在 / 已过期 / 已被轮换过 | `登录已失效，请重新登录` |
| 401 | **重放检测触发**（这个 token 已经被用过一次） | `检测到登录凭证被重复使用，为保护账号安全已强制下线，请重新登录` |
| **403** | **账号已被禁用**（`mp_account.status != 1`） | `账号已被禁用，请联系管理员` —— ⚠️ **不是 401**。它由 `getAccount`（内部 `assertActive`）抛出，意思是"凭证本身有效，但这个账号不能用了"，去刷新/重试都没有意义 |
| 503 | Redis 不可用 | `会话存储暂时不可用…`（这个操作必须真的发生，**不降级**） |

> ⚠️ **400 与 401 的这条分界是实测出来的**：长度检查在 schema 里（400），
> 字符集检查在 `parseRefreshToken` 里（401）。写实现相关的前端分支时别只看长度 ——
> `rt.` 后面塞 60 个 `!` 拿到的是 **401**，那会触发"清 token + 跳登录页"这条链路。

> ⚠️ **403 与其它分支的顺序（这是个安全相关的细节，写反了代价很大）**：
> 账号检查（`peekChainAccountId` → `getAccount`）发生在**轮换之前**。
> 也就是说账号被禁用时，**用户的 refresh token 没有被消费掉** ——
> 账号恢复后，同一个 token 还能继续刷新。
>
> 反过来写（先轮换、再查账号）会同时造成两个后果：① 用户重试同一个 token 时
> 它已被标记为"用过"，直接命中**重放检测**、整条链被吊销 —— 表现是"莫名其妙被强制下线"，
> 而真正的原因（账号被禁用）从没告诉他；② 每次都产生一条**假的**"凭证可能已泄露"告警，
> 而那是这套方案里**唯一**的安全信号，被假信号淹没等于没有。
> 这条顺序有实测锁着：禁用账号 → 403 → 重新启用 → **同一个 token** 仍能刷出 200。

⚠️ **轮换语义**：每次调用都会签发新的 refresh token 并让旧的一步失效。
重放检测触发时**整条链**（这次登录会话）都会被吊销，包括配对的 access token
（被写进 Redis 黑名单，残余窗口为 0）。服务端同时记一条 `warn` 日志
（`检测到 refresh token 重放…`）—— 这是"账号可能已被入侵"的唯一信号，应当接监控告警。

### GET `/config-status`

不需要登录。前端登录页预检用：

```json
{ "wxConfigured": false, "wxPayConfigured": false, "tokenExpireSeconds": 1800, "refreshExpireSeconds": 2592000 }
```

**不泄露任何凭据内容**，只说配没配。

### GET `/me` 🔒

当前账号：`{ accountId, userId, openid, cellPhone, name, icon, linked, status, createTime }`。

### POST `/logout` 🔒

拉黑当前 access token 的 `jti`，**并吊销 refresh 会话**。
请求体可选：

```json
{ "refreshToken": "rt.…" }
```

| 传了 refreshToken | 行为 |
|:--|:--|
| 是 | 只吊销**这一条**会话（其它设备不受影响） |
| 否（老客户端、手工调用） | 吊销该账号的**全部** refresh 会话（宁杀错不放过） |

响应：`{ "loggedOut": true, "refreshRevoked": { "mode": "chain"|"all"|"none", "chains": 1 } }`。

> ⚠️ 为什么"不带 refreshToken 就全杀"：登出的语义是"我退出了"。
> 只拉黑 access token 的话，那条 refresh 链还能把会话续命到它的 TTL（默认 30 天）——
> 用户以为退出了，实际上还有一条能换出新 token 的链路。多杀几个会话的代价（重新登录）
> 远小于留一个静默后门的代价。

### GET `/accounts/:accountId` 👤

运维排查用。只返回 `{ accountId, status, linked, createTime }` ——
**不返回手机号、openid、昵称**。

---

## 三、课程 `/api/course`

### GET `/list`

| 参数 | 类型 | 说明 |
|:--|:--|:--|
| `categoryId` | string | 一/二/三级分类 id 都可以传（服务端按 level 选对应列） |
| `courseType` | int | `1` 直播 / `2` 录播 |
| `free` | int | `0` 付费 / `1` 免费 |
| `sort` | string | `default` / `new` / `hot` / `score` / `price_asc` / `price_desc` / `section`（**白名单**，其它值走默认） |
| `pageNo` / `pageSize` | int | 默认 `1` / `10`，上限由 `PAGE_SIZE_MAX` 控制（默认 50） |

列表项字段见 `CourseView`：`id, name, courseType, coverUrl, firstCateId, secondCateId,
thirdCateId, free, price, priceText, status, sectionNum, score, scoreText, mediaDuration,
validDuration, purchaseStartTime, purchaseEndTime, publishTime`。

只返回 `deleted = 0 AND status = 2`（已上架）的课程。

### GET `/detail/:id` 👤

`CourseView` + `{ categories: {first,second,third}, teachers: [...], catalogues: [...], purchased: bool }`。

- 未登录时 `purchased` 恒为 `false`（带了合法 token 就会查）。
- 下架/待上架课程返回 **404**（对小程序端表现为"不存在"，不暴露状态）。
- **不做** `purchaseEndTime` 过滤（见 `docs/architecture.md` 第九节）；
  前端可据 `purchaseEndTime` 自行提示，但**真正的校验在下单接口**。

**404** `{ "code": 404, "msg": "课程不存在或已下架" }`

### GET `/detail/:id/catalogues`

只要目录（两级树），前端在"目录"折叠面板展开时按需拉取。

节点：`{ id, name, cIndex, type, trailer, playBack, livingStartTime, livingEndTime, children: [] }`。

### GET `/categories`

| 参数 | 说明 |
|:--|:--|
| `parentId` | 按父级筛 |
| `level` | `1` / `2` / `3` |

扁平数组，只返回 `deleted = 0 AND status = 1`（启用）的分类。

### GET `/categories/tree`

分类树，最多三级，一次返回。

### GET `/recommend/:kind`

`kind` ∈ `best`（好评）/ `new`（新课）/ `free`（免费）。
query 支持 `limit`（默认 6，上限 20）。不是这三种会返回 **400** 并列出可选值。

---

## 四、搜索 `/api/search`

### GET `/courses`

| 参数 | 说明 |
|:--|:--|
| `key` | **必填**，1~32 字符。空关键词返回 **400**（不返回全表） |
| `categoryId` / `sort` / `pageNo` / `pageSize` | 同上 |

BFF 将关键词和分页条件转发给 `tj-search`，由 Elasticsearch 查询已上架课程。

### GET `/hot`

| 参数 | 说明 |
|:--|:--|
| `limit` | 默认 10，上限 50 |
| `withScore` | `true` 时额外返回带权重的列表（词云按热度改字号用） |

```json
{ "list": ["Java", "前端"], "scored": [{ "keyword": "Java", "score": 2 }, { "keyword": "前端", "score": 1 }] }
```

词表来自 `tj-search`，按课程销量排序。`scored` 中的权重按榜单名次计算。

---

## 五、学习 `/api/learning` 🔒

### GET `/my-courses`

| 参数 | 说明 |
|:--|:--|
| `status` | 不传 = 全部；`1` = 在学，`2` = 已学完（对应小程序两个 tab） |
| `pageNo` / `pageSize` | 同上 |

项：`{ lessonId, courseId, courseName, coverUrl, status, learnedSections, totalSections,
progressPercent, latestSectionId, latestLearnTime, expireTime, expired }`。

- `progressPercent` 是 **0~100 的整数**，服务端算好（避免各端算法不一致）。
- `expired` 按 `expireTime` **实时**判断，不是只看 `status`。
- 课程被逻辑删除时不出现在列表里；**已下架但已购买**的课程仍然保留（有意的产品判断）。

### GET `/progress/:courseId` 🔒

某门课的进度明细（含每个小节看到第几秒）。读别人的课返回 **403/404**。

### POST `/progress` 🔒

播放器定时调用。

```json
{ "courseId": "…", "sectionId": "…", "moment": 128, "finished": false }
```

- `moment` 是视频当前播放到第几秒（0 ~ 86400）。
- `finished` **只会从 `false` 变 `true`，不会被反向覆盖** ——
  用户把进度条拖回开头不会取消"已学完"。

---

## 六、订单 `/api/order` 🔒

### 购课清单 `/api/cart`

三个操作都按当前登录账号同步 Java 购物车，订单最终金额由下单服务计算。

- `GET /api/cart` 返回购课清单。每项含 `id`、`courseId`、`name`、`coverUrl`、当前价格 `price`（分）和失效标记 `expired`。
- `POST /api/cart` 接受 `{ "courseId": "…" }`，用于加入课程。重复添加同一门课程保留一个条目。
- `DELETE /api/cart?ids=…` 接受逗号分隔的购物车条目 ID，每次最多 20 个。

### POST `/create`

```json
{ "courseIds": ["1549025085494521857"] }
```

1~20 门课。

⚠️ **不接受前端传的金额** —— 价格一律以数据库为准。这是防"改价格"攻击的唯一正确做法。

**200**：`{ ...order, needPay: bool }`

- `needPay=false` 表示总金额为 0（免费课），订单已**直接开通**，前端应跳过支付面板。
  否则用户会进入一个"应付 0 元"的支付流程，微信会报错（`total_fee` 不能为 0）。
- **409** 已拥有该课程（`msg` 里带课程名）。
- **404** 课程不存在或已下架。

### GET `/list`

`status`：`1` 待支付 / `2` 已支付 / `3` 已关闭 / `4` 已完成 / `5` 已报名 / `6` 已申请退款；不传 = 全部。

### GET `/detail/:id`

订单详情（含明细 `details`）。别人的订单返回 403/404。

### POST `/close/:id`

关闭订单（**仅待支付状态可关**）。

---

## 七、个人资料 `/api/profile` 🔒

### GET `/`

资料 + `missingFields`（还缺哪些字段，前端直接拿来渲染"完善资料"引导，不用自己判断）。

### PUT `/`

```json
{ "name": "…", "icon": "http…", "gender": 1, "email": "…", "birthday": "2000-01-01",
  "province": "…", "city": "…", "intro": "…" }
```

⚠️ 路径是 `PUT`（贴合前端习惯）但**语义是 PATCH**：只更新显式传了的字段，
未传的不会被清空。真正的 PUT 语义"整体替换"会让只想改昵称的请求把头像是清掉。

- 传了白名单外的字段（如 `status`）→ **400**，`msg` 指出是哪个字段。
- `email` 校验格式；`icon` 必须是 `http(s)://`（挡掉 `javascript:` 协议）。
- 写的是本服务自己的 `tj_user.mp_account`，**不会改 Java 侧的 `tj_user.user_detail`**。

响应 `{ updated: ["name"], profile: { … } }`。

---

## 八、支付 `/api/pay`

### GET `/readiness`

**无需登录**（小程序要在登录前就提示"支付不可用"）。

```json
{ "configured": true, "missing": [],
  "signType": "upstream-java", "notifyUrlConfigured": true }
```

支付凭据由 Java `tj-pay` 管理，BFF 不持有商户 API 密钥。

### POST `/prepay` 🔒

```json
{ "orderId": "…" }
```

**200**：返回给 `uni.requestPayment` 的 5 个参数
（`timeStamp, nonceStr, package, signType, paySign`，另带 `prepayId` 便于排查）。

- **503** 未配置支付凭据（`msg` 列出缺哪几项）。
- 订单不是待支付 / 不是自己的 → 400 / 403/404。
- 账号没有 openid（手机号登录）→ 明确提示。

### GET `/status?orderId=…` 🔒

查支付状态。客户端在支付完成后轮询兜底（微信回调可能延迟）。

### POST `/notify/wx`

微信支付结果回调。**请求体是 XML**，用 API 密钥验签。

- 不需要 token（微信不可能带我们的 token），鉴权靠**验签**。
- 响应也是 XML（`<return_code>SUCCESS|FAIL</return_code>`）——
  回 JSON 会让微信认为通知失败并一直重试。
- ⚠️ **不要给这个路由加 `body` schema**：验签需要请求体**原文**，
  Elysia 一旦解析 body 就会消费掉流，签名将**永久**校验失败。

---

## 九、运维端点（不需要登录）

| 方法 | 路径 | 说明 |
|:--|:--|:--|
| GET | `/` | 服务说明（含当前 worker pid、端口共享形态） |
| GET | `/health` | 综合健康：`status` = `ok`/`degraded`/`down`，**含处理该请求的 worker pid**、MySQL/Redis/Java 网关/迁移检查、功能开关 |
| GET | `/health/live` | 存活探针（不碰依赖），`{ alive: true, pid }` |
| GET | `/health/ready` | 就绪探针，依赖不可用 → **HTTP 503** |
| GET | `/version` | `{ name, pid, node, env }` |

`/health` **永远返回 200**（除非进程没起来），用 `status` 字段表达退化 ——
理由见 `docs/architecture.md` 第七节。

---

## 十、本地自检命令

```bash
node scripts/verify-cluster.mjs    # 上面所有"不需要登录"的端点 + 多 worker 分发证明
node scripts/verify-api.mjs        # 全链路（含登录/下单/学习/支付错误路径），需要 MySQL+Redis
```

`verify-api.mjs` 会真的写库，但用固定的测试账号（`999999999999999999`）并在结束后清理干净。
