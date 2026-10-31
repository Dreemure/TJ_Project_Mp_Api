/**
 * 支付 BFF：支付单、回调验签、订单状态全部由 Java tj-pay 负责。
 */
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { fetchWithTimeout } from '../utils/http.js';
import { gatewayRequest } from '../services/gateway.service.js';
import { getOrder } from './order.js';

interface JavaPrepayResponse {
  success?: boolean;
  prepayId?: string;
  nonceStr?: string;
  timeStamp?: string;
  signType?: string;
  paySign?: string;
  code?: string;
  msg?: string;
  detail?: string;
}

interface JavaPayResult {
  status?: number;
  msg?: string;
  payOrderNo?: string | number;
  successTime?: string | null;
}

export interface PrepayResult {
  orderId: string;
  payOrderNo: string;
  amount: number;
  payParams: {
    timeStamp: string;
    nonceStr: string;
    package: string;
    signType: string;
    paySign: string;
  };
}

export async function createPrepay(input: {
  userId: string;
  orderId: string;
  openid: string | null;
  clientIp?: string;
}): Promise<PrepayResult> {
  if (!input.openid) {
    throw AppError.badRequest(
      '小程序支付需要 openid：请先用微信登录。手机号登录无法发起小程序支付。',
    );
  }
  const order = await getOrder(input.userId, input.orderId);
  if (order.status !== 1) {
    throw AppError.conflict(order.status === 2 ? '该订单已支付，无需重复支付' : '该订单当前状态不可支付');
  }
  if (order.realAmount <= 0) throw AppError.badRequest('该订单应付金额为 0，无需支付');

  const names = order.details.map((item) => item.name).filter(Boolean).slice(0, 2);
  const response = await gatewayRequest<JavaPrepayResponse>('/pay/v2/pay-orders/mini-app', {
    method: 'POST',
    userId: input.userId,
    body: {
      bizOrderNo: order.id,
      bizUserId: input.userId,
      amount: order.realAmount,
      payChannelCode: 'wxPay',
      payType: 2,
      orderInfo: names.length > 0 ? `天机学堂-${names.join('、')}` : '天机学堂课程',
      openId: input.openid,
    },
  });

  if (!response?.success || !response.prepayId) {
    logger.warn('Java 支付服务预下单失败', {
      orderId: input.orderId,
      code: response?.code,
      msg: response?.msg,
      detail: response?.detail,
    });
    throw AppError.badRequest(response?.msg || response?.detail || '发起支付失败');
  }

  return {
    orderId: order.id,
    payOrderNo: '',
    amount: order.realAmount,
    payParams: {
      timeStamp: String(response.timeStamp ?? ''),
      nonceStr: response.nonceStr ?? '',
      package: `prepay_id=${response.prepayId}`,
      signType: response.signType ?? 'MD5',
      paySign: response.paySign ?? '',
    },
  };
}

export async function queryPayStatus(
  userId: string,
  orderId: string,
): Promise<{
  orderId: string;
  orderStatus: number;
  payOrderNo: string | null;
  payStatus: number | null;
  paySuccessTime: string | null;
}> {
  const [order, pay] = await Promise.all([
    getOrder(userId, orderId),
    gatewayRequest<JavaPayResult>(`/pay/v2/pay-orders/${orderId}/status`, { userId }),
  ]);
  return {
    orderId,
    orderStatus: order.status,
    payOrderNo: pay?.payOrderNo === null || pay?.payOrderNo === undefined
      ? null
      : String(pay.payOrderNo),
    payStatus: pay?.status ?? null,
    paySuccessTime: pay?.successTime ?? null,
  };
}

export interface NotifyOutcome {
  responseXml: string;
  handled: boolean;
  orderId: string | null;
  message: string;
}

/** 原样转发 XML 给 tj-pay，验签、幂等和订单流转都不由 BFF 重做。 */
export async function handleNotify(rawXml: string): Promise<NotifyOutcome> {
  const url = `${env.gateway.baseUrl.replace(/\/+$/, '')}/pay/v2/notify/wx`;
  try {
    const response = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'content-type': 'application/xml; charset=utf-8' },
      body: rawXml,
      timeoutMs: 10000,
      action: '转发微信支付回调到 Java 支付服务',
    });
    const success = /<return_code>\s*(?:<!\[CDATA\[)?SUCCESS/i.test(response.text);
    return {
      responseXml: response.text,
      handled: success,
      orderId: null,
      message: success ? 'OK' : 'Java 支付服务未确认回调',
    };
  } catch (e) {
    logger.error('转发微信支付回调失败', { err: e });
    return {
      responseXml:
        '<?xml version="1.0" encoding="UTF-8"?><xml><return_code><![CDATA[FAIL]]></return_code><return_msg><![CDATA[支付服务暂不可用]]></return_msg></xml>',
      handled: false,
      orderId: null,
      message: '支付服务暂不可用',
    };
  }
}

export function payReadiness(): {
  configured: boolean;
  missing: string[];
  signType: string;
  notifyUrlConfigured: boolean;
} {
  // 微信商户凭据只在 Java tj-pay 中保存，BFF 不持有支付 API 密钥。
  return {
    configured: true,
    missing: [],
    signType: 'upstream-java',
    notifyUrlConfigured: true,
  };
}

