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
> `TJ_Project_Api/docs/security-audit.md` §3.1 与
> `TJ_Project_Api/docs/request-signing.md` §7。

---

## 三、小程序**该**用什么

与它的威胁模型匹配的四件事：

| 手段 | 挡什么 | 本项目落地情况 |
|:--|:--|:--|
| HTTPS + **证书固定** | 中间人（这是 mTLS 在小程序端唯一能补的部分） | ⏳ **未落地** —— 属于小程序前端（`TJ_Project_Mp`）的 `request.ts`，由后续作业负责 |
| **微信强身份来源**（`code2session` / `getPhoneNumber`） | 身份来自微信，不靠客户端自证 | ✅ 已落地：`POST /api/auth/wx-login`、`POST /api/auth/phone-login` |
| **短 TTL token**（+ refresh 轮换） | 限制泄露窗口 | ⚠️ **部分落地**：token 有有效期（`JWT_EXPIRE_SECONDS`）、登出可拉黑（Redis），但**默认 7 天且没有 refresh 轮换** —— 见下面「已知缺口」 |
| 服务端**行为风控**（频次、越权检测） | 检测（而不是阻止）异常调用 | ⚠️ **基础约束已有**（分页上限、请求体 1MB 上限、价格一律以库为准、越权返回 403/404）；**频次限制与行为风控未做** |

### 已知缺口（如实说明，不要当成已完成）

1. **token 默认 7 天且无 refresh 轮换**。上面说"短 TTL"是**目标**，当前默认值是 7 天。
   生产部署应把 `JWT_EXPIRE_SECONDS` 调小（例如 2 小时~1 天），
   并补一个 refresh 接口；在那之前，"短 TTL"这一条只有一半。
2. **证书固定**没有做（在前端）。
3. **没有频次限制**。Java 侧有 Sentinel，本服务没有对应的限流层 ——
   真上线前应该在前面挂一层（Nginx / 网关限流）或在本服务加简单计数限流。

> 把这三条写在这里，是为了不让"我们不做签名"被误读成"我们什么都不做"。
> 该做的还没做完的部分，就明确标成没做完。

---

## 四、将来什么情况下要把它加回来

**如果出了原生 App**（iOS Keychain / Android Keystore + 生物识别），
那时上 DPoP 类签名才有实际意义 —— 它能真正防住"手机丢失后 token 被提取"，
因为私钥进了硬件、拿不出来。

那时的做法：把 `TJ_Project_Api/docs/request-signing.md` 那套协议**原样**用在 App 端，
服务端按"端"区分是否强制验签（有硬件后端的端强制，小程序端不强制）。
`TJ_Project_Api` 里那套实现就是为此保留的。

**但不要**因为"看起来很安全"就把它套回小程序。
