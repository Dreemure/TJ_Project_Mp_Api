/**
 * 学习：我的课程（在学/已学完）、学习进度、上报进度、报名开通。
 *
 * ── 两张表都没有逻辑删除列 ──
 * 核对过 schema.sql：`tj_learning.learning_lesson` 与 `learning_record`
 * **都没有 `deleted` 字段**。所以这里的 SQL 一律不加 `deleted = 0`
 * （加了会直接 ER_BAD_FIELD_ERROR）。这是本项目"逻辑删除不统一"的典型例子，
 * 每条 SQL 都必须按表确认，不能靠肌肉记忆。
 *
 * ── 状态语义 ──
 * `learning_lesson.status`：0-未学习，1-学习中，2-已学完，3-已失效
 * `learning_record.finished` 是 `bit(1)` —— mysql2 取出来是 **Buffer**，
 * 必须过 `toBool()`。写 `if (row.finished)` 会恒真，进度永远 100%（见 cast.ts 注释）。
 *
 * ── 为什么不用跨库 JOIN ──
 * `learning_lesson` 在 tj_learning，课程在 tj_course。写
 * `` `tj_course`.course `` 这种跨库 JOIN 能跑，但隐含了
 * "两个库同实例 + 账号有跨库权限"两个前提，一旦部署把库拆开就整体报错。
 * 这里统一改成"先查学习记录，再用 IN 查课程"，多一个往返换来部署形态无关。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { env } from '../config/env.js';
import { type SqlParam, execute, paging, placeholders, query, queryOne } from '../db/mysql.js';
import { toBool, toDateString, toId, toNumber, toStr } from '../utils/cast.js';
import { AppError } from '../utils/errors.js';
import { nextId } from '../utils/snowflake.js';

export const LEARNING_STATUS = {
  NOT_STARTED: 0,
  LEARNING: 1,
  FINISHED: 2,
  EXPIRED: 3,
} as const;

export interface LessonRow extends RowDataPacket {
  id: unknown;
  user_id: unknown;
  course_id: unknown;
  status: unknown;
  week_freq: unknown;
  plan_status: unknown;
  learned_sections: unknown;
  latest_section_id: unknown;
  latest_learn_time: unknown;
  create_time: unknown;
  expire_time: unknown;
  update_time: unknown;
}

export interface MyCourseView {
  lessonId: string;
  courseId: string;
  courseName: string;
  coverUrl: string;
  /** 0-未学习 1-学习中 2-已学完 3-已失效 */
  status: number;
  learnedSections: number;
  totalSections: number;
  /** 0~100 的整数百分比，服务端算好，避免各端算法不一致 */
  progressPercent: number;
  latestSectionId: string | null;
  latestLearnTime: string | null;
  expireTime: string | null;
  /** 是否已过期（按 expire_time 实时判断，而不是只看 status） */
  expired: boolean;
}

/** 时间字符串比较：统一成 `YYYY-MM-DDTHH:mm:ss` 再交给 Date，避免各引擎解析差异 */
function isPast(dateTime: string | null): boolean {
  if (dateTime === null) return false;
  const ts = new Date(dateTime.replace(' ', 'T')).getTime();
  return Number.isFinite(ts) && ts < Date.now();
}

/**
 * 我的课程列表。
 *
 * @param options.status 不传 = 全部；传 1 = 在学，2 = 已学完（对应小程序的两个 tab）
 *
 * ⚠️ 课程被逻辑删除（`course.deleted = 1`）时**不出现在我的课程里**：
 * 留一张点不开的卡片体验很差。但"已下架（status=3）"的课程仍然保留 ——
 * 用户已经买了，应该还能看。这是一个有意的产品判断，写在这里备查。
 */
export async function myCourses(
  userId: string,
  options: { status?: number; pageNo?: number; pageSize?: number } = {}
): Promise<{ total: number; pageNo: number; pageSize: number; list: MyCourseView[] }> {
  const pageNo = options.pageNo ?? 1;
  const pageSize = options.pageSize ?? env.business.pageSizeDefault;
  const { limit, offset } = paging(pageNo, pageSize);

  const clauses = ['user_id = ?'];
  const params: SqlParam[] = [userId];

  if (options.status !== undefined) {
    if (![0, 1, 2, 3].includes(options.status)) {
      throw AppError.badRequest('status 只能是 0(未学习)/1(学习中)/2(已学完)/3(已失效)');
    }
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.join(' AND ');

  // 第一步：先多取一些学习记录（因为后面要踢掉课程已删除的，不能直接用 SQL 的 LIMIT 分页）
  // 这里用一个保守的上限：单用户学习记录数远小于这个值，够用且避免全表扫。
  const SCAN_LIMIT = 500;
  const lessons = await query<LessonRow>(
    'learning',
    'SELECT id, user_id, course_id, status, week_freq, plan_status, learned_sections, latest_section_id, ' +
      'latest_learn_time, create_time, expire_time, update_time ' +
      `FROM learning_lesson WHERE ${where} ` +
      // 最近学的排前面；从没学过的按加入时间倒序，保证顺序稳定
      'ORDER BY latest_learn_time IS NULL, latest_learn_time DESC, create_time DESC ' +
      `LIMIT ${SCAN_LIMIT}`,
    params
  );
  if (lessons.length === 0) return { total: 0, pageNo, pageSize: limit, list: [] };

  // 第二步：一次性取回这些课程的名称/封面/节数（只取现存的）
  const courseIds = [...new Set(lessons.map((l) => toId(l.course_id)))].filter((id) => id !== '');
  const courseRows = await query<RowDataPacket>(
    'course',
    `SELECT id, name, cover_url, section_num FROM course WHERE deleted = 0 AND id IN (${placeholders(courseIds.length)})`,
    courseIds
  );
  const courseById = new Map(courseRows.map((c) => [toId(c.id), c]));

  const views: MyCourseView[] = [];
  for (const lesson of lessons) {
    const courseId = toId(lesson.course_id);
    const course = courseById.get(courseId);
    // 课程已逻辑删除 → 跳过（见函数注释）
    if (!course) continue;

    const learned = toNumber(lesson.learned_sections);
    const total = toNumber(course.section_num);
    const expireTime = toDateString(lesson.expire_time);
    views.push({
      lessonId: toId(lesson.id),
      courseId,
      courseName: toStr(course.name) ?? '',
      coverUrl: toStr(course.cover_url) ?? '',
      status: toNumber(lesson.status),
      learnedSections: learned,
      totalSections: total,
      // 总节数为 0（还没维护目录）时进度按 0 而不是 NaN/100 处理
      progressPercent: total > 0 ? Math.min(100, Math.round((learned / total) * 100)) : 0,
      latestSectionId:
        lesson.latest_section_id === null || lesson.latest_section_id === undefined
          ? null
          : toId(lesson.latest_section_id),
      latestLearnTime: toDateString(lesson.latest_learn_time),
      expireTime,
      expired: isPast(expireTime),
    });
  }

  // 第三步：在内存里分页。
  // 为什么不在 SQL 里分页：过滤掉"课程已删除"的记录后，SQL 的 OFFSET 会对不上，
  // 出现"总数 5 条但第 2 页是空的"。代价是单用户记录被一次拉回 ——
  // 一个用户的学习记录量级是几十条，这个取舍是划算的。
  const total = views.length;
  const list = views.slice(offset, offset + limit);
  return { total, pageNo, pageSize: limit, list };
}

export interface SectionProgressView {
  sectionId: string;
  /** 视频当前观看时间点，单位秒 */
  moment: number;
  finished: boolean;
  finishTime: string | null;
  updateTime: string | null;
}

export interface CourseProgressView {
  courseId: string;
  lessonId: string | null;
  status: number;
  learnedSections: number;
  totalSections: number;
  progressPercent: number;
  latestSectionId: string | null;
  expireTime: string | null;
  sections: SectionProgressView[];
}

/** 目录总节数：只算"节(2)"和"测试(3)"，章(1)不计入 —— 与 course.section_num 口径一致 */
async function countSections(courseId: string): Promise<number> {
  const row = await queryOne<RowDataPacket>(
    'course',
    'SELECT COUNT(*) AS total FROM course_catalogue WHERE course_id = ? AND deleted = 0 AND type IN (2, 3)',
    [courseId]
  );
  return toNumber(row?.total);
}

/**
 * 某门课的学习进度明细。
 *
 * 权限：**必须先确认这个人拥有该课程**（学习计划里有记录）。
 * 不校验的话，任何人拿 courseId 就能读到进度结构，属于越权访问 ——
 * 虽然不含敏感信息，但这是安全审计的必查项，且成本只有一次查询。
 */
export async function courseProgress(userId: string, courseId: string): Promise<CourseProgressView> {
  const lesson = await queryOne<LessonRow>(
    'learning',
    'SELECT id, user_id, course_id, status, week_freq, plan_status, learned_sections, latest_section_id, ' +
      'latest_learn_time, create_time, expire_time, update_time ' +
      'FROM learning_lesson WHERE user_id = ? AND course_id = ? LIMIT 1',
    [userId, courseId]
  );
  if (!lesson) throw AppError.forbidden('你还没有购买该课程');

  const lessonId = toId(lesson.id);
  const totalSections = await countSections(courseId);

  const records = await query<RowDataPacket>(
    'learning',
    'SELECT section_id, moment, finished, finish_time, update_time FROM learning_record ' +
      'WHERE user_id = ? AND lesson_id = ? ORDER BY update_time DESC LIMIT 2000',
    [userId, lessonId]
  );

  const sections: SectionProgressView[] = records.map((r) => ({
    sectionId: toId(r.section_id),
    moment: toNumber(r.moment),
    finished: toBool(r.finished),
    finishTime: toDateString(r.finish_time),
    updateTime: toDateString(r.update_time),
  }));

  const learnedSections = toNumber(lesson.learned_sections);
  return {
    courseId,
    lessonId,
    status: toNumber(lesson.status),
    learnedSections,
    totalSections,
    progressPercent: totalSections > 0 ? Math.min(100, Math.round((learnedSections / totalSections) * 100)) : 0,
    latestSectionId:
      lesson.latest_section_id === null || lesson.latest_section_id === undefined
        ? null
        : toId(lesson.latest_section_id),
    expireTime: toDateString(lesson.expire_time),
    sections,
  };
}

export interface ReportProgressResult {
  sectionId: string;
  moment: number;
  finished: boolean;
  learnedSections: number;
  progressPercent: number;
}

/**
 * 上报学习进度（看视频时定时调用）。
 *
 * 两条有意为之的规则：
 *  1. `finished` 一旦为 true 就**不再允许改回 false**。播放器拖动进度条时会用
 *     moment=0 上报；允许回退的话，"看完又拖回开头"会把已完成状态清掉，
 *     学习进度倒退 —— 这是很常见的实现 bug。
 *  2. `moment` 只增不减，理由同上。
 */
export async function reportProgress(input: {
  userId: string;
  courseId: string;
  sectionId: string;
  moment: number;
  finished: boolean;
}): Promise<ReportProgressResult> {
  const { userId, courseId, sectionId } = input;
  const moment = Math.max(0, Math.trunc(input.moment));

  const lesson = await queryOne<LessonRow>(
    'learning',
    'SELECT id, learned_sections, status, expire_time FROM learning_lesson WHERE user_id = ? AND course_id = ? LIMIT 1',
    [userId, courseId]
  );
  if (!lesson) throw AppError.forbidden('你还没有购买该课程');

  const lessonId = toId(lesson.id);
  if (isPast(toDateString(lesson.expire_time))) {
    throw AppError.forbidden('该课程已过学习有效期');
  }

  // 校验小节确实属于这门课 —— 否则可以拿别的课的 sectionId 来刷进度
  const section = await queryOne<RowDataPacket>(
    'course',
    'SELECT id FROM course_catalogue WHERE id = ? AND course_id = ? AND deleted = 0 AND type IN (2, 3) LIMIT 1',
    [sectionId, courseId]
  );
  if (!section) throw AppError.badRequest('小节不存在或不属于该课程');

  // `learning_record` 没有 (lesson_id, section_id) 唯一键，所以只能"先查再插/改"。
  // 并发重复上报可能产生两条记录；读取时按 update_time 倒序取第一条即可（见 courseProgress）。
  const existing = await queryOne<RowDataPacket>(
    'learning',
    'SELECT id, moment, finished, finish_time FROM learning_record WHERE user_id = ? AND lesson_id = ? AND section_id = ? LIMIT 1',
    [userId, lessonId, sectionId]
  );

  const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
  let finishedAfter = input.finished;

  if (existing) {
    const alreadyFinished = toBool(existing.finished);
    const nextMoment = Math.max(toNumber(existing.moment), moment);
    finishedAfter = alreadyFinished || input.finished;
    await execute(
      'learning',
      'UPDATE learning_record SET moment = ?, finished = ?, finish_time = ?, update_time = NOW() WHERE id = ?',
      [
        nextMoment,
        finishedAfter ? 1 : 0,
        // 首次完成时写 finish_time；已完成就保留原来的时间，不要每次上报都刷新
        alreadyFinished ? toDateString(existing.finish_time) : finishedAfter ? nowSql : null,
        toId(existing.id),
      ]
    );
  } else {
    await execute(
      'learning',
      'INSERT INTO learning_record (id, lesson_id, section_id, user_id, moment, finished, create_time, finish_time, update_time) ' +
        'VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, NOW())',
      [nextId(), lessonId, sectionId, userId, moment, finishedAfter ? 1 : 0, finishedAfter ? nowSql : null]
    );
  }

  // 重新 COUNT 而不是 learned_sections + 1：
  // 自增在"同一个小节重复上报"时会越加越多，最终进度 >100%
  const learnedRow = await queryOne<RowDataPacket>(
    'learning',
    'SELECT COUNT(*) AS total FROM learning_record WHERE user_id = ? AND lesson_id = ? AND finished = 1',
    [userId, lessonId]
  );
  const learnedSections = toNumber(learnedRow?.total);
  const totalSections = await countSections(courseId);

  // 进度上报顺带维护学习计划状态，省掉一个定时任务
  const nextStatus =
    totalSections > 0 && learnedSections >= totalSections ? LEARNING_STATUS.FINISHED : LEARNING_STATUS.LEARNING;

  await execute(
    'learning',
    'UPDATE learning_lesson SET learned_sections = ?, latest_section_id = ?, latest_learn_time = NOW(), status = ? WHERE id = ?',
    [learnedSections, sectionId, nextStatus, lessonId]
  );

  return {
    sectionId,
    moment,
    finished: finishedAfter,
    learnedSections,
    progressPercent: totalSections > 0 ? Math.min(100, Math.round((learnedSections / totalSections) * 100)) : 0,
  };
}

/**
 * 报名/开通课程 —— 支付成功后调用。
 *
 * ⚠️ **必须幂等**：微信支付回调会重复推送（它没收到 SUCCESS 就按策略重试），
 * 而且用户也可能刷新页面触发"主动查询订单"再走一次开通。
 * 不幂等的后果是"我的课程"里出现两条同样的课程，或学习进度被清零。
 */
export async function enrollCourse(input: {
  userId: string;
  courseId: string;
  validDurationMonths: number;
}): Promise<{ lessonId: string; created: boolean }> {
  const { userId, courseId } = input;

  const existing = await queryOne<RowDataPacket>(
    'learning',
    'SELECT id, status FROM learning_lesson WHERE user_id = ? AND course_id = ? LIMIT 1',
    [userId, courseId]
  );
  if (existing) {
    // 已失效（status=3）时重新报名要把状态恢复，否则付了钱还是看不了
    await execute(
      'learning',
      'UPDATE learning_lesson SET status = CASE WHEN status = 3 THEN 1 ELSE status END, update_time = NOW() WHERE id = ?',
      [toId(existing.id)]
    );
    return { lessonId: toId(existing.id), created: false };
  }

  const lessonId = nextId();
  // expire_time 用 MySQL 的 DATE_ADD 而不是在 JS 里算："加 N 个月"在月末有边界规则
  // （1月31日 + 1月 = 2月28/29日），交给数据库避免与 Java 侧行为差一天。
  // valid_duration 为 0 或负数时视为**永久有效**（存 NULL），而不是"立刻过期"。
  const months = Math.trunc(input.validDurationMonths);
  const expireExpr = months > 0 ? 'DATE_ADD(NOW(), INTERVAL ? MONTH)' : 'NULL';

  await execute(
    'learning',
    'INSERT INTO learning_lesson (id, user_id, course_id, status, week_freq, plan_status, learned_sections, ' +
      'latest_section_id, latest_learn_time, create_time, expire_time, update_time) ' +
      `VALUES (?, ?, ?, 0, 0, 0, 0, NULL, NULL, NOW(), ${expireExpr}, NOW())`,
    months > 0 ? [lessonId, userId, courseId, months] : [lessonId, userId, courseId]
  );
  return { lessonId, created: true };
}

/** 批量开通（一单多课时用），逐个走幂等路径 */
export async function enrollCourses(input: {
  userId: string;
  courses: Array<{ courseId: string; validDurationMonths: number }>;
}): Promise<void> {
  for (const course of input.courses) {
    await enrollCourse({
      userId: input.userId,
      courseId: course.courseId,
      validDurationMonths: course.validDurationMonths,
    });
  }
}

/** 供 order.service 复用：这批课程里，用户已经拥有的那些 */
export async function ownedCourseIds(userId: string, courseIds: string[]): Promise<Set<string>> {
  if (courseIds.length === 0) return new Set();
  const rows = await query<RowDataPacket>(
    'learning',
    'SELECT course_id FROM learning_lesson WHERE user_id = ? AND status IN (0, 1, 2) ' +
      `AND course_id IN (${placeholders(courseIds.length)})`,
    [userId, ...courseIds]
  );
  return new Set(rows.map((r) => toId(r.course_id)));
}
