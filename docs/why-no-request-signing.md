# 为什么小程序端**不做**请求签名

> 结论先行：这不是"没来得及做"，也不是"漏了"。这是**决策**。
> 曾经按"小程序也做请求签名（ES256 / DPoP 风格）"实现过完整的服务端验签链路
> （验签中间件 + 公钥登记接口 + `mp_sign_key` 表 + 规范化字符串工具），
> 后来明确决定**全部删除**。本文记录理由，避免后人从 git 历史里把它捡回来。

---

## 一、被删掉的是什么

| 曾经存在 | 现在 |
|:--|:--|
| `src/middleware/signature.ts`（ES256 验签中间件：时间窗 → nonce 防重放 → 查公钥 → 验签） | **已删除** |
| `src/utils/request-sign.ts`（规范字符串 / P1363 验签 / 公钥解码） | **已删除** |
| `POST/GET /api/auth/sign-keys`、`GET /api/auth/sign-keys/:keyId` | **已删除**（现在返回 404） |
| `src/services/auth.service.ts` 的 `registerSignKey` / `findSignKey` / `listSignKeys` | **已删除** |
| `db/migrations/001_mp_tables.sql` 里的 `mp_sign_key` 表 | **已删除** |
| `.env` 的 `SIGN_ENFORCE` / `SIGN_TIMESTAMP_TOLERANCE_SECONDS` / `SIGN_NONCE_TTL_SECONDS` | **已删除** |

回归保护：`scripts/verify-api.mjs` 第 8 节专门断言**这些入口确实不存在**，
并且"携带伪造 `X-Tj-*` 签名头仍按普通请求放行" —— 防止有人只删了一半。

> Java 侧的请求签名实现（`tj-auth` 的 `SignKeyController`、`RequestSignUtils`、
> `docs/request-signing.md`）**保留不动**。那套是给**有安全存储的端**
> （浏览器端的 Protal / Admin）用的，与小程序端无关，互不影响。

---

## 二、为什么不做：防护目标与小程序现实不匹配

DPoP 类请求签名能挡住的是**一件事**：

> "攻击者拿到了 token，但**没拿到私钥**，所以 token 用不了。"

这个前提在小程序上**不成立**。

| DPoP 类签名的防护目标 | 小程序现实 | 结论 |
|:--|:--|:--|
| token 被盗后无法使用（因为缺私钥） | 私钥只能与 token 存在**同一个明文 `Storage`** 里，一起被偷 | ❌ 防护归零 |
| 私钥不可导出 / 有硬件保护 | 小程序**没有**硬件密钥后端（**无 Keychain / Keystore / TEE**） | ❌ 做不到 |
| 绑定到特定设备 | 能读到 `Storage` 的攻击者同样能读到私钥 | ❌ 无差别 |

**本质**：签名能挡的是"token 泄露了但私钥没泄露"。
小程序里这两样**必然一起泄露**（同一个进程、同一个明文存储、同一个泄露面），
所以它只增加复杂度、不增加安全。

再往下一层看，成本还不小：要做就得做对**规范字符串**（方法、未解码的原始
PATH、按字典序排序的 QUERY、时间戳、nonce、body 摘要、`\n` 连接），
还要引入 nonce 的一次性存储（Redis）与公钥登记表。任何一处两端算得不一致，
表现都是"怎么都验不过、但看不出哪里错"——这是排查成本最高的一类问题。
**花这些代价换零收益，是净亏损。**

> 完整论证（含 mTLS 在小程序端同样做不到这一条）见
> `TJ_Project_Api/docs/security-audit.md` 第 2 节 与
> `TJ_Project_Api/docs/request-signing.md` §7。

---

## 三、小程序**该**用什么

与它的威胁模型匹配的四件事：

| 手段 | 挡什么 | 本项目落地情况 |
|:--|:--|:--|
| HTTPS + ~~证书固定~~ | 中间人 | ❌ **做不到** —— 小程序不暴露任何证书相关 API，见下面第三节之二。（HTTPS 本身仍然生效） |
| **微信强身份来源**（`code2session` / `getPhoneNumber`） | 身份来自微信，不靠客户端自证 | ✅ 已落地：`POST /api/auth/wx-login`、`POST /api/auth/phone-login` |
| **短 TTL token**（+ refresh 轮换） | 限制泄露窗口 | ✅ 已落地：访问令牌默认 **30 分钟**（`JWT_EXPIRE_SECONDS`）+ **一次性 refresh 轮换 + 重放检测**（`JWT_REFRESH_EXPIRE_SECONDS`）。见 `docs/architecture.md` 第十节 |
| 服务端**行为风控**（频次、越权检测） | 检测（而不是阻止）异常调用 | ✅ 频次限制已落地（Redis 计数，IP + 账号双维度，429 + `Retry-After`，见 `docs/architecture.md` 第十一节）；其它越权/风控规则仍以"分页上限、请求体 1MB 上限、价格一律以库为准、越权返回 403/404"为主 |

### 已知缺口（如实说明，不要当成已完成）

1. ~~token 默认 7 天且无 refresh 轮换~~ → **已解决**（2026-10 本轮）：
   默认 30 分钟访问令牌 + 30 天一次性 refresh，带重放检测（再用即吊销整条链）。
   代价与边界见 `docs/architecture.md` 第 10.5 节。
2. ~~证书固定没有做~~ → **改判：在小程序端做不到**，不是"还没做"。见下。
3. ~~没有频次限制~~ → **已解决**：登录 10/分钟+60/小时（按 IP）、读写按 IP 与账号双维度，
   超限 429 + `Retry-After`。Redis 故障时读接口放行，登录、刷新和写接口返回 503（理由见 `docs/architecture.md` 第十一节）。

---

## 三之二、证书固定：小程序端**做不到**（这是结论，不是待办）

> 这一节是一次"审查项"的最终答复：**不是"没来得及做"，也不是"成本高所以不做"，
> 而是平台根本没有提供这个能力。** 写在这里是为了让后来人不要再去找"小程序证书固定的写法"。

### 1. 平台没有任何证书相关 API

最硬的证据是本项目已经装了的那份**完整的微信小程序 API 类型声明**
（`miniprogram-api-typings`，`types/wx/lib.wx.api.d.ts` 单文件约 1.6 MB）。
在其中搜索 `ssl` / `certificate` / `pinning` / `tls`，**只有一个命中与支付有关**：

```
addPaymentPassGetCertificateData(...)   # Apple Pay 卡券的证书，与 TLS 无关
```

其余命中全是**只读的性能指标**（`SSLconnectionStart/End`、`profiling` 里的
"connect, tls" 耗时字段）—— 那是"看得到耗时"，不是"能配置 TLS"。

也就是说：小程序**没有任何** `sslPinning`、`setCertificate`、`trustStore` 之类的入口。
证书固定的前提是"应用能决定信任哪些证书/公钥"，而这个决定权在**微信客户端**，
不在小程序代码里。

### 2. `uni.request` 的参数提供不了这个能力

`uni.request` 的选项（`@dcloudio/types` 的 `RequestOptions`）确实有几个看起来"沾边"的开关，
但**没有一个是证书固定**：

| 参数 | 实际作用 | 为什么不是证书固定 |
|:--|:--|:--|
| `sslVerify?: boolean`（App 端） | **验证**服务端证书（默认 true） | 它只有"验"与"不验"两个值，**不能指定**"只能信任哪一张证书/哪个公钥"。设成 `false` 反而是**降低**安全性；⚠️ 而且它作用于 **App（安卓/iOS）** 端，微信小程序端并不存在这个参数（在小程序的补丁类型 `uni-patches/wx/index.d.ts` 里就没有它） |
| `enableHttp2?: boolean` | 是否开启 HTTP/2 | 只是协议版本开关，与"信任谁"无关 |
| `enableQuic?: boolean` | 是否开启 QUIC/h3 | 同上（甚至换了传输层，更不可能被 JS 干预） |
| `enableHttpDNS` / `httpDNSServiceId` | 用 HTTPDNS 解析域名 | 改的是**域名解析**，不是证书校验；反而绕开了 DNS，与证书固定无关 |
| `enableCache` / `cloudCache` / `enableProfile` | 缓存与性能调试 | 无关 |

**共同点：它们全是"开关"（boolean/enable），没有一个接受"证书或公钥"这类输入。**
证书固定需要的是"给一份信任锚"的接口，而这个接口不存在 ——
这就是为什么它和 mTLS 一样在小程序端**没有落点**：

| 想做的事 | 小程序现实 |
|:--|:--|
| mTLS（客户端证书） | 没有导入客户端私钥/证书的 API |
| 请求签名（DPoP 风格） | 没有硬件密钥库，私钥只能与 token 同在明文 Storage |
| **证书固定** | **没有配置信任锚的 API** —— 网络请求由微信客户端原生实现，JS 层碰不到 TLS |

### 3. 那"中间人"这个风险谁来挡

1. **微信客户端自身的校验**：小程序请求强制走微信的网络栈，服务端证书由**微信**校验
   （不是由小程序代码校验），并且域名必须在微信后台登记。
   也就是说"plist/信任任意证书"这类在 App 上常见的降级手段，在小程序里不适用；
2. **服务端侧**：真正能挡住"中间人拿到 token 后滥用"的是短 TTL + refresh 轮换 + 频次限制
   （本轮已落地，见 `architecture.md` 第十、十一节）；
3. **如果将来要做真正的证书固定**：只有出**原生 App**（iOS/Android）才行 ——
   那时才有 `NSURLSession` 的 `didReceiveChallenge` / Android 的 `NetworkSecurityConfig`
   这类接口去固定公钥。届时小程序端仍然做不到，这个结论不会因为微信版本升级而改变
   （它属于"刻意不暴露"的产品决策：一旦小程序能固定证书，就等于允许小程序绕过微信既有的
   网络安全策略）。

> Java 侧 `TJ_Project_Api/docs/security-audit.md` 第 2 节把这条归为平台硬限制，可以对照看：
> **浏览器与小程序都拿不到客户端证书，也都不允许应用层干预 TLS 信任链** ——
> 这两件事是同一个原因。

---

## 四、将来什么情况下要把它加回来

**如果出了原生 App**（iOS Keychain / Android Keystore + 生物识别），
那时上 DPoP 类签名才有实际意义 —— 它能真正防住"手机丢失后 token 被提取"，
因为私钥进了硬件、拿不出来。

那时的做法：把 `TJ_Project_Api/docs/request-signing.md` 那套协议**原样**用在 App 端，
服务端按"端"区分是否强制验签（有硬件后端的端强制，小程序端不强制）。
`TJ_Project_Api` 里那套实现就是为此保留的。

**但不要**因为"看起来很安全"就把它套回小程序。
