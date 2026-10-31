# MP BFF 架构

## 1. 定位

`TJ_Project_Mp_Api` 是小程序专用 Backend for Frontend，不是第二套领域后端。

它负责：

- 微信 `code2session`、手机号登录和小程序账号身份；
- BFF access token、一次性 refresh token 轮换与登出吊销；
- 小程序 DTO 聚合、字段降级和移动端展示模型；
- IP/账号双维度限流；
- 为当前用户签发短 TTL Java 下游 token；
- 把统一响应、requestId 和错误码稳定输出给 `TJ_Project_Mp`。

它不负责：

- 直接读写课程、学习、订单、支付业务表；
- 重新实现课程搜索、库存价格、订单状态机或支付验签；
- 持有微信支付商户 API 密钥；
- 绕过 Java 网关直接访问领域服务。

## 2. 请求链路

```text
小程序
  |
  | Authorization: MP BFF HS256 token
  v
tj-mp-api / Elysia
  |
  +-- /api/auth/**     -> 微信 + mp_account + Redis 会话
  |
  +-- /api/course/**   -> course BFF -> Java Gateway -> tj-search/tj-course/tj-user/tj-learning
  +-- /api/search/**   -> search BFF -> Java Gateway -> tj-search
  +-- /api/learning/** -> learning BFF -> Java Gateway -> tj-learning
  +-- /api/order/**    -> order BFF -> Java Gateway -> tj-trade
  +-- /api/pay/**      -> pay BFF -> Java Gateway -> tj-pay
  +-- /api/profile/**  -> profile BFF -> mp_account + Java Gateway -> tj-user
```

BFF 调用网关时使用 `gateway-token.service.ts` 签发短 TTL RS256 token。该 token
包含当前业务 `userId`、`roleId=2`、`roleName=student`、`type=2` 和
`loginScope=user`，前端不可见。公开课程接口使用匿名系统身份
`GATEWAY_ANONYMOUS_USER_ID=0`。

## 3. 双层令牌

| 层 | 算法 | 默认 TTL | 持有者 | 用途 |
|:--|:--|:--|:--|:--|
| MP BFF access token | HS256 | 30 分钟 | 小程序 | 访问 BFF |
| MP BFF refresh token | 随机串 + Redis | 30 天 | 小程序 | 一次性刷新，检测重放 |
| Java 下游 token | RS256 | 5 分钟 | 仅 BFF 内存 | 经 Java 网关调用领域服务 |

约束：

1. 前端并发 401 必须单飞刷新，否则一次性 refresh token 会被判重放。
2. BFF 私钥只通过 Secret 挂载到 `tj-mp-api` Pod，不写入环境变量或前端。
3. 下游 token 不落库、不返回客户端，只按 userId 在 worker 内短期缓存。
4. 生产环境应进一步把该端点替换为 auth-service 内部的 BFF token exchange，
   并把 NetworkPolicy 限制为只允许 `tj-mp-api` 访问 auth。

## 4. 数据所有权

| 数据 | 权威来源 | BFF 权限 |
|:--|:--|:--|
| `mp_account` | tj-mp-api | 读写 |
| BFF refresh chain / token blacklist / rate limit | Redis | 读写 |
| 课程、分类、目录 | tj-course | 经网关只读 |
| 搜索索引与推荐 | tj-search | 经网关只读 |
| 学习计划与记录 | tj-learning | 经网关读写 |
| 订单 | tj-trade | 经网关读写 |
| 支付单、回调、对账 | tj-pay | 经网关转发 |
| Java 用户档案 | tj-user | 经网关读取 |

`mp_account` 是必要的身份例外：`tj_user.user` 没有 openid/unionid 字段，
纯微信用户不能安全写入 Java 用户主表。BFF 只按手机号通过
`GET /user/v2/users/ids` 查找可关联的 Java 学员 id，不直接读取 `tj_user.user`。

## 5. 代码分层

```text
src/
  app.ts                     Elysia 装配
  routes/                    参数校验、鉴权声明、统一信封
  bff/                       移动端模型与跨服务聚合
  services/auth.service.ts   小程序账号与身份
  services/token.service.ts  一次性 refresh 链
  services/gateway*.ts       Java 网关客户端与短 TTL 身份
  db/mysql.ts                仅连接 tj_user 的 mp_account
  db/redis.ts                会话、吊销名单、限流
  middleware/                requestId、鉴权、错误、限流
  utils/                     JWT、HTTP、XML、日志、错误
openapi/                     Apifox 导入文件
```

业务规则修改应进入 Java 领域服务。`src/bff/*` 只做协议映射、字段降级和必要的多接口聚合。

## 6. 稳定性

- Java 网关是不可用的关键依赖时，`/health` 报告 `status=down`，
  `/health/ready` 返回 503，BFF 不被标记为可接流量。
- CI 不启动完整 Java 仓库；集成 job 只用 `scripts/mock-gateway.mjs` 验证
  `/actuator/health` 契约，详见 [`ci.md`](ci.md)。
- `livenessProbe` 使用 `/health/live`，不会因为 Java 或数据库短暂抖动重启进程。
- 支付回调保留原始 XML，不做 JSON 解析，直接转发给 `tj-pay`。
- 上游错误消息可透传为 4xx；5xx 转换为 BFF 的依赖不可用错误。
- 课程/学习/订单响应在 BFF 统一转换，不让小程序依赖 Java 内部字段名。

## 7. OpenAPI

执行：

```text
pnpm run openapi
pnpm run verify:openapi
```

产物：

```text
openapi/mp-api.openapi.json
```

该文件为 OpenAPI 3.0.3，可直接导入 Apifox。
