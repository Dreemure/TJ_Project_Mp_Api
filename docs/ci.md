# GitHub Actions：不启动完整 Java 服务的 CI 策略

## 1. 为什么 CI 需要网关 mock

MP API 已改为 BFF。`/health` 与 `/health/ready` 会把 Java 网关
`/actuator/health` 作为关键依赖：网关不可用时 BFF 不应接收业务流量。

MP 仓库的 GitHub Actions 只 checkout 当前仓库，没有 Spring Cloud 主仓库的
源码、MySQL 业务表、Nacos 和全部 Java 服务。因此两个集成 job：

- `integration-refresh`
- `integration-ratelimit`

需要启动一个最小健康契约 mock，否则服务会一直报告 `gateway.ok=false`，
等待 `status:ok` 的步骤会超时失败。

## 2. mock 的边界

脚本：`scripts/mock-gateway.mjs`

只实现：

```text
GET /actuator/health -> HTTP 200 {"status":"UP"}
```

其它路径明确返回 HTTP 404。它不会伪造课程、用户、订单或支付结果，也不会
用于生产部署。生产环境必须连接真实 Java Gateway。

CI 中通过 job 级环境变量指向本地 mock：

```text
GATEWAY_BASE_URL=http://127.0.0.1:10010
```

## 3. 本地运行

```bash
pnpm run mock:gateway
```

另开终端启动 MP API，再运行 refresh 或限流验收脚本。该 mock 只适合验证
BFF 的健康检查与不依赖 Java 业务数据的会话/限流链路。

## 4. 生产语义没有放宽

- Java 网关不可用时，`/health/ready` 仍返回 HTTP 503。
- `/health` 仍把网关写入 `checks.gateway`，并参与关键依赖判断。
- CI 的 `smoke` job 不启动网关 mock，专门验证“依赖全部不可用时进程仍能响应”。
- 真实 Java 网关到 BFF 的业务契约仍由 Java 集成测试和 K8s 部署验收覆盖。
