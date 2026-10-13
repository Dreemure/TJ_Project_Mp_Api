/**
 * 订单：下单、我的订单、订单详情。
 *
 * ── 一个必须记住的坑 ──
 * `order` 是 MySQL 的**保留字**。表名写成 `order` 会直接语法报错，
 * 必须写成 `` `order` ``（反引号）。这个错误只在运行到那条 SQL 时才出现，
 * 所以下面**每一处**都带反引号，看起来啰嗦但是必须的。
 *
 * ── 表结构要点（核对过 schema.sql）──
 * · `order` **有** `deleted`（逻辑删除）→ 每条查询都要带 `deleted = 0`
 * · `order_detail` **没有** `deleted` → 不要加
 * · 两张表的 `id` 都是 `bigint NOT NULL` **无 AUTO_INCREMENT** → 由应用发号（雪花）
 * · 金额字段单位都是**分**（`total_amount` / `real_amount` / `price` / `real_pay_amount`）
 * · `order.status`：1待支付 2已支付 3已关闭 4已完成 5已报名 6已申请退款
 * · `order_detail.status`：1待支付 2已支付 3已关闭 4已完成 5已报名（**枚举少一个**，注意别照抄）
 */
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { env } from '../config/env.js';
import { type SqlParam, execute, paging, placeholders, query, queryOne, transaction } from '../db/mysql.js';
import { parseJsonColumn, toDateString, toId, toIdOrNull, toNumber, toStr } from '../utils/cast.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { nextId } from '../utils/snowflake.js';
import { formatPrice } from './course.service.js';
import { enrollCourses, ownedCourseIds } from './learning.service.js';

export const ORDER_STATUS = {
  PENDING_PAY: 1,
  PAID: 2,
  CLOSED: 3,
  FINISHED: 4,
  ENROLLED: 5,
  REFUNDING: 6,
} as const;

/** 一单最多买几门课：防止有人构造一个上万元素的 courseIds 把库打爆 */
const MAX_COURSES_PER_ORDER = 20;

export interface OrderDetailView {
  id: string;
  courseId: string;
  name: string;
  coverUrl: string;
  /** 单位：分 */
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
  /** 单位：分 */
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

interface OrderRow extends RowDataPacket {
  id: unknown;
  user_id: unknown;
  pay_order_no: unknown;
  status: unknown;
  message: unknown;
  total_amount: unknown;
  real_amount: unknown;
  discount_amount: unknown;
  pay_channel: unknown;
  coupon_ids: unknown;
  create_time: unknown;
  pay_time: unknown;
  close_time: unknown;
  finish_time: unknown;
}

const ORDER_COLUMNS =
  'id, user_id, pay_order_no, status, message, total_amount, real_amount, discount_amount, ' +
  'pay_channel, coupon_ids, create_time, pay_time, close_time, finish_time';

function toDetailView(row: RowDataPacket): OrderDetailView {
  const price = toNumber(row.price);
  return {
    id: toId(row.id),
    courseId: toId(row.course_id),
    name: toStr(row.name) ?? '',
    coverUrl: toStr(row.cover_url) ?? '',
    price,
    priceText: formatPrice(price),
    realPayAmount: toNumber(row.real_pay_amount),
    validDuration: row.valid_duration === null || row.valid_duration === undefined ? null : toNumber(row.valid_duration),
    courseExpireTime: toDateString(row.course_expire_time),
    status: toNumber(row.status),
  };
}

function toOrderView(row: OrderRow, details: OrderDetailView[]): OrderView {
  const totalAmount = toNumber(row.total_amount);
  const realAmount = toNumber(row.real_amount);
  return {
    id: toId(row.id),
    status: toNumber(row.status),
    message: toStr(row.message) ?? '',
    totalAmount,
    realAmount,
    discountAmount: toNumber(row.discount_amount),
    totalAmountText: formatPrice(totalAmount),
    realAmountText: formatPrice(realAmount),
    payChannel: toStr(row.pay_channel) ?? '',
    payOrderNo: toIdOrNull(row.pay_order_no),
    createTime: toDateString(row.create_time),
    payTime: toDateString(row.pay_time),
    closeTime: toDateString(row.close_time),
    finishTime: toDateString(row.finish_time),
    details,
  };
}

interface CourseForOrder extends RowDataPacket {
  id: unknown;
  name: unknown;
  cover_url: unknown;
  price: unknown;
  free: unknown;
  valid_duration: unknown;
  status: unknown;
}

export interface CreateOrderResult {
  order: OrderView;
  /** false 表示这是免费课程，已经直接开通，不需要调起支付 */
  needPay: boolean;
}

/**
 * 下单。
 *
 * 校验顺序与理由：
 *   1. **课程必须存在且已上架**（`deleted = 0 AND status = 2`）——
 *      不能只信前端传来的价格，价格一律以库里为准（前端传的金额一概不采信）；
 *   2. **不能重复购买** —— 已拥有的课程直接拒绝，否则会重复扣款；
 *   3. **金额全部为 0 的订单直接开通**，不生成待支付单 ——
 *      否则用户会进入一个"应付 0 元"的支付流程，微信会报错（total_fee 不能为 0）。
 */
export async function createOrder(userId: string, courseIds: string[]): Promise<CreateOrderResult> {
  const uniqueIds = [...new Set(courseIds.filter((id) => typeof id === 'string' && id.trim() !== ''))];
  if (uniqueIds.length === 0) throw AppError.badRequest('请至少选择一门课程');
  if (uniqueIds.length > MAX_COURSES_PER_ORDER) {
    throw AppError.badRequest(`一次最多购买 ${MAX_COURSES_PER_ORDER} 门课程`);
  }

  const courses = await query<CourseForOrder>(
    'course',
    'SELECT id, name, cover_url, price, free, valid_duration, status FROM course ' +
      `WHERE deleted = 0 AND id IN (${placeholders(uniqueIds.length)})`,
    uniqueIds
  );
  const missing = uniqueIds.filter((id) => !courses.some((c) => toId(c.id) === id));
  if (missing.length > 0) {
    throw AppError.notFound(`部分课程不存在或已下架：${missing.join(', ')}`);
  }
  const offShelf = courses.filter((c) => toNumber(c.status) !== 2).map((c) => toStr(c.name) ?? toId(c.id));
  if (offShelf.length > 0) {
    throw AppError.badRequest(`部分课程已下架，无法购买：${offShelf.join('、')}`);
  }

  // 见函数注释第 2 条
  const owned = await ownedCourseIds(userId, uniqueIds);
  if (owned.size > 0) {
    const ownedNames = courses.filter((c) => owned.has(toId(c.id))).map((c) => toStr(c.name) ?? toId(c.id));
    throw AppError.conflict(`你已拥有以下课程，无需重复购买：${ownedNames.join('、')}`);
  }

  const totalAmount = courses.reduce((sum, c) => sum + toNumber(c.price), 0);
  const orderId = nextId();
  const needPay = totalAmount > 0;

  const order = await transaction('trade', async (conn) => {
    await conn.execute<ResultSetHeader>(
      'INSERT INTO `order` (id, user_id, status, message, total_amount, real_amount, discount_amount, pay_channel, ' +
        'create_time, update_time, creater, updater, deleted) ' +
        'VALUES (?, ?, ?, ?, ?, ?, 0, ?, NOW(), NOW(), ?, ?, 0)',
      [
        orderId,
        userId,
        needPay ? ORDER_STATUS.PENDING_PAY : ORDER_STATUS.PAID,
        needPay ? '待支付' : '免费课程，下单即开通',
        totalAmount,
        totalAmount,
        needPay ? '' : 'free',
        userId,
        userId,
      ]
    );

    for (const course of courses) {
      const price = toNumber(course.price);
      await conn.execute<ResultSetHeader>(
        'INSERT INTO order_detail (id, order_id, user_id, course_id, price, name, cover_url, valid_duration, ' +
          'discount_amount, real_pay_amount, status, pay_channel, create_time, update_time, creater, updater) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NOW(), NOW(), ?, ?)',
        [
          nextId(),
          orderId,
          userId,
          toId(course.id),
          price,
          toStr(course.name) ?? '',
          toStr(course.cover_url) ?? '',
          toNumber(course.valid_duration),
          price,
          needPay ? ORDER_STATUS.PENDING_PAY : ORDER_STATUS.PAID,
          needPay ? '' : 'free',
          userId,
          userId,
        ]
      );
    }

    // 免费课程：下单即开通（在同一个事务里，保证"订单写了但课没开通"不会发生）
    if (!needPay) {
      await conn.execute<ResultSetHeader>(
        'UPDATE `order` SET pay_time = NOW(), finish_time = NOW() WHERE id = ?',
        [orderId]
      );
      await conn.execute<ResultSetHeader>(
        'UPDATE order_detail SET course_expire_time = CASE WHEN valid_duration IS NULL OR valid_duration <= 0 ' +
          'THEN NULL ELSE DATE_ADD(NOW(), INTERVAL valid_duration MONTH) END WHERE order_id = ?',
        [orderId]
      );
    }
    return orderId;
  });

  if (!needPay) {
    // 开通学习计划走独立事务：它写的是 tj_learning 库，
    // 与 tj_trade 不在同一个事务边界内（跨库事务需要 XA，本项目刻意不做）。
    // 这里失败的风险是"订单已支付但课程没开通"，由 pay.service 的对账/重试兜底，
    // 并在日志里显式记录，便于发现。
    await enrollCourses({
      userId,
      courses: courses.map((c) => ({ courseId: toId(c.id), validDurationMonths: toNumber(c.valid_duration) })),
    });
    logger.info('免费课程下单并自动开通', { userId, orderId: order, courseCount: courses.length });
  }

  const created = await getOrder(userId, order);
  return { order: created, needPay };
}

/** 我的订单（分页）。不传 status 返回全部（含已关闭） */
export async function listOrders(
  userId: string,
  options: { status?: number; pageNo?: number; pageSize?: number } = {}
): Promise<{ total: number; pageNo: number; pageSize: number; list: OrderView[] }> {
  const pageNo = options.pageNo ?? 1;
  const pageSize = options.pageSize ?? env.business.pageSizeDefault;
  const { limit, offset } = paging(pageNo, pageSize);

  const clauses = ['user_id = ?', 'deleted = 0'];
  const params: SqlParam[] = [userId];
  if (options.status !== undefined) {
    if (![1, 2, 3, 4, 5, 6].includes(options.status)) {
      throw AppError.badRequest('status 只能是 1~6');
    }
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.join(' AND ');

  const countRow = await queryOne<RowDataPacket>('trade', `SELECT COUNT(*) AS total FROM \`order\` WHERE ${where}`, params);
  const total = toNumber(countRow?.total);
  if (total === 0) return { total: 0, pageNo, pageSize: limit, list: [] };

  const orders = await query<OrderRow>(
    'trade',
    `SELECT ${ORDER_COLUMNS} FROM \`order\` WHERE ${where} ORDER BY create_time DESC, id DESC LIMIT ${limit} OFFSET ${offset}`,
    params
  );

  const detailsByOrder = await loadDetails(orders.map((o) => toId(o.id)));
  return {
    total,
    pageNo,
    pageSize: limit,
    list: orders.map((o) => toOrderView(o, detailsByOrder.get(toId(o.id)) ?? [])),
  };
}

/** 一次把所有订单的明细查出来，避免每行一次查询（N+1） */
async function loadDetails(orderIds: string[]): Promise<Map<string, OrderDetailView[]>> {
  const result = new Map<string, OrderDetailView[]>();
  if (orderIds.length === 0) return result;

  const rows = await query<RowDataPacket>(
    'trade',
    'SELECT id, order_id, course_id, name, cover_url, price, real_pay_amount, valid_duration, course_expire_time, status ' +
      `FROM order_detail WHERE order_id IN (${placeholders(orderIds.length)}) ORDER BY create_time ASC, id ASC`,
    orderIds
  );
  for (const row of rows) {
    const orderId = toId(row.order_id);
    const list = result.get(orderId) ?? [];
    list.push(toDetailView(row));
    result.set(orderId, list);
  }
  return result;
}

/**
 * 订单详情。
 * ⚠️ 必须带 `user_id = ?` 一起查，**不能**查出来再在代码里比 userId ——
 * 前者是"查不到就是 404"，后者一旦有人漏写判断就是越权读取他人订单。
 */
export async function getOrder(userId: string, orderId: string): Promise<OrderView> {
  const row = await queryOne<OrderRow>(
    'trade',
    `SELECT ${ORDER_COLUMNS} FROM \`order\` WHERE id = ? AND user_id = ? AND deleted = 0 LIMIT 1`,
    [orderId, userId]
  );
  if (!row) throw AppError.notFound('订单不存在');
  const details = (await loadDetails([toId(row.id)])).get(toId(row.id)) ?? [];
  return toOrderView(row, details);
}

/** 查订单行（内部用，不做 userId 校验 —— 仅供支付回调按 out_trade_no 反查） */
export async function findOrderByPayOrderNo(payOrderNo: string): Promise<OrderRow | null> {
  return queryOne<OrderRow>(
    'trade',
    `SELECT ${ORDER_COLUMNS} FROM \`order\` WHERE pay_order_no = ? AND deleted = 0 LIMIT 1`,
    [payOrderNo]
  );
}

/** 订单明细（支付成功后开通课程要用 courseId + validDuration） */
export async function orderDetailCourses(orderId: string): Promise<Array<{ courseId: string; validDurationMonths: number }>> {
  const rows = await query<RowDataPacket>(
    'trade',
    'SELECT course_id, valid_duration FROM order_detail WHERE order_id = ?',
    [orderId]
  );
  return rows.map((r) => ({
    courseId: toId(r.course_id),
    validDurationMonths: toNumber(r.valid_duration),
  }));
}

/** 关单（支付超时/用户主动取消）。只允许从"待支付"流转，防止把已支付订单关掉 */
export async function closeOrder(userId: string, orderId: string, reason = '用户取消'): Promise<void> {
  const result = await execute(
    'trade',
    'UPDATE `order` SET status = ?, message = ?, close_time = NOW(), update_time = NOW() ' +
      'WHERE id = ? AND user_id = ? AND status = ? AND deleted = 0',
    [ORDER_STATUS.CLOSED, reason, orderId, userId, ORDER_STATUS.PENDING_PAY]
  );
  if (result.affectedRows === 0) {
    throw AppError.conflict('订单当前状态不允许关闭（可能已支付）');
  }
  await execute('trade', 'UPDATE order_detail SET status = ?, update_time = NOW() WHERE order_id = ?', [
    ORDER_STATUS.CLOSED,
    orderId,
  ]);
}

/**
 * 支付成功后的订单状态流转（供 pay.service 在回调里调用）。
 *
 * ⚠️ 必须在**调用方的事务**里执行，保证"支付单 + 订单 + 明细"三处状态一致。
 * 用 `status = 1` 作为 WHERE 条件实现**乐观锁**：重复回调时第二次 affectedRows = 0，
 * 调用方据此判断"已经处理过了"，从而实现幂等 —— 比先 SELECT 再 UPDATE 更抗并发。
 */
export async function markOrderPaid(
  conn: Pick<PoolConnection, 'execute'>,
  input: { orderId: string; payOrderNo: string; payChannel: string; transactionId?: string | null }
): Promise<boolean> {
  const [result] = await conn.execute<ResultSetHeader>(
    'UPDATE `order` SET status = ?, message = ?, pay_order_no = ?, pay_channel = ?, pay_time = NOW(), ' +
      'finish_time = DATE_ADD(NOW(), INTERVAL 30 DAY), update_time = NOW() ' +
      'WHERE id = ? AND status = ? AND deleted = 0',
    [ORDER_STATUS.PAID, '支付成功', input.payOrderNo, input.payChannel, input.orderId, ORDER_STATUS.PENDING_PAY]
  );
  if (result.affectedRows === 0) return false; // 已经处理过

  await conn.execute<ResultSetHeader>(
    'UPDATE order_detail SET status = ?, pay_channel = ?, update_time = NOW(), ' +
      'course_expire_time = CASE WHEN valid_duration IS NULL OR valid_duration <= 0 ' +
      'THEN NULL ELSE DATE_ADD(NOW(), INTERVAL valid_duration MONTH) END ' +
      'WHERE order_id = ?',
    [ORDER_STATUS.PAID, input.payChannel, input.orderId]
  );
  return true;
}

/** 供 /health 与调试：把 coupon_ids 这类 JSON 列取出来（也为将来接优惠券留口子） */
export function parseCouponIds(value: unknown): string[] {
  return parseJsonColumn<string[]>(value, []);
}
