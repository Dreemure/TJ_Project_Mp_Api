# Apifox OpenAPI 导入

## 文件

```text
TJ_Project_Mp_Api/openapi/mp-api.openapi.json
```

格式：OpenAPI 3.0.3，包含 33 个操作、请求参数、核心响应模型和 Bearer 鉴权。

## 重新生成

```powershell
cd TJ_Project_Mp_Api
pnpm run openapi
pnpm run verify:openapi
```

生成脚本：`scripts/generate-openapi.mjs`。

## 导入 Apifox

1. Apifox 项目 → 导入数据 → OpenAPI/Swagger。
2. 选择 `openapi/mp-api.openapi.json`。
3. 环境变量 `baseUrl` 可设为 `http://127.0.0.1:8080`、
   `http://mp-api.localhost` 或生产 HTTPS 域名。
4. 登录接口返回的 `token` 填入 Bearer Token。
5. 微信支付回调 `/api/pay/notify/wx` 使用 `application/xml` 调试，不要改成 JSON。

## 契约边界

- BFF 对外路径以 `/api/**` 为准；
- 课程、搜索、学习、订单、支付、用户资料由 Java 领域服务负责；
- BFF 只保存小程序账号、刷新会话和限流状态；
- 上游错误会转换为统一 `{code,msg,data,requestId}`。

