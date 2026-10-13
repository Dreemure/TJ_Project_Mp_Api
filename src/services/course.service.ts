/**
 * 课程：列表 / 详情 / 章节目录 / 分类。
 *
 * ── 三条从 schema.sql 核实出来的、写 SQL 时必须遵守的约定 ──
 * 1. **`course` 有逻辑删除**：每条 SQL 都要带 `deleted = 0`。
 *    （`category` / `course_catalogue` 同样有；但 `learning_lesson`、
 *     `learning_record`、`order_detail`、`user`、`user_detail` **没有**这一列 ——
 *     给它们加 `deleted = 0` 会直接报 ER_BAD_FIELD_ERROR。
 *     这个项目里"哪些表有逻辑删除"是不统一的，只能逐表确认。）
 * 2. **`price` 单位是分**，整数。绝不在服务端做浮点运算；
 *    展示用的小数串由 {@link formatPrice} 用字符串拼接生成。
 * 3. **上架课程是 `status = 2`**（1:待上架 2:已上架 3:下架 4:已完结）。
 *    小程序只应该看到 2。
 *
 * ⚠️ `course.media_duration` 是 `int(10) unsigned zerofill`，MySQL 会把它按
 * **补零字符串**返回（`"0000002904"`）。所有数值列一律过 `toNumber()`，
 * 不要直接参与算术。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { env } from '../config/env.js';
import { type SqlParam, paging, placeholders, query, queryOne } from '../db/mysql.js';
import { toDateString, toId, toNumber, toStr } from '../utils/cast.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

/** 只 SELECT 需要的列：不返回 template_url / creater / updater 这类内部字段 */
const COURSE_COLUMNS =
  'id, name, course_type, cover_url, first_cate_id, second_cate_id, third_cate_id, free, price, ' +
  'status, section_num, score, media_duration, valid_duration, purchase_start_time, purchase_end_time, ' +
  'publish_time, create_time, update_time';

export interface CourseRow extends RowDataPacket {
  id: unknown;
  name: unknown;
  course_type: unknown;
  cover_url: unknown;
  first_cate_id: unknown;
  second_cate_id: unknown;
  third_cate_id: unknown;
  free: unknown;
  price: unknown;
  status: unknown;
  section_num: unknown;
  score: unknown;
  media_duration: unknown;
  valid_duration: unknown;
  purchase_start_time: unknown;
  purchase_end_time: unknown;
  publish_time: unknown;
  create_time: unknown;
  update_time: unknown;
}

export interface CourseView {
  id: string;
  name: string;
  /** 1-直播课，2-录播课 */
  courseType: number;
  coverUrl: string;
  firstCateId: string;
  secondCateId: string;
  thirdCateId: string;
  /** 0-付费，1-免费 */
  free: number;
  /** 单位：**分** */
  price: number;
  /** 展示用金额串，如 "199.00"。服务端算好，避免前端浮点误差 */
  priceText: string;
  status: number;
  sectionNum: number;
  /** 课程评价得分，45 代表 4.5 星 */
  score: number;
  /** 星级展示值，如 4.5 */
  scoreText: number;
  mediaDuration: number;
  validDuration: number;
  purchaseStartTime: string | null;
  purchaseEndTime: string | null;
  publishTime: string | null;
}

/**
 * 分 → 展示用金额串。
 *
 * 为什么不 `(price / 100).toFixed(2)`：除法会引入二进制浮点误差，
 * `1999 / 100 = 19.99` 在某些值上会得到 `19.989999999999998`。
 * 用整数除法 + 取余拼字符串是精确的。
 */
export function formatPrice(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.trunc(cents) : 0;
  const negative = safe < 0;
  const abs = Math.abs(safe);
  const yuan = Math.floor(abs / 100);
  const fen = abs % 100;
  return `${negative ? '-' : ''}${yuan}.${String(fen).padStart(2, '0')}`;
}

export function toCourseView(row: CourseRow): CourseView {
  const score = toNumber(row.score);
  return {
    id: toId(row.id),
    name: toStr(row.name) ?? '',
    courseType: toNumber(row.course_type),
    coverUrl: toStr(row.cover_url) ?? '',
    firstCateId: toId(row.first_cate_id),
    secondCateId: toId(row.second_cate_id),
    thirdCateId: toId(row.third_cate_id),
    free: toNumber(row.free),
    price: toNumber(row.price),
    priceText: formatPrice(toNumber(row.price)),
    status: toNumber(row.status),
    sectionNum: toNumber(row.section_num),
    score,
    // schema 注释：45 代表 4.5 星。这里换算成人类可读的星级，前端直接用
    scoreText: Math.round(score) / 10,
    mediaDuration: toNumber(row.media_duration),
    validDuration: toNumber(row.valid_duration),
    purchaseStartTime: toDateString(row.purchase_start_time),
    purchaseEndTime: toDateString(row.purchase_end_time),
    publishTime: toDateString(row.publish_time),
  };
}

/**
 * 排序白名单。
 *
 * ⚠️ **必须是白名单映射，不能把前端传的字符串拼进 ORDER BY**。
 * `ORDER BY` 后面无法用占位符参数化，所以这是最容易出现注入的地方；
 * 映射表让"前端传什么都只有这几种可能"成为结构性保证。
 */
const SORT_MAP: Record<string, string> = {
  default: 'publish_time DESC, id DESC',
  new: 'publish_time DESC, id DESC',
  hot: 'score DESC, id DESC',
  score: 'score DESC, id DESC',
  price_asc: 'price ASC, id DESC',
  price_desc: 'price DESC, id DESC',
  section: 'section_num DESC, id DESC',
};

export function resolveSort(sort: string | undefined): string {
  const key = (sort ?? 'default').trim();
  const resolved = SORT_MAP[key];
  if (!resolved) {
    // 明确报错而不是静默回退到默认排序：静默回退会让前端以为排序生效了
    throw AppError.badRequest(`不支持的排序方式 "${key}"，可选：${Object.keys(SORT_MAP).join(' / ')}`);
  }
  return resolved;
}

/**
 * 把一级/二级/三级分类 id 翻译成对应的列名。
 *
 * `course` 表把三级分类拆成了三列（first_cate_id / second_cate_id / third_cate_id），
 * 所以按分类筛选要**先知道这个 id 是哪一级**，才能选对列。
 * 直接写 `(first_cate_id = ? OR second_cate_id = ? OR third_cate_id = ?)` 虽然也能出结果，
 * 但三个 OR 会让索引失效（对 `course` 这种规模影响还小，属于将来的隐患）。
 */
async function resolveCategoryColumn(categoryId: string): Promise<{ column: string; id: string }> {
  const row = await queryOne<RowDataPacket>(
    'course',
    'SELECT id, level, status FROM category WHERE id = ? AND deleted = 0 LIMIT 1',
    [categoryId]
  );
  if (!row) throw AppError.notFound('课程分类不存在');
  if (toNumber(row.status) !== 1) throw AppError.notFound('该课程分类已禁用');

  const level = toNumber(row.level);
  const columns = ['first_cate_id', 'second_cate_id', 'third_cate_id'];
  const column = columns[level - 1];
  if (!column) throw AppError.internal(`课程分类 ${categoryId} 的级别 ${level} 非法（应为 1~3）`);
  return { column, id: toId(row.id) };
}

export interface CourseListQuery {
  categoryId?: string;
  courseType?: number;
  free?: number;
  sort?: string;
  pageNo?: number;
  pageSize?: number;
  /** 仅搜索接口使用：按课程名模糊匹配 */
  keyword?: string;
  /** 仅"我的课程"等场景使用：限定课程 id 集合 */
  courseIds?: string[];
}

/**
 * 构造课程列表的 WHERE 片段与参数。
 *
 * 抽出来是因为列表接口和计数接口**必须用完全相同的条件**，
 * 分开手写两份迟早会出现"总数 20 条但列表有 23 条"这种不一致。
 */
async function buildCourseFilter(input: CourseListQuery): Promise<{ where: string; params: SqlParam[] }> {
  const clauses: string[] = ['deleted = 0', 'status = 2'];
  const params: SqlParam[] = [];

  if (input.categoryId !== undefined && input.categoryId !== '') {
    const { column, id } = await resolveCategoryColumn(input.categoryId);
    clauses.push(`${column} = ?`);
    params.push(id);
  }
  if (input.courseType !== undefined) {
    if (![1, 2].includes(input.courseType)) throw AppError.badRequest('courseType 只能是 1(直播) 或 2(录播)');
    clauses.push('course_type = ?');
    params.push(input.courseType);
  }
  if (input.free !== undefined) {
    if (![0, 1].includes(input.free)) throw AppError.badRequest('free 只能是 0(付费) 或 1(免费)');
    clauses.push('free = ?');
    params.push(input.free);
  }
  if (input.keyword !== undefined && input.keyword !== '') {
    // ⚠️ 两个坑：
    //   1. 不能写 `LIKE '%?%'` —— 占位符被引号包住就不是占位符了，会被当成字面量 '%?%'，
    //      结果是"搜什么都搜不到"且不报错。正确写法是 `LIKE CONCAT('%', ?, '%')`。
    //   2. 用户输入里的 `%` 和 `_` 是 LIKE 通配符，必须转义成字面量，
    //      否则搜 `%` 会返回全表（既是性能问题也被当成信息泄露）。
    clauses.push("name LIKE CONCAT('%', ?, '%') ESCAPE '\\\\'");
    params.push(escapeLike(input.keyword));
  }
  if (input.courseIds && input.courseIds.length > 0) {
    clauses.push(`id IN (${placeholders(input.courseIds.length)})`);
    params.push(...input.courseIds);
  }

  return { where: clauses.join(' AND '), params };
}

/**
 * 转义 LIKE 的通配符。
 * 顺序很重要：**先转义反斜杠本身**，否则后面插入的反斜杠又会被再转义一次。
 */
export function escapeLike(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export interface CourseListResult {
  total: number;
  pageNo: number;
  pageSize: number;
  list: CourseView[];
}

export async function listCourses(input: CourseListQuery): Promise<CourseListResult> {
  const pageNo = input.pageNo ?? 1;
  const pageSize = input.pageSize ?? env.business.pageSizeDefault;
  const { limit, offset } = paging(pageNo, pageSize);
  const { where, params } = await buildCourseFilter(input);

  // 先查总数（COUNT 走覆盖索引，比把全部行拉回来再数便宜得多）
  const countRow = await queryOne<RowDataPacket>('course', `SELECT COUNT(*) AS total FROM course WHERE ${where}`, params);
  const total = toNumber(countRow?.total);

  if (total === 0) {
    return { total: 0, pageNo, pageSize: limit, list: [] };
  }

  const orderBy = resolveSort(input.sort);
  const rows = await query<CourseRow>(
    'course',
    `SELECT ${COURSE_COLUMNS} FROM course WHERE ${where} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`,
    params
  );

  return { total, pageNo, pageSize: limit, list: rows.map(toCourseView) };
}

/** 首页"精品/新课/免费"推荐：复用列表查询，只是固定住筛选条件 */
export async function recommendCourses(kind: 'best' | 'new' | 'free', limit = 6): Promise<CourseView[]> {
  const safeLimit = Math.min(Math.max(1, limit), 20);
  const sort = kind === 'best' ? 'score' : 'new';
  const where = kind === 'free' ? 'deleted = 0 AND status = 2 AND free = 1' : 'deleted = 0 AND status = 2';
  const rows = await query<CourseRow>(
    'course',
    `SELECT ${COURSE_COLUMNS} FROM course WHERE ${where} ORDER BY ${resolveSort(sort)} LIMIT ${safeLimit}`
  );
  return rows.map(toCourseView);
}

export interface TeacherView {
  id: string;
  name: string;
  icon: string | null;
  intro: string | null;
}

export interface CatalogueNode {
  id: string;
  name: string;
  /** 1-章，2-节，3-测试 */
  type: number;
  parentId: string;
  mediaId: string;
  videoId: string | null;
  videoName: string;
  /** 秒 */
  mediaDuration: number;
  /** 是否支持试看 */
  trailer: boolean;
  playBack: boolean;
  livingStartTime: string | null;
  livingEndTime: string | null;
  children: CatalogueNode[];
}

export interface CourseDetailView extends CourseView {
  categories: { first: string | null; second: string | null; third: string | null };
  teachers: TeacherView[];
  catalogues: CatalogueNode[];
  /** 当前用户是否已拥有该课程（未登录时为 false） */
  purchased: boolean;
}

/**
 * 课程详情。
 *
 * 注意这里**没有**按 `purchase_end_time` 过滤：schema 里的种子数据
 * purchase_end_time 大多在 2023 年，按"还能买"过滤会让本地开发看到空列表。
 * 是否可购买交给前端根据返回的 purchaseEndTime 判断，
 * 真正下单时由 order.service 再校验一次（服务端才是权威）。
 */
export async function getCourseDetail(courseId: string, userId?: string): Promise<CourseDetailView> {
  const row = await queryOne<CourseRow>(
    'course',
    `SELECT ${COURSE_COLUMNS} FROM course WHERE id = ? AND deleted = 0 LIMIT 1`,
    [courseId]
  );
  if (!row) throw AppError.notFound('课程不存在或已下架');
  if (toNumber(row.status) !== 2) {
    // 下架/待上架课程对小程序端应表现为"不存在"，而不是暴露它的状态
    throw AppError.notFound('课程已下架');
  }

  const base = toCourseView(row);
  const [categories, teachers, catalogues, purchased] = await Promise.all([
    loadCategoryNames(base),
    loadTeachers(courseId),
    loadCatalogues(courseId),
    userId ? hasPurchased(userId, courseId) : Promise.resolve(false),
  ]);

  return { ...base, categories, teachers, catalogues, purchased };
}

async function loadCategoryNames(course: CourseView): Promise<{ first: string | null; second: string | null; third: string | null }> {
  const ids = [course.firstCateId, course.secondCateId, course.thirdCateId].filter((id) => id !== '' && id !== '0');
  if (ids.length === 0) return { first: null, second: null, third: null };

  const rows = await query<RowDataPacket>(
    'course',
    `SELECT id, name FROM category WHERE id IN (${placeholders(ids.length)}) AND deleted = 0`,
    ids
  );
  const nameById = new Map(rows.map((r) => [toId(r.id), toStr(r.name) ?? '']));
  return {
    first: nameById.get(course.firstCateId) ?? null,
    second: nameById.get(course.secondCateId) ?? null,
    third: nameById.get(course.thirdCateId) ?? null,
  };
}

/**
 * 讲师信息。
 *
 * `course_teacher.teacher_id` 指向的是 `tj_user.user.id`（type=3 的老师），
 * 姓名/头像在 `tj_user.user_detail`。
 *
 * ⚠️ 这里**刻意分两次查询**而不是写跨库 JOIN（`tj_user.user_detail`）：
 * 跨库 JOIN 隐含"两个库在同一个 MySQL 实例且账号有跨库权限"这个前提，
 * 一旦部署把库拆到不同实例（或用了只授权单库的账号）就会整体报错。
 * 两次查询多一个往返，换来的是部署形态无关。`user_detail` **没有 deleted 列**。
 */
async function loadTeachers(courseId: string): Promise<TeacherView[]> {
  const relations = await query<RowDataPacket>(
    'course',
    'SELECT teacher_id, c_index FROM course_teacher WHERE course_id = ? AND deleted = 0 AND is_show = 1 ORDER BY c_index ASC, id ASC',
    [courseId]
  );
  if (relations.length === 0) return [];

  const teacherIds = relations.map((r) => toId(r.teacher_id)).filter((id) => id !== '' && id !== '0');
  if (teacherIds.length === 0) return [];

  let details: RowDataPacket[] = [];
  try {
    details = await query<RowDataPacket>(
      'user',
      `SELECT id, name, icon, intro FROM user_detail WHERE id IN (${placeholders(teacherIds.length)})`,
      teacherIds
    );
  } catch (e) {
    // 老师信息是**可选装饰**：拿不到不应该让整个课程详情 404/500。
    // 记 warn 后返回空数组，前端按"暂无讲师信息"展示。
    logger.warn('读取讲师信息失败，课程详情将不含讲师', { courseId, err: e });
    return [];
  }

  const detailById = new Map(details.map((d) => [toId(d.id), d]));
  return teacherIds.map((id) => {
    const detail = detailById.get(id);
    return {
      id,
      name: toStr(detail?.name) ?? '讲师',
      icon: toStr(detail?.icon),
      intro: toStr(detail?.intro),
    };
  });
}

export interface CatalogueRow extends RowDataPacket {
  id: unknown;
  name: unknown;
  type: unknown;
  parent_catalogue_id: unknown;
  media_id: unknown;
  video_id: unknown;
  video_name: unknown;
  media_duration: unknown;
  trailer: unknown;
  play_back: unknown;
  living_start_time: unknown;
  living_end_time: unknown;
  c_index: unknown;
}

/**
 * 章节目录，组装成两级树。
 *
 * 数据结构约定（来自 schema 注释）：
 *   type = 1 是章（`parent_catalogue_id = 0`），
 *   type = 2 是小节、3 是测试（`parent_catalogue_id` 指向所属章）。
 *
 * 孤儿节点（小节的 parent 不在结果里，例如章被单独下架了）**不能丢**：
 * 丢掉会让用户看到"章下面少了几节"却不知道为什么。这里挂到一个合成的
 * "未分章"下，保证节数与 `course.section_num` 对得上，便于发现数据问题。
 */
export async function loadCatalogues(courseId: string): Promise<CatalogueNode[]> {
  const rows = await query<CatalogueRow>(
    'course',
    'SELECT id, name, type, parent_catalogue_id, media_id, video_id, video_name, media_duration, ' +
      'trailer, play_back, living_start_time, living_end_time, c_index ' +
      'FROM course_catalogue WHERE course_id = ? AND deleted = 0 ORDER BY c_index ASC, id ASC',
    [courseId]
  );

  const toNode = (row: CatalogueRow): CatalogueNode => ({
    id: toId(row.id),
    name: toStr(row.name) ?? '',
    type: toNumber(row.type),
    parentId: toId(row.parent_catalogue_id),
    mediaId: toId(row.media_id),
    videoId: row.video_id === null || row.video_id === undefined ? null : toId(row.video_id),
    videoName: toStr(row.video_name) ?? '',
    mediaDuration: toNumber(row.media_duration),
    trailer: toNumber(row.trailer) === 1,
    playBack: toNumber(row.play_back) === 1,
    livingStartTime: toDateString(row.living_start_time),
    livingEndTime: toDateString(row.living_end_time),
    children: [],
  });

  const chapters = new Map<string, CatalogueNode>();
  const orphans: CatalogueNode[] = [];

  for (const row of rows) {
    const node = toNode(row);
    if (node.type === 1) {
      chapters.set(node.id, node);
    }
  }
  for (const row of rows) {
    const node = toNode(row);
    if (node.type === 1) continue;
    const parent = chapters.get(node.parentId);
    if (parent) parent.children.push(node);
    else orphans.push(node);
  }

  const result = [...chapters.values()];
  if (orphans.length > 0) {
    logger.warn('课程存在游离的小节（所属章缺失或已删除）', { courseId, count: orphans.length });
    result.push({
      id: '0',
      name: '未分章',
      type: 1,
      parentId: '0',
      mediaId: '0',
      videoId: null,
      videoName: '',
      mediaDuration: 0,
      trailer: false,
      playBack: false,
      livingStartTime: null,
      livingEndTime: null,
      children: orphans,
    });
  }
  return result;
}

/**
 * 用户是否已拥有该课程。
 * ⚠️ `learning_lesson` **没有 deleted 列**，不要加。
 * status：0-未学习 1-学习中 2-已学完 3-已失效。已失效不算拥有。
 */
export async function hasPurchased(userId: string, courseId: string): Promise<boolean> {
  const row = await queryOne<RowDataPacket>(
    'learning',
    'SELECT id FROM learning_lesson WHERE user_id = ? AND course_id = ? AND status IN (0, 1, 2) LIMIT 1',
    [userId, courseId]
  );
  return row !== null;
}

// ==================== 分类 ====================

export interface CategoryRow extends RowDataPacket {
  id: unknown;
  name: unknown;
  parent_id: unknown;
  level: unknown;
  priority: unknown;
  status: unknown;
}

export interface CategoryView {
  id: string;
  name: string;
  parentId: string;
  level: number;
  priority: number;
  children?: CategoryView[];
}

function toCategoryView(row: CategoryRow): CategoryView {
  return {
    id: toId(row.id),
    name: toStr(row.name) ?? '',
    parentId: toId(row.parent_id),
    level: toNumber(row.level),
    priority: toNumber(row.priority),
  };
}

/** 扁平分类列表。`parentId` 不传则返回全部启用分类（小程序做级联选择器常用） */
export async function listCategories(parentId?: string, level?: number): Promise<CategoryView[]> {
  const clauses = ['deleted = 0', 'status = 1'];
  const params: SqlParam[] = [];
  if (parentId !== undefined && parentId !== '') {
    clauses.push('parent_id = ?');
    params.push(parentId);
  }
  if (level !== undefined) {
    if (![1, 2, 3].includes(level)) throw AppError.badRequest('level 只能是 1/2/3');
    clauses.push('level = ?');
    params.push(level);
  }
  const rows = await query<CategoryRow>(
    'course',
    `SELECT id, name, parent_id, level, priority, status FROM category WHERE ${clauses.join(' AND ')} ` +
      // priority 数字越小优先级越高（schema 注释），再按 id 保证顺序稳定
      'ORDER BY level ASC, priority ASC, id ASC',
    params
  );
  return rows.map(toCategoryView);
}

/**
 * 分类树。
 *
 * ⚠️ 一次把最多 3 层全查出来在内存里组装，而不是按层递归查库：
 * 分类总量是几百条（schema 里 category 的 AUTO_INCREMENT 到 3656，
 * 其中大部分是历史/禁用数据），一次全取比 3 次往返更快也更不容易出 N+1。
 * 真到了上万条再考虑按需加载。
 */
export async function categoryTree(): Promise<CategoryView[]> {
  const rows = await query<CategoryRow>(
    'course',
    'SELECT id, name, parent_id, level, priority, status FROM category ' +
      'WHERE deleted = 0 AND status = 1 ORDER BY level ASC, priority ASC, id ASC'
  );

  const nodes = new Map<string, CategoryView>();
  for (const row of rows) {
    const view = toCategoryView(row);
    view.children = [];
    nodes.set(view.id, view);
  }

  const roots: CategoryView[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId === '0' ? undefined : nodes.get(node.parentId);
    if (parent && parent.id !== node.id) {
      parent.children!.push(node);
    } else {
      // parent 不存在（父分类被禁用/删除）时把它当根，避免整枝分类消失
      roots.push(node);
    }
  }
  return roots;
}
