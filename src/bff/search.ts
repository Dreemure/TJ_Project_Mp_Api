/**
 * 搜索 BFF：全部查询由 tj-search 提供，BFF 不再用 MySQL LIKE 或本地 Redis 热榜。
 */
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { gatewayRequest } from '../services/gateway.service.js';
import { type CourseListResult, listCourses } from './course.js';

interface JavaTrendingItem {
  rank?: number;
  id?: string;
  name?: string;
  hot?: boolean;
  fresh?: boolean;
}

export async function searchCourses(input: {
  key: string;
  categoryId?: string;
  sort?: string;
  pageNo?: number;
  pageSize?: number;
  userId?: string | null;
}): Promise<CourseListResult> {
  const keyword = (input.key ?? '').trim().slice(0, 32);
  if (keyword === '') throw AppError.badRequest('请输入搜索关键词');
  return listCourses({
    keyword,
    categoryId: input.categoryId,
    sort: input.sort,
    pageNo: input.pageNo,
    pageSize: input.pageSize,
  });
}

export async function hotKeywords(limit = 10): Promise<string[]> {
  const items = await gatewayRequest<JavaTrendingItem[]>('/search/v2/search/trending', {
    userId: env.gateway.anonymousUserId,
  });
  return (items ?? [])
    .slice(0, Math.min(Math.max(1, limit), 50))
    .map((item) => item.name ?? '')
    .filter(Boolean);
}

export async function hotKeywordScores(limit = 20): Promise<Array<{ keyword: string; score: number }>> {
  const items = await gatewayRequest<JavaTrendingItem[]>('/search/v2/search/trending', {
    userId: env.gateway.anonymousUserId,
  });
  return (items ?? [])
    .slice(0, Math.min(Math.max(1, limit), 50))
    .map((item, index) => ({
      keyword: item.name ?? '',
      score: Math.max(1, (items?.length ?? 0) - index),
    }))
    .filter((item) => item.keyword !== '');
}

export function searchBackend(): { engine: string; redis: boolean; pageSizeMax: number } {
  return {
    engine: 'java-search-bff',
    redis: false,
    pageSizeMax: env.business.pageSizeMax,
  };
}

