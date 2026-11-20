/**
 * 订单 BFF：通过 tj-trade 完成预下单、下单、查询与取消。
 */
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { gatewayRequest } from '../services/gateway.service.js';

interface JavaPage<T> {
  total?: number | string;
  pages?: number | string;
  list?: T[];
}

interface JavaOrderDetail {
  id?: string | number;
  courseId?: string | number;
  name?: string;
  coverUrl?: string;
  price?: string | number;
  realPayAmount?: string | number;
}

interface JavaOrder {
  id?: string | number;
  status?: string | number;
  message?: string;
  statusDesc?: string;
  totalAmount?: string | number;
  realAmount?: string | number;
  discountAmount?: string | number;
  couponDesc?: string;
  createTime?: string | null;
  payTime?: string | null;
  closeTime?: string | null;
  finishTime?: string | null;
  details?: JavaOrderDetail[];
}

interface JavaOrderConfirm {
  orderId?: string | number;
  totalAmount?: string | number;
}

interface JavaPlaceOrderResult {
  orderId?: string | number;
  payAmount?: string | number;
  payOutTime?: string | null;
  status?: string | number;
}

export interface OrderDetailView {
  id: string;
  courseId: string;
  name: string;
  coverUrl: string;
  price: number;
  priceText: string;
  realPayAmount: number;
  validDuration: number | null;
  courseExpireTime: string | null;
  status: number;
}

export interface OrderView {
  id: string;
  status: number;
  message: string;
  totalAmount: number;
  realAmount: number;
  discountAmount: number;
  totalAmountText: string;
  realAmountText: string;
  payChannel: string;
  payOrderNo: string | null;
  createTime: string | null;
  payTime: string | null;
  closeTime: string | null;
  finishTime: string | null;
  details: OrderDetailView[];
}

function toId(value: unknown): string {
  return value === null || value === undefined || value === '' ? '' : String(value);
}

function toNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function formatPrice(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.trunc(cents) : 0;
  const negative = safe < 0;
  const abs = Math.abs(safe);
  return `${negative ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function mapDetail(detail: JavaOrderDetail): OrderDetailView {
  const price = toNumber(detail.price);
  return {
    id: toId(detail.id),
    courseId: toId(detail.courseId),
    name: detail.name ?? '',
    coverUrl: detail.coverUrl ?? '',
    price,
    priceText: formatPrice(price),
    realPayAmount: toNumber(detail.realPayAmount),
    validDuration: null,
    courseExpireTime: null,
    status: 0,
  };
}

function mapOrder(order: JavaOrder): OrderView {
  const totalAmount = toNumber(order.totalAmount);
  const realAmount = toNumber(order.realAmount);
  return {
    id: toId(order.id),
    status: toNumber(order.status),
    message: order.message ?? order.statusDesc ?? '',
    totalAmount,
    realAmount,
    discountAmount: toNumber(order.discountAmount),
    totalAmountText: formatPrice(totalAmount),
    realAmountText: formatPrice(realAmount),
    payChannel: '',
    payOrderNo: null,
    createTime: order.createTime ?? null,
    payTime: order.payTime ?? null,
    closeTime: order.closeTime ?? null,
    finishTime: order.finishTime ?? null,
    details: (order.details ?? []).map(mapDetail),
  };
}

export async function listOrders(
  userId: string,
  options: { status?: number; pageNo?: number; pageSize?: number } = {},
): Promise<{ total: number; pageNo: number; pageSize: number; list: OrderView[] }> {
  const pageNo = Math.max(1, Math.trunc(options.pageNo ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.trunc(options.pageSize ?? env.business.pageSizeDefault)));
  const page = await gatewayRequest<JavaPage<JavaOrder>>('/trade/v2/orders/page', {
    userId,
    query: { status: options.status, pageNo, pageSize },
  });
  return {
    total: toNumber(page?.total),
    pageNo,
    pageSize,
    list: (page?.list ?? []).map(mapOrder),
  };
}

export async function getOrder(userId: string, orderId: string): Promise<OrderView> {
  const order = await gatewayRequest<JavaOrder>(`/trade/v2/orders/${orderId}`, { userId });
  if (!order?.id) throw AppError.notFound('订单不存在');
  return mapOrder(order);
}

export async function createOrder(
  userId: string,
  courseIds: string[],
): Promise<{ order: OrderView; needPay: boolean }> {
  const uniqueIds = [...new Set(courseIds.map((id) => id.trim()))];
  if (!uniqueIds.length || uniqueIds.some((id) => !/^\d{1,19}$/.test(id))) {
    throw AppError.badRequest('请至少选择一门有效课程');
  }

  const lessons = await Promise.all(uniqueIds.map((courseId) => gatewayRequest<unknown>(
    `/learning/v2/lessons/${courseId}/valid`,
    { userId },
  )));
  if (lessons.some((id) => toId(id) !== '')) throw AppError.conflict('所选课程已报名，请返回调整');

  const confirm = await gatewayRequest<JavaOrderConfirm>('/trade/v2/orders/prePlaceOrder', {
    userId,
    query: { courseIds: uniqueIds.join(',') },
  });
  if (!confirm?.orderId) throw AppError.dependency('Java 预下单未返回订单 id');

  if (confirm.totalAmount != null && Number(confirm.totalAmount) === 0) {
    const courseId = uniqueIds[0];
    if (uniqueIds.length !== 1) throw AppError.badRequest('免费课程请逐门报名');

    const enrolled = await gatewayRequest<JavaPlaceOrderResult>(`/trade/v2/orders/freeCourse/${courseId}`, {
      method: 'POST',
      userId,
    });
    if (!enrolled?.orderId) throw AppError.dependency('报名接口未返回订单编号');
    return { order: await getOrder(userId, toId(enrolled.orderId)), needPay: false };
  }

  const placed = await gatewayRequest<JavaPlaceOrderResult>('/trade/v2/orders/placeOrder', {
    method: 'POST',
    userId,
    body: {
      orderId: confirm.orderId,
      courseIds: uniqueIds,
      couponIds: null,
    },
  });
  const order = await getOrder(userId, toId(placed?.orderId ?? confirm.orderId));
  return {
    order,
    needPay: toNumber(placed?.status, order.status) === 1 && toNumber(placed?.payAmount, order.realAmount) > 0,
  };
}

export async function closeOrder(userId: string, orderId: string): Promise<void> {
  await gatewayRequest<void>(`/trade/v2/orders/${orderId}/cancel`, {
    method: 'PUT',
    userId,
  });
}

