# 多副本部署：限流、令牌缓存与指标

本文说明 P1 审计项（多副本各自为政）与 P2 网关弹性参数。所有配置都在
[`.env.example`](../.env.example) 有对应条目；这里集中列出含义、默认值和取值约束。

## 1. 共享存储

服务启动时按 `REDIS_URL` → `REDIS_HOST`/`REDIS_PORT` 的顺序选择 Redis；
两者都没有配置时退回进程内存，并在启动日志打一条 warn。

| 数据 | 键格式 | TTL | Redis 故障时 |
|:--|:--|:--|:--|
| 限流窗口 | `mp:rl:<captcha\|login\|refresh\|read\|write>:<窗口秒>:<主体>`（主体为 `ip:<ip>` / `acct:<sub>` / `user:<uid>`） | 窗口长度（60 / 3600 秒） | 不降级内存；按 `RATE_LIMIT_FAIL_MODE` 503 或放行 |
| 委托令牌 | `mp:gw:token:<DPoP jkt>:<userId>` | `token.exp - now - 30s`，至少 1 秒 | 退回本地 Map，本副本继续可用 |
| 指标总数 | `mp:metrics:http:requests:total` | `METRICS_RETENTION_SECONDS`，每次自增续期 | 退回本地计数 |
| 指标分状态 | `mp:metrics:http:responses:2xx`（3xx/4xx/5xx 同） | 同上 | 退回本地计数 |

- **限流**用主存储：配了 Redis 但连接未就绪时直接按失败策略处理，绝不静默退回内存。
  原因是一个副本一份计数会把 `10 次/分钟` 变成 `10 × 副本数 次/分钟`。
- **令牌缓存与指标**用可降级存储：单次 Redis 操作失败会退回内存并打一次 warn，
  恢复后自动切回。指标写入是 fire-and-forget，最多丢一两个计数，不增加响应尾延迟。
- 令牌缓存键包含 DPoP 公钥指纹（`jkt`）。多副本要共享同一份令牌，必须给所有副本
  配置同一把 `GATEWAY_DPOP_PRIVATE_KEY_PATH`；否则各副本键空间不同，这是安全正确
  的退路，不是缓存失效。
- 清理令牌缓存只清本进程，**不做** `SCAN`/`KEYS` 全量删除；Redis 条目按自身 TTL 过期。

## 2. 网关弹性参数

| 变量 | 默认值 | 范围 | 含义 |
|:--|--:|--:|:--|
| `GATEWAY_TIMEOUT_MS` | 8000 | 500~60000 | 单次上游请求超时（毫秒） |
| `GATEWAY_READINESS_TIMEOUT_MS` | 3000 | 500~30000 | `/health` 探测网关 `/actuator/health` 的超时（毫秒），独立于业务超时 |
| `GATEWAY_DPOP_PRIVATE_KEY_PATH` | 空（临时密钥） | 文件路径 | DPoP EC P-256 私钥；多副本必须指向同一把，否则令牌缓存无法跨副本复用 |
| `GATEWAY_MAX_RETRIES` | 1 | 0~5 | 幂等请求（GET/HEAD）遇到网络错误/超时/5xx 的重试次数，不含首次；非幂等请求不重试 |
| `GATEWAY_RETRY_DELAY_MS` | 120 | 0~5000 | 两次尝试之间的固定退避（毫秒） |
| `GATEWAY_CIRCUIT_FAILURE_THRESHOLD` | 5 | 1~100 | 连续失败多少次后打开熔断 |
| `GATEWAY_CIRCUIT_OPEN_MS` | 30000 | 1000~600000 | 熔断打开时长；到期进入半开，只放一个探测请求 |
| `GATEWAY_CACHE_STALE_MIN_SECONDS` | 300 | 0~86400 | GET 缓存回源失败时，过期数据的最短保留时长；实际值取 `max(它, 缓存 TTL × 5)` |
| `GATEWAY_CACHE_STALE_MAX_SECONDS` | 604800 | min~2592000 | 过期数据保留上限，防止超长 TTL 撑爆 Redis |

熔断状态目前按 worker 进程各持一份，不是跨副本共享；阈值是"单个 worker 连续失败"。
对上游的整体保护仍由所有 worker 共同形成，只是打开/半开时刻可能相差一个探测周期。

## 3. 限流与验证码

| 变量 | 默认值 | 含义 |
|:--|--:|:--|
| `RATE_LIMIT_ENABLED` | true | 总开关 |
| `RATE_LIMIT_FAIL_MODE` | open | Redis 不可用时：`open` 读接口放行、认证/刷新/写接口 503；`closed` 全部 503 |
| `RATE_LIMIT_TRUST_PROXY` | auto | 是否信任 `X-Forwarded-For`/`X-Real-IP`；`auto` 仅在 proxy 形态信任 |
| `RATE_LIMIT_CAPTCHA_PER_MINUTE` | 10 | `/api/auth/captcha` 每 IP 每分钟次数，超限 429 + `Retry-After` |
| `RATE_LIMIT_LOGIN_PER_MINUTE` / `_PER_HOUR` | 10 / 60 | 登录接口每 IP 阈值 |
| `RATE_LIMIT_REFRESH_PER_MINUTE` / `_PER_HOUR` | 20 / 120 | 刷新接口每 IP 阈值 |
| `RATE_LIMIT_READ_PER_MINUTE` | 240 | 读接口每 IP、每账号各一份 |
| `RATE_LIMIT_WRITE_PER_MINUTE` | 60 | 写接口每 IP、每账号各一份 |
| `RATE_LIMIT_USER_PER_MINUTE` | 120 | 已验签业务用户（JWT uid）读写共用 |

`/health`、`/health/live`、`/health/ready`、`/version`、`/metrics` 豁免限流。

## 4. 指标

| 变量 | 默认值 | 含义 |
|:--|--:|:--|
| `METRICS_RETENTION_SECONDS` | 604800 | Redis 指标键保留时长（秒），范围 60~2592000；每次自增续期 |
| `OBSERVABILITY_ACCESS_LOG` | true | 是否输出访问日志 |
| `OBSERVABILITY_SLOW_REQUEST_MS` | 1000 | 慢请求告警阈值（毫秒） |

配置 Redis 后 `/metrics` 的 `mp_http_requests_total` 与分状态计数是**多副本汇总**，
`mp_metrics_distributed` 为 1；P95 与样本数仍是当前 worker 的进程内数据，
带 `worker="<pid>"` 标签。Redis 读取失败时回退本地计数，`mp_metrics_distributed` 为 0。

## 5. 上线检查

1. 所有副本配置同一个 `REDIS_URL`（或同一组 host/port/db）。
2. 所有副本挂载同一把 `GATEWAY_DPOP_PRIVATE_KEY_PATH`，权限只读。
3. 确认启动日志没有"未配置 Redis"或"多副本下不再一致"的 warn。
4. 连续请求同一个 `/api/auth/captcha` 超过阈值，确认 429 且 `Retry-After` 存在。
5. 观察 `/metrics` 的 `mp_metrics_distributed` 是否为 1。
