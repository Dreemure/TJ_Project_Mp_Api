/**
 * 小程序支付：微信 V2 统一下单（JSAPI）+ 二次签名 + 支付结果回调。
 *
 * ── 为什么用 V2 而不是 V3 ──
 * 用户明确要求"V2 统一下单 + 二次签名，**只需 API 密钥、不需要证书**"。
 * V3 需要商户 API 证书做请求签名与回调验签（要管证书轮换、要挂载 p12），
 * 对这个小程序是纯增负担。V2 的 JSAPI 支付只需要 32 位 APIv2 密钥。
 * ⚠️ 代价：V2 的报文是 XML（所以才需要 utils/xml.ts），且官方已不推荐新接入。
 * 这是**刻意的取舍**，不是没跟上版本。
 *
 * ── 完整流程 ──
 *   1. 业务下单（order.service）→ `tj_trade.order`（待支付）
 *   2. 本服务创建 `tj_pay.pay_order`（待支付）并调统一下单 → 拿 `prepay_id`
 *   3. 二次签名产出 5 个参数给小程序 `uni.requestPayment`
 *   4. 微信异步回调 `/api/pay/notify/wx` → 验签 → 更新支付单/订单 → 开通课程
 *   5. 客户端支付完成后可轮询 `/api/pay/status` 兜底（回调可能延迟）
 *
 * ── 与 Java 侧的差异（重要，见 docs/diff-vs-java.md）──
 * Java 侧 `tj-pay` 用 IJPay 封装（`WxPayKit.miniAppPrepayIdCreateSign`）。
 * 这里**不用 SDK**，按微信官方 V2 规则手写签名（utils/wxpay-sign.ts），
 * 算法与 Java 侧的 `SignUtils.signForWxPay` 逐条对齐
 * （MD5 拼 `&key=`；HMAC-SHA256 不拼）。
 * 两边的 `out_trade_no` 命名空间是**分开的**（各自雪花 id），
 * 所以两套服务同时跑也不会互相抢单 —— 但同一个业务订单不要两边都发起支付。
 */
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { env, isWxPayConfigured } from '../config/env.js';
import { execute, queryOne, transaction } from '../db/mysql.js';
import { parseJsonColumn, toDateString, toId, toNumber } from '../utils/cast.js';
import { AppError } from '../utils/errors.js';
import { fetchWithTimeout } from '../utils/http.js';
import { logger } from '../utils/logger.js';
import { nextId } from '../utils/snowflake.js';
import { mapToXml, xmlToMap } from '../utils/xml.js';
import { type MiniAppPayParams, type WxPaySignType, miniAppPayParams, nonceStr, verifyWxPaySign, wxPaySign } from '../utils/wxpay-sign.js';
import { enrollCourses } from './learning.service.js';
import { type OrderView, ORDER_STATUS, getOrder, markOrderPaid, orderDetailCourses } from './order.service.js';

/** 渠道编码，与 Java 侧 `PayConstants.WX_CHANNEL_CODE` 保持一致（都写进 pay_channel / pay_channel_code） */
export const WX_CHANNEL_CODE = 'wechat';

const PAY_ORDER_STATUS = {
  PENDING_SUBMIT: 0,
  PENDING_PAY: 1,
  TIMEOUT_OR_CANCEL: 2,
  PAID: 3,
} as const;

function requirePayConfigured(): void {
  if (!isWxPayConfigured()) {
    throw AppError.notConfigured(
      '服务端未配置微信支付凭据（环境变量 WXPAY_APPID / WXPAY_MCH_ID / WXPAY_API_KEY），' +
        '当前无法发起支付。V2 统一下单只需要这 3 项、不需要证书，请让管理员在部署环境补全。'
    );
  }
}

function signType(): WxPaySignType {
  return env.wxpay.signType === 'HMAC-SHA256' ? 'HMAC-SHA256' : 'MD5';
}

export interface PayOrderRow extends RowDataPacket {
  id: unknown;
  biz_order_no: unknown;
  pay_order_no: unknown;
  biz_user_id: unknown;
  pay_channel_code: unknown;
  amount: unknown;
  pay_type: unknown;
  status: unknown;
  expand_json: unknown;
  notify_url: unknown;
  notify_times: unknown;
  notify_status: unknown;
  result_code: unknown;
  result_msg: unknown;
  pay_success_time: unknown;
  pay_over_time: unknown;
  create_time: unknown;
}

/** expand_json 里我们只放这三个字段，避免和 Java 侧写入的内容互相覆盖 */
interface PayExpand {
  openid?: string;
  prepayId?: string;
  transactionId?: string;
}

export interface PrepayResult {
  /** 业务订单号（tj_trade.order.id） */
  orderId: string;
  /** 支付单号（out_trade_no） */
  payOrderNo: string;
  /** 单位：分 */
  amount: number;
  /** 直接交给 uni.requestPayment 的参数 */
  payParams: MiniAppPayParams;
}

/**
 * 发起支付：创建支付单 + 统一下单 + 二次签名。
 *
 * @param clientIp 用于统一下单的 `spbill_create_ip`（必填字段）。
 *                 `WXPAY_SPBILL_CREATE_IP` 配了就用它 —— 走主进程代理时
 *                 socket 地址是回环地址，微信虽然不校验这个 IP 是否真实，
 *                 但填内网地址不利于排查，所以优先用显式配置。
 */
export async function createPrepay(input: {
  userId: string;
  orderId: string;
  openid: string | null;
  clientIp?: string;
}): Promise<PrepayResult> {
  requirePayConfigured();

  const order = await getOrder(input.userId, input.orderId);
  if (order.status !== ORDER_STATUS.PENDING_PAY) {
    throw AppError.conflict(
      order.status === ORDER_STATUS.PAID ? '该订单已支付，无需重复支付' : '该订单当前状态不可支付'
    );
  }
  if (order.realAmount <= 0) {
    // 微信明确要求 total_fee > 0；0 元订单应该走"下单即开通"，不该进支付流程
    throw AppError.badRequest('该订单应付金额为 0，无需支付（请联系客服核查）');
  }
  if (!input.openid) {
    // JSAPI 必传 openid。与其让微信回一句 "trade_type=JSAPI 时必传 openid"，
    // 不如在这里说清"要怎么才能拿到 openid"。
    throw AppError.badRequest(
      '小程序支付需要 openid：请先用微信登录（/api/auth/wx-login）。' +
        '手机号登录不会拿到 openid，所以无法发起小程序支付。'
    );
  }

  const payOrderNo = nextId();
  const notifyUrl = env.wxpay.notifyUrl;
  const payOverTimeMinutes = env.business.orderPayTimeoutMinutes;

  // 支付单先落库（状态=待提交）。这样即使下面调微信失败，也能查到"曾经尝试发起过支付"，
  // 排查"用户说点了支付但没反应"时有据可查。
  await execute(
    'pay',
    'INSERT INTO pay_order (id, biz_order_no, pay_order_no, biz_user_id, pay_channel_code, amount, pay_type, status, ' +
      'expand_json, notify_url, notify_times, notify_status, pay_over_time, create_time, update_time, deleted) ' +
      'VALUES (?, ?, ?, ?, ?, ?, 2, ?, ?, ?, 0, 0, DATE_ADD(NOW(), INTERVAL ? MINUTE), NOW(), NOW(), 0)',
    [
      nextId(),
      input.orderId,
      payOrderNo,
      input.userId,
      WX_CHANNEL_CODE,
      order.realAmount,
      PAY_ORDER_STATUS.PENDING_SUBMIT,
      JSON.stringify({ openid: input.openid } satisfies PayExpand),
      notifyUrl,
      payOverTimeMinutes,
    ]
  );

  // ── 统一下单 ──
  // pay_type = 2（小程序），trade_type = JSAPI
  const params: Record<string, string> = {
    appid: env.wxpay.appid,
    mch_id: env.wxpay.mchId,
    nonce_str: nonceStr(),
    body: buildBody(order),
    out_trade_no: payOrderNo,
    total_fee: String(order.realAmount),
    spbill_create_ip: env.wxpay.spbillCreateIp || input.clientIp || '127.0.0.1',
    time_expire: buildTimeExpire(payOverTimeMinutes),
    notify_url: notifyUrl,
    trade_type: 'JSAPI',
    openid: input.openid,
  };
  params.sign = wxPaySign(params, env.wxpay.apiKey, signType());

  const response = await callUnifiedOrder(params);

  // 微信 V2 的两层返回码，都要判：
  //   return_code = 通信是否成功（FAIL 时没有业务字段）
  //   result_code = 业务是否成功（FAIL 时看 err_code / err_code_des）
  if (response.return_code !== 'SUCCESS') {
    const msg = response.return_msg ?? '未知错误';
    await markPayOrderFailed(payOrderNo, 'FAIL', msg);
    throw AppError.dependency(`微信统一下单通信失败：${msg}`);
  }
  if (response.result_code !== 'SUCCESS') {
    const code = response.err_code ?? 'UNKNOWN';
    const desc = response.err_code_des ?? '未知错误';
    await markPayOrderFailed(payOrderNo, code, desc);
    logger.warn('微信统一下单业务失败', { payOrderNo, code, desc });
    throw AppError.badRequest(`发起支付失败：${translateWxPayError(code, desc)}`);
  }

  const prepayId = response.prepay_id;
  if (!prepayId) {
    await markPayOrderFailed(payOrderNo, 'NO_PREPAY_ID', '微信未返回 prepay_id');
    throw AppError.dependency('微信未返回 prepay_id，请稍后重试');
  }

  await execute(
    'pay',
    'UPDATE pay_order SET status = ?, expand_json = ?, result_code = ?, result_msg = ?, update_time = NOW() ' +
      'WHERE pay_order_no = ?',
    [
      PAY_ORDER_STATUS.PENDING_PAY,
      JSON.stringify({ openid: input.openid, prepayId } satisfies PayExpand),
      'SUCCESS',
      'OK',
      payOrderNo,
    ]
  );

  logger.info('微信预下单成功', { orderId: input.orderId, payOrderNo, amount: order.realAmount });

  return {
    orderId: input.orderId,
    payOrderNo,
    amount: order.realAmount,
    // 二次签名：产出小程序端 requestPayment 需要的 5 个参数
    payParams: miniAppPayParams(env.wxpay.appid, prepayId, env.wxpay.apiKey, signType()),
  };
}

/** 商品描述：微信限制 128 字节（不是字符），中文按 3 字节算，必须截断 */
function buildBody(order: OrderView): string {
  const names = order.details.map((d) => d.name).filter((n) => n !== '');
  const raw = names.length > 0 ? `天机学堂-${names.slice(0, 2).join('、')}` : '天机学堂课程';
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes <= 128) return raw;
  // 按字节截断后可能把多字节字符切一半，用 Buffer 解码会把残缺字节换成 U+FFFD，再剔除
  const sliced = Buffer.from(raw, 'utf8').subarray(0, 125).toString('utf8').replace(/\uFFFD+$/, '');
  return sliced;
}

/** 微信要求的格式：yyyyMMddHHmmss（**北京时间**，不是 UTC） */
function buildTimeExpire(minutesFromNow: number): string {
  const target = new Date(Date.now() + minutesFromNow * 60_000 + 8 * 3600_000);
  return target.toISOString().slice(0, 19).replace(/[-:T]/g, '');
}

async function callUnifiedOrder(params: Record<string, string>): Promise<Record<string, string>> {
  const xml = mapToXml(params);
  const { text } = await fetchWithTimeout(env.wxpay.unifiedOrderUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/xml; charset=utf-8' },
    body: xml,
    action: '微信统一下单',
  });
  // 微信 V2 会在 XML 里回 "签名错误"，但那不一定是我们的签名算错了 ——
  // 也可能是 appid/mch_id 不匹配。所以把原始报文记到 debug 日志，便于比对。
  logger.debug('微信统一下单原始响应', { response: text.slice(0, 500) });
  return xmlToMap(text);
}

/** 把微信的 err_code 翻译成能指导动作的话 */
function translateWxPayError(code: string, desc: string): string {
  switch (code) {
    case 'NOAUTH':
      return '商户未开通该支付权限，请检查商户号配置';
    case 'ORDERPAID':
      return '该订单已支付，请勿重复支付';
    case 'ORDERCLOSED':
      return '该订单已关闭，请重新下单';
    case 'SIGNERROR':
      return `签名错误（${desc}）。请核对 WXPAY_API_KEY 是否与商户平台一致、signType 是否匹配`;
    case 'APPID_NOT_EXIST':
    case 'MCHID_NOT_EXIST':
      return `appid 或商户号不存在（${desc}），请核对 WXPAY_APPID / WXPAY_MCH_ID`;
    case 'APPID_MCHID_NOT_MATCH':
      return 'appid 与商户号不匹配：请确认小程序已绑定到该商户号';
    case 'LACK_PARAMS':
      return `缺少必填参数（${desc}）。JSAPI 支付需要 openid，请确认已微信登录`;
    case 'NOTENOUGH':
      return '商户账户余额不足';
    case 'OUT_TRADE_NO_USED':
      return '商户订单号重复：同一个 out_trade_no 不能用不同金额重复下单';
    default:
      return `${desc}（${code}）`;
  }
}

async function markPayOrderFailed(payOrderNo: string, code: string, msg: string): Promise<void> {
  await execute(
    'pay',
    'UPDATE pay_order SET status = ?, result_code = ?, result_msg = ?, update_time = NOW() WHERE pay_order_no = ?',
    [PAY_ORDER_STATUS.TIMEOUT_OR_CANCEL, code.slice(0, 20), msg.slice(0, 50), payOrderNo]
  );
}

// ==================== 支付结果回调 ====================

const NOTIFY_SUCCESS_XML = mapToXml({ return_code: 'SUCCESS', return_msg: 'OK' });
const NOTIFY_FAIL_XML = (msg: string): string => mapToXml({ return_code: 'FAIL', return_msg: msg });

export interface NotifyOutcome {
  /** 返回给微信的 XML 原文 */
  responseXml: string;
  handled: boolean;
  orderId: string | null;
  message: string;
}

/**
 * 处理微信支付结果通知。
 *
 * 这个接口是**公网可达**的，任何人都能往上 POST。所以处理顺序不能变：
 *   1. **先验签**（用 API 密钥）—— 不验签等于把"支付成功"交给攻击者决定；
 *   2. 再判 return_code / result_code；
 *   3. 再按 out_trade_no 找支付单；
 *   4. 最后做幂等更新。
 *
 * ⚠️ 幂等是硬要求：微信没收到 `SUCCESS` 就会按策略重试（最长 24 小时多次推送）。
 * 靠 `pay_order.status = 3` + `order.status = 1` 两个条件更新实现乐观锁，
 * 重复推送时 affectedRows = 0，直接回 SUCCESS 让微信停止重试。
 *
 * ⚠️ 验签失败必须回 `FAIL`：回 SUCCESS 会让微信认为已处理而丢弃这次通知，
 * 万一是真的支付通知（例如密钥配错了），这笔钱就永远对不上账。
 */
export async function handleNotify(rawXml: string): Promise<NotifyOutcome> {
  if (!isWxPayConfigured()) {
    // 没配密钥就没法验签。此时**不能**当成成功处理，也不能静默失败：记 error 级别日志
    logger.error('收到微信支付回调，但服务端未配置支付凭据，无法验签');
    return {
      responseXml: NOTIFY_FAIL_XML('服务端未配置支付凭据'),
      handled: false,
      orderId: null,
      message: '未配置支付凭据',
    };
  }

  const params = xmlToMap(rawXml);

  if (!verifyWxPaySign(params, env.wxpay.apiKey, signType())) {
    logger.error('微信支付回调验签失败，已丢弃', { outTradeNo: params.out_trade_no ?? null });
    return { responseXml: NOTIFY_FAIL_XML('签名校验失败'), handled: false, orderId: null, message: '验签失败' };
  }

  if (params.return_code !== 'SUCCESS') {
    logger.warn('微信支付回调 return_code=FAIL', { returnMsg: params.return_msg ?? null });
    return { responseXml: NOTIFY_FAIL_XML(params.return_msg ?? 'return_code 不是 SUCCESS'), handled: false, orderId: null, message: '通信失败' };
  }

  const payOrderNo = params.out_trade_no;
  if (!payOrderNo) {
    return { responseXml: NOTIFY_FAIL_XML('缺少 out_trade_no'), handled: false, orderId: null, message: '缺少 out_trade_no' };
  }

  const payOrder = await queryOne<PayOrderRow>(
    'pay',
    'SELECT id, biz_order_no, pay_order_no, biz_user_id, amount, status, expand_json, notify_times, notify_status ' +
      'FROM pay_order WHERE pay_order_no = ? AND deleted = 0 LIMIT 1',
    [payOrderNo]
  );
  if (!payOrder) {
    logger.error('微信支付回调找不到对应支付单', { payOrderNo });
    return { responseXml: NOTIFY_FAIL_XML('支付单不存在'), handled: false, orderId: null, message: '支付单不存在' };
  }

  const orderId = toId(payOrder.biz_order_no);

  // 业务失败（用户取消/超时）：只更新支付单，不碰订单
  if (params.result_code !== 'SUCCESS') {
    await execute(
      'pay',
      'UPDATE pay_order SET status = ?, result_code = ?, result_msg = ?, notify_times = notify_times + 1, ' +
        'notify_status = 1, update_time = NOW() WHERE pay_order_no = ?',
      [
        PAY_ORDER_STATUS.TIMEOUT_OR_CANCEL,
        (params.err_code ?? 'FAIL').slice(0, 20),
        (params.err_code_des ?? '').slice(0, 50),
        payOrderNo,
      ]
    );
    logger.warn('微信支付回调业务失败', { payOrderNo, errCode: params.err_code ?? null });
    return { responseXml: NOTIFY_SUCCESS_XML, handled: false, orderId, message: '业务失败已记录' };
  }

  // 金额校验：回调里的 total_fee 必须与支付单一致。
  // 只验签不对金额的话，攻击者拿到一个"合法的 1 分钱支付回调"就能开通几千元的课
  // —— 验签只证明"这条报文来自微信"，不证明"它对应的是这笔钱"。
  const callbackAmount = toNumber(params.total_fee, -1);
  const expectedAmount = toNumber(payOrder.amount);
  if (callbackAmount !== expectedAmount) {
    logger.error('微信支付回调金额与支付单不一致，已拒绝', { payOrderNo, callbackAmount, expectedAmount });
    return { responseXml: NOTIFY_FAIL_XML('金额不一致'), handled: false, orderId, message: '金额不一致' };
  }

  const courses = await orderDetailCourses(orderId);

  const paid = await transaction('pay', async (conn) => {
    const [payResult] = await conn.execute<ResultSetHeader>(
      'UPDATE pay_order SET status = ?, result_code = ?, result_msg = ?, pay_success_time = NOW(), ' +
        'notify_times = notify_times + 1, notify_status = 1, expand_json = ?, update_time = NOW() ' +
        'WHERE pay_order_no = ? AND status <> ?',
      [
        PAY_ORDER_STATUS.PAID,
        'SUCCESS',
        'OK',
        // 保留 openid/prepayId，补上微信的交易号（对账时要用）
        JSON.stringify({
          ...parseJsonColumn<PayExpand>(payOrder.expand_json, {}),
          transactionId: params.transaction_id ?? undefined,
        } satisfies PayExpand),
        payOrderNo,
        PAY_ORDER_STATUS.PAID,
      ]
    );
    if (payResult.affectedRows === 0) {
      // 已经处理过 —— 微信重复推送，直接回 SUCCESS
      return false;
    }
    // 订单状态流转。注意 order 在 tj_trade 库，pay_order 在 tj_pay 库 ——
    // 这里的"事务"只在 tj_pay 上。跨库无法用本地事务，见文件尾部的说明。
    return true;
  });

  if (!paid) {
    logger.info('微信支付回调重复推送，已跳过', { payOrderNo });
    return { responseXml: NOTIFY_SUCCESS_XML, handled: true, orderId, message: '重复通知已忽略' };
  }

  // 订单状态更新（tj_trade 库）
  await transaction('trade', async (conn) => {
    await markOrderPaid(conn, {
      orderId,
      payOrderNo,
      payChannel: WX_CHANNEL_CODE,
      transactionId: params.transaction_id ?? null,
    });
  });

  // 开通课程（tj_learning 库）。这一步幂等（见 learning.service.enrollCourse）
  await enrollCourses({ userId: toId(payOrder.biz_user_id), courses });

  logger.info('微信支付成功，订单已流转且课程已开通', {
    payOrderNo,
    orderId,
    amount: expectedAmount,
    courseCount: courses.length,
  });

  return { responseXml: NOTIFY_SUCCESS_XML, handled: true, orderId, message: 'OK' };
}

/**
 * 主动查询支付状态（客户端轮询兜底）。
 *
 * 为什么需要它：微信回调可能延迟（网络、微信侧排队），而用户付完钱立刻就想看到课程。
 * 只看本地 pay_order 状态的话，回调没到之前会一直显示"待支付"，
 * 用户会以为支付失败去重复支付。
 *
 * ⚠️ **只读本地状态，不主动调微信的 orderquery**：
 * 主动查询是"对账"职责，应该由定时任务统一做，不能让每个用户的轮询都去打微信
 * （会被限流，且用户轮询频率不可控）。这里只把本地已知状态回给前端。
 */
export async function queryPayStatus(
  userId: string,
  orderId: string
): Promise<{ orderId: string; orderStatus: number; payOrderNo: string | null; payStatus: number | null; paySuccessTime: string | null }> {
  const order = await getOrder(userId, orderId);

  const payOrder = await queryOne<PayOrderRow>(
    'pay',
    'SELECT pay_order_no, status, pay_success_time FROM pay_order ' +
      'WHERE biz_order_no = ? AND pay_channel_code = ? AND deleted = 0 ORDER BY create_time DESC LIMIT 1',
    [orderId, WX_CHANNEL_CODE]
  );

  return {
    orderId,
    orderStatus: order.status,
    payOrderNo: payOrder ? toId(payOrder.pay_order_no) : null,
    payStatus: payOrder ? toNumber(payOrder.status) : null,
    paySuccessTime: payOrder ? toDateString(payOrder.pay_success_time) : null,
  };
}

/** 供 /health 展示支付配置是否就绪（不含任何密钥内容） */
export function payReadiness(): { configured: boolean; missing: string[]; signType: string; notifyUrlConfigured: boolean } {
  const missing: string[] = [];
  if (env.wxpay.appid === '') missing.push('WXPAY_APPID');
  if (env.wxpay.mchId === '') missing.push('WXPAY_MCH_ID');
  if (env.wxpay.apiKey === '') missing.push('WXPAY_API_KEY');
  return {
    configured: missing.length === 0,
    missing,
    signType: signType(),
    notifyUrlConfigured: env.wxpay.notifyUrl !== '',
  };
}

/** 内部类型导出，便于 route 层做响应映射时复用 */
export type { PayOrderRow as PayOrderRaw };
