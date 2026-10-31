# MP BFF 与 Java 服务边界

## 1. 总原则

| 能力 | 归属 |
|:--|:--|
| 小程序登录、微信 openid、手机号账号 | tj-mp-api |
| 小程序专用展示模型 | tj-mp-api |
| 课程、分类、目录 | tj-course |
| 搜索、推荐、热词 | tj-search |
| 学习计划与进度 | tj-learning |
| 订单状态机、价格 | tj-trade |
| 支付单、验签、回调、对账 | tj-pay |
| Java 用户主档案 | tj-user |
| 网关鉴权、用户头注入 | tj-gateway |

## 2. 请求路径

| 能力 | Java 内部入口（经网关） | MP BFF 对外入口 |
|:--|:--|:--|
| 课程列表/搜索 | `GET /search/v2/courses/portal` | `GET /api/course/list`、`GET /api/search/courses` |
| 推荐 | `GET /search/v2/recommend/{kind}` | `GET /api/course/recommend/{kind}` |
| 课程详情 | `GET /course/v2/course/{id}` | `GET /api/course/detail/{id}` |
| 分类 | `GET /course/v2/categorys/getAllOfOneLevel` | `GET /api/course/categories` |
| 我的课程 | `GET /learning/v2/lessons/page` | `GET /api/learning/my-courses` |
| 学习记录 | `/learning/v2/learning-records/**` | `/api/learning/progress/**` |
| 订单 | `/trade/v2/orders/**` | `/api/order/**` |
| 支付 | `/pay/v2/pay-orders/**`、`/pay/v2/notify/wx` | `/api/pay/**` |
| 当前用户资料 | `GET /user/v2/users/me` | `GET /api/profile` |

## 3. 令牌

| 项 | Java 网关 | MP BFF |
|:--|:--|:--|
| 小程序持有的 token | 不直接持有 | BFF HS256 token |
| 服务端下游 token | RS256，issuer=`tj-auth` | BFF 为业务 userId 签发 5 分钟 token |
| refresh | Java Cookie refresh | BFF 响应体 refresh token + Redis 一次性轮换 |
| 吊销 | Java Redis JTI / 管理端会话 | BFF Redis JTI + refresh chain |

## 4. 数据访问

旧实现直连 `tj_course`、`tj_learning`、`tj_trade`、`tj_pay`、`tj_user.user_detail`。
BFF 重构后这些访问全部移除。

保留：

- `tj_user.mp_account`：小程序微信身份和移动端资料；
- Redis：BFF refresh chain、access token 吊销名单、限流计数。

这两类状态属于 BFF 自身域，不属于 Java 业务表。

## 5. 响应与错误

BFF 与 Java 都用：

```json
{
  "code": 200,
  "msg": "OK",
  "data": {},
  "requestId": "ff6d66d7f618f000"
}
```

BFF 会：

- 保留可操作的 Java 4xx `msg`；
- 把上游 5xx 转成依赖不可用 503，避免向小程序暴露堆栈；
- 给每个响应写 `X-Request-Id`；
- 在 OpenAPI 中声明字段、鉴权和错误响应。

## 6. 支付

`WXPAY_APPID`、`WXPAY_MCH_ID`、`WXPAY_API_KEY`、通知地址与一次性签名只在
Java `tj-pay` 配置。BFF：

1. 从 Java 订单服务读取订单和金额；
2. 用 MP 账号中的 openid 调 Java 小程序预支付接口；
3. 把 Java 的 `prepayId` 转换成 `uni.requestPayment` 需要的 5 个参数；
4. 支付回调原始 XML 原样转发到 `/pay/v2/notify/wx`。
