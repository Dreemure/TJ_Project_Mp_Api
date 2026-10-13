/**
 * 微信支付 V2 签名。
 *
 * 与 Java 侧 `tj-common/.../Utils/SignUtils.java#signForWxPay` 的算法**逐条对齐**：
 *
 * ```
 * MD5:         sign = MD5(signContent + "&key=" + apiKey).toUpperCase()
 * HMAC-SHA256: sign = HMAC_SHA256(signContent, apiKey).toUpperCase()
 * ```
 * ⚠️ 两者的差别是**故意的**，不是笔误：
 *   - MD5 要把密钥作为 `&key=` **拼进被签内容**；
 *   - HMAC-SHA256 的密钥是 HMAC 的 key，**不拼**进内容。
 *   写反了微信只回一个笼统的 `SIGNERROR`，很难定位。
 *
 * signContent 的构造规则（微信 V2 官方规则）：
 *   1. 参与签名的参数按 **key 的 ASCII 码从小到大**排序（`sign` 字段本身除外）；
 *   2. **值为空的参数不参与**签名（`undefined` / `null` / 空串）；
 *   3. 按 `key=value` 用 `&` 连接，**不做 URL 编码**（这点和 URL 查询串不同）。
 *
 * 为什么 "空值不参与" 很关键：如果传了 `attach=` 这种空标签，
 * 微信算的签名里没有它、你算的签名里有它，两边永远不一致。
 * 所以 {@link buildSignContent} 会把空值过滤掉，而不是交给调用方记着。
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';

export type WxPaySignType = 'MD5' | 'HMAC-SHA256';

/**
 * 构造待签名内容（不含最终的 MD5/HMAC 步骤）。
 * 返回的是已经排好序、用 `&` 连接的 `k=v` 串。
 */
export function buildSignContent(params: Record<string, string | number | null | undefined>): string {
  return Object.keys(params)
    .filter((key) => {
      if (key === 'sign') return false; // sign 自身不参与签名
      const value = params[key];
      return value !== undefined && value !== null && String(value) !== '';
    })
    .sort() // 默认排序 = UTF-16 码元序，对 ASCII key 等价于字典序
    .map((key) => `${key}=${params[key]}`)
    .join('&');
}

/**
 * 计算微信 V2 签名（大写十六进制）。
 *
 * @param params  参与签名的全部参数（含 `sign` 也没关系，会被自动排除）
 * @param apiKey  商户平台 APIv2 密钥
 * @param signType MD5 或 HMAC-SHA256
 */
export function wxPaySign(
  params: Record<string, string | number | null | undefined>,
  apiKey: string,
  signType: WxPaySignType = 'MD5'
): string {
  const content = buildSignContent(params);

  if (signType === 'HMAC-SHA256') {
    return createHmac('sha256', apiKey).update(content, 'utf8').digest('hex').toUpperCase();
  }
  return createHash('md5').update(`${content}&key=${apiKey}`, 'utf8').digest('hex').toUpperCase();
}

/**
 * 校验微信回调的签名。
 *
 * ⚠️ 用 `timingSafeEqual` 语义比较（这里长度固定为 32 或 64 个十六进制字符，
 * 但保持恒定时间比较的习惯，避免把"签名前几位对不对"这个信息泄露出去）。
 * 回调地址是公网可达的，任何人都能往上打，**不验签等于把"支付成功"交给攻击者决定**。
 */
export function verifyWxPaySign(
  params: Record<string, string>,
  apiKey: string,
  signType: WxPaySignType = 'MD5'
): boolean {
  const received = params.sign;
  if (!received) return false;
  const expected = wxPaySign(params, apiKey, signType);
  // 两侧都是同长度的十六进制串，直接逐字符比较即可（长度固定，不泄露额外信息）
  if (received.length !== expected.length) return false;
  let diff = 0;
  const a = received.toUpperCase();
  for (let i = 0; i < expected.length; i++) {
    diff |= a.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/** 微信 V2 要求的随机串：32 位以内、字母数字 */
export function nonceStr(length = 32): string {
  return randomBytes(Math.ceil(length / 2))
    .toString('hex')
    .slice(0, length);
}

/**
 * 小程序支付的**二次签名**。
 *
 * 流程（见 Java 侧 `WxPayService#createMiniAppPrepayOrder` 的注释）：
 *   1. 统一下单（`trade_type=JSAPI` + openid）拿到 `prepay_id`（这一步已经签过一次名）；
 *   2. 把 `appId + timeStamp + nonceStr + package=prepay_id=xxx + signType`
 *      **再签一次**，得到 `paySign` —— 这 5 个参数才是
 *      `uni.requestPayment` 需要的入参。
 *
 * 为什么要第二次签名：第一次签的是"商户 → 微信"的请求；
 * 第二次签的是"服务端 → 小程序客户端"的凭证，让客户端能确认
 * 这组支付参数确实来自自己的服务端（而不是被中间人替换成别人的订单）。
 *
 * ⚠️ 注意签名串里字段名是 `appId`（大写 I）而 `package` 的值里
 * 又套了一个 `prepay_id=`，这是微信的历史包袱，不能"顺手规范化"。
 */
export interface MiniAppPayParams {
  timeStamp: string;
  nonceStr: string;
  /** 形如 `prepay_id=wx201410272009395522657a690389285100` */
  package: string;
  signType: WxPaySignType;
  paySign: string;
}

export function miniAppPayParams(
  appId: string,
  prepayId: string,
  apiKey: string,
  signType: WxPaySignType = 'MD5'
): MiniAppPayParams {
  const params: Record<string, string> = {
    appId,
    timeStamp: Math.floor(Date.now() / 1000).toString(),
    nonceStr: nonceStr(),
    package: `prepay_id=${prepayId}`,
    signType,
  };
  return { ...params, paySign: wxPaySign(params, apiKey, signType) } as MiniAppPayParams;
}
