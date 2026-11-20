/**
 * 统一响应信封 —— 字段与 Java 侧 `tj-common` 的 `R<T>` **刻意保持一致**。
 *
 * Java 侧定义（`tj-common/src/main/java/com/tjxt/tjcommon/Model/Response/R.java`）：
 *   { code: int, msg: string, data: T, requestId: string }
 *   code = 200 表示成功（`ErrorInfo.Code.SUCCESS`），`msg = "OK"`。
 *
 * 小程序通过 BFF 访问业务接口，客户端可以统一读取成功数据、错误信息和请求 ID。
 */
import type { AppError } from './errors.js';

export interface ApiEnvelope<T> {
  code: number;
  msg: string;
  data: T | null;
  requestId: string;
}

export const SUCCESS_CODE = 200;
export const SUCCESS_MSG = 'OK';

export function ok<T>(data: T, requestId: string): ApiEnvelope<T> {
  return { code: SUCCESS_CODE, msg: SUCCESS_MSG, data, requestId };
}

export function okVoid(requestId: string): ApiEnvelope<null> {
  return { code: SUCCESS_CODE, msg: SUCCESS_MSG, data: null, requestId };
}

export function fail(error: AppError, requestId: string): ApiEnvelope<null> {
  return { code: error.code, msg: error.message, data: null, requestId };
}

/** 分页信封：与前端约定的固定形状，避免每个接口各写一套 */
export interface PageResult<T> {
  total: number;
  pages: number;
  pageNo: number;
  pageSize: number;
  list: T[];
}

export function page<T>(list: T[], total: number, pageNo: number, pageSize: number): PageResult<T> {
  return {
    total,
    pages: pageSize > 0 ? Math.ceil(total / pageSize) : 0,
    pageNo,
    pageSize,
    list,
  };
}
