/**
 * 搜索：课程关键词搜索 + 热门搜索词。
 *
 * 决策说明：**不引入 Elasticsearch**，直接复用 `tj_course.course` 做
 * `LIKE '%key%'`。理由：
 *   · 课程总量在千级，`name LIKE '%x%'` 的全表扫描在毫秒级；
 *   · 引入 ES 意味着多一个有状态中间件要运维、要同步数据、要处理一致性，
 *     对这个规模是负收益；
 *   · 真正需要分词/相关性排序时再上 ES，那时接口形状不变（只换 service 实现）。
 * 这条限制写进 docs/architecture.md，避免后人误以为"搜索已经做完了"。
 */
import { env } from '../config/env.js';
import { getRedis, isRedisReady, tryRedis } from '../db/redis.js';
import { toNumber } from '../utils/cast.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { type CourseListResult, listCourses } from './course.service.js';

/**
 * Redis 有序集合 key。用**按周分桶**的 key（`mp:search:hot:2026-W42`），
 * 好处是"热门"天然会随时间衰减，不需要定时任务清历史；
 * 旧的周 key 设 30 天过期自动消失。
 */
const HOT_KEY_PREFIX = 'mp:search:hot:';
const HOT_KEY_TTL_SECONDS = 30 * 24 * 3600;

/** ISO 周编号，用作分桶标签 */
function currentWeekBucket(now = new Date()): string {
  // 用 ISO 8601 周（周一起算）。这里够用即可，不做严格的 ISO 周年修正：
  // 目的是"分桶"，跨年那一周略有偏差不影响排名统计。
  const firstDayOfYear = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const pastDays = (now.getTime() - firstDayOfYear.getTime()) / 86_400_000;
  const week = Math.ceil((pastDays + firstDayOfYear.getUTCDay() + 1) / 7);
  return `${now.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function hotKey(): string {
  return `${HOT_KEY_PREFIX}${currentWeekBucket()}`;
}

/**
 * 兜底热词。
 *
 * 为什么一定要有：Redis 是不可用依赖之一（容器可能没起），
 * 而"热门搜索词"是首页的**固定板块**。Redis 挂了就返回空列表，
 * 会让首页出现一块空白 —— 这种"部分降级"比整页报错更让人觉得是 bug。
 * 这里返回一组与课程分类对应的词，至少保证 UI 完整。
 */
const FALLBACK_HOT_KEYWORDS = ['Java', '前端', '微服务', 'Redis', 'Spring', 'MySQL', '算法', '面试'];

/**
 * 记录一次搜索（用于统计热词）。
 *
 * 刻意做成 fire-and-forget 且**不等待、不抛错**：统计不是业务路径的一部分，
 * 让它拖慢或拖挂搜索请求是本末倒置。失败只记 debug 日志。
 */
export function recordKeyword(keyword: string): void {
  const normalized = normalizeKeyword(keyword);
  if (normalized === '') return;
  if (!isRedisReady()) return;

  void (async () => {
    try {
      const redis = getRedis();
      const key = hotKey();
      await redis.zincrby(key, 1, normalized);
      // 每次写都续期：保证"还在被搜索的周"不会中途过期
      await redis.expire(key, HOT_KEY_TTL_SECONDS);
    } catch (e) {
      logger.debug('记录搜索词失败（不影响搜索本身）', { keyword: normalized, err: e });
    }
  })();
}

/** 关键词归一：去空白、限长。限长是为了防止有人用超长串把 Redis 撑爆 */
export function normalizeKeyword(keyword: string): string {
  return keyword.trim().replace(/\s+/g, ' ').slice(0, 32);
}

/** 热门搜索词 Top N */
export async function hotKeywords(limit = 10): Promise<string[]> {
  const safeLimit = Math.min(Math.max(1, limit), 50);

  const fromRedis = await tryRedis(async (redis) => {
    const rows = await redis.zrevrange(hotKey(), 0, safeLimit - 1);
    return rows;
  }, [] as string[]);

  if (fromRedis.length > 0) return fromRedis;
  // 本周还没有任何搜索记录（或 Redis 不可用）时给兜底词
  return FALLBACK_HOT_KEYWORDS.slice(0, safeLimit);
}

/**
 * 关键词搜索课程。
 *
 * `key` 为空时**不做"返回全部"**而是报错：搜索接口返回全表很容易被
 * 当成"数据接口"刷，也会让分页总数失去意义。需要列表请走 /api/course/list。
 */
export async function searchCourses(input: {
  key: string;
  categoryId?: string;
  sort?: string;
  pageNo?: number;
  pageSize?: number;
}): Promise<CourseListResult> {
  const keyword = normalizeKeyword(input.key ?? '');
  if (keyword === '') {
    throw AppError.badRequest('请输入搜索关键词');
  }

  const result = await listCourses({
    keyword,
    categoryId: input.categoryId,
    sort: input.sort,
    pageNo: input.pageNo,
    pageSize: input.pageSize,
  });

  // 只统计"有结果的词"：否则错别字/恶意刷词会污染热榜
  if (result.total > 0) recordKeyword(keyword);
  return result;
}

/** 供 /health 展示搜索功能的依赖状态 */
export function searchBackend(): { engine: string; hotKey: string; redis: boolean; pageSizeMax: number } {
  return {
    engine: 'mysql LIKE',
    hotKey: hotKey(),
    redis: isRedisReady(),
    pageSizeMax: env.business.pageSizeMax,
  };
}

/** 需要时用来读原始的 zset（运维排查"为什么某个词这么热"） */
export async function hotKeywordScores(limit = 20): Promise<Array<{ keyword: string; score: number }>> {
  const rows = await tryRedis(async (redis) => redis.zrevrange(hotKey(), 0, limit - 1, 'WITHSCORES'), [] as string[]);
  const result: Array<{ keyword: string; score: number }> = [];
  for (let i = 0; i < rows.length; i += 2) {
    result.push({ keyword: rows[i]!, score: toNumber(rows[i + 1]) });
  }
  return result;
}
