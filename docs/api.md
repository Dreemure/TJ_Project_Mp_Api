# 接口清单

> 基准地址：`http://127.0.0.1:8080`（`PORT` 可配）。
> 本文只写**会给小程序端用**的部分；运维端点也列在最后。

---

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

### 1.3 错误码

| code | 含义 | 前端该怎么办 |
|:--|:--|:--|
| 400 | 参数不对 | 展示 `msg`（已经写成可读的一句话，如 `pageNo: 期望 ≥ 1`） |
| 401 | 未登录 / 登录已失效 | 清 token + 跳登录页 |
| 403 | 越权（读了不属于自己的数据） | 提示无权限，不要重试 |
| 404 | 资源不存在 | 提示"课程不存在或已下架"这类文案 |
| 409 | 冲突（例如重复购买） | 展示 `msg`，引导去"我的课程" |
| 503 | **分两种**：依赖不可用（可重试）/ 服务端没配凭据（重试无用） | 看 `msg`：含"未配置"就是后者，不要自动重试 |
| 500 | 服务内部错误 | 提示 + 带上 `requestId` 让用户反馈；**不会返回堆栈** |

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
  "expiresIn": 604800,
  "userInfo": { "accountId": "…", "userId": "…", "nickName": "…", "icon": "…", "linked": false }
}
```

`linked=true` 表示按手机号匹配到了 Java 侧的老账号（`userId` = `link_user_id`）。

**503**：服务端没配 `WX_MINIAPP_APPID` / `WX_MINIAPP_SECRET` 时返回，`msg` 会说清缺什么。
前端可以先打 `/config-status` 预检，避免用户点了按钮才报错。

### POST `/phone-login`

`getPhoneNumber` 回调返回的 `code`（新版接口用 `code`，不是 `encryptedData`）。

```json
{ "code": "…" }
```

响应形状与 `/wx-login` 相同。⚠️ 手机号登录的账号**没有 openid**，
调 `/api/pay/prepay` 会得到明确提示（小程序支付必须要 openid）。

### GET `/config-status`

不需要登录。前端登录页预检用：

```json
{ "wxConfigured": false, "wxPayConfigured": false, "tokenExpireSeconds": 604800 }
```

**不泄露任何凭据内容**，只说配没配。

### GET `/me` 🔒

当前账号：`{ accountId, userId, openid, nickName, icon, linked, status, createTime }`。

### POST `/logout` 🔒

把当前 token 的 `jti` 写进 Redis 黑名单（cluster 下各 worker 共享）。响应 `{ loggedOut: true }`。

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

⚠️ 当前实现是 `course.name LIKE %key%`（**不是**全文检索，见 `docs/architecture.md`）。
`%` 与 `_` 已被转义成字面量，搜 `%` 不会命中全表。

### GET `/hot`

| 参数 | 说明 |
|:--|:--|
| `limit` | 默认 10，上限 50 |
| `withScore` | `true` 时额外返回带权重的列表（词云按热度改字号用） |

```json
{ "list": ["Java", "前端"], "scored": [{ "word": "Java", "score": 12 }] }
```

Redis 不可用时返回**内置兜底词**（不会 500）。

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
{ "configured": false, "missing": ["WXPAY_APPID","WXPAY_MCH_ID","WXPAY_API_KEY"],
  "signType": "MD5", "notifyUrlConfigured": false }
```

只列**缺哪几个环境变量名**，不含任何密钥内容。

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
| GET | `/health` | 综合健康：`status` = `ok`/`degraded`/`down`，**含处理该请求的 worker pid**、MySQL/Redis/迁移检查、功能开关 |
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
