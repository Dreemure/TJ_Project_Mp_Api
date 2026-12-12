/**
 * 小程序首页与课程概览聚合 BFF。
 *
 * 各上游并行拉取，单次调用 3s 超时；单个区块失败不影响其余区块，
 * 失败区块名放进 degraded，全部区块失败才返回 503。
 */
import { env } from '../config/env.js';
import { gatewayRequest } from '../services/gateway.service.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import type { CategoryView } from './course.js';

const AGGREGATE_TIMEOUT_MS = 3_000;
const HOME_RECOMMEND_LIMIT = 6;
/** Java 课表分页的最大 pageSize，也是 myLearning 统计的覆盖上限。 */
const LEARNING_PAGE_SIZE = 50;

interface JavaPage<T> {
  total?: string | number;
  list?: T[];
}

interface JavaCategory {
  id?: string | number;
  name?: string;
  parentId?: string | number;
  level?: string | number;
  priority?: string | number;
}

interface JavaSearchCourse {
  id?: string | number;
  name?: string;
  coverUrl?: string;
  price?: string | number;
  teacher?: string | null;
  sections?: string | number;
}

interface JavaLesson {
  status?: string | number;
}

interface JavaFullCourse {
  id?: string | number;
  name?: string;
  coverUrl?: string;
  price?: string | number;
  sectionNum?: string | number;
  validDuration?: string | number;
}

interface JavaChapter {
  id?: string | number;
  sections?: Array<{ id?: string | number }>;
}

interface JavaCourseCatalogues {
  sections?: string | number;
  chapters?: JavaChapter[];
}

interface JavaCourseTeacher {
  id?: string | number;
  name?: string;
  job?: string | null;
  icon?: string | null;
}

/** 首页可独立降级的区块。 */
export type HomeSection = 'categories' | 'recommended' | 'myLearning';

/** 课程概览可独立降级的区块。 */
export type CourseOverviewSection = 'catalogues' | 'teachers';

export interface HomeCourseView {
  id: string;
  name: string;
  coverUrl: string;
  price: number;
  priceText: string;
  /** 1-免费，0-付费，与 CourseCardView 保持一致。 */
  free: number;
  teacherNames: string[];
  sectionNum: number;
}

export interface MyLearningSummary {
  totalCourses: number;
  learning: number;
  finished: number;
  /** true 表示统计只覆盖前 50 门课（Java 课表分页不支持按状态过滤）。 */
  partial: boolean;
}

export interface HomeView {
  categories: CategoryView[];
  recommended: HomeCourseView[];
  myLearning: MyLearningSummary | null;
  degraded: HomeSection[];
}

export interface CourseTeacherView {
  id: string;
  name: string;
  job: string | null;
  icon: string | null;
}

export interface CourseOverviewView {
  id: string;
  name: string;
  coverUrl: string;
  price: number;
  priceText: string;
  free: number;
  /** 目录接口失败时为 null。 */
  chapterCount: number | null;
  sectionCount: number;
  teachers: CourseTeacherView[];
  validMonths: number | null;
  degraded: CourseOverviewSection[];
}

function toId(value: unknown): string {
  return value === null || value === undefined || value === '' ? '' : String(value);
}

function toNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function formatPrice(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.trunc(cents) : 0;
  const negative = safe < 0;
  const abs = Math.abs(safe);
  return `${negative ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function gatewayUserId(userId?: string | null): string {
  return userId && /^\d+$/.test(userId) ? userId : env.gateway.anonymousUserId;
}

function stripHighlight(value: string | undefined): string {
  return (value ?? '').replace(/<\/?em>/gi, '');
}

function splitTeacherNames(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(/[,，、]/)
    .map((name) => name.trim())
    // 教师服务降级时 Java 会把 teacher 回落成教师 id，纯数字不作为姓名展示
    .filter((name) => name.length > 0 && !/^\d+$/.test(name));
}

function buildCategoryTree(flat: CategoryView[]): CategoryView[] {
  const byId = new Map(flat.map((item) => [item.id, { ...item, children: [] as CategoryView[] }]));
  const roots: CategoryView[] = [];
  for (const node of byId.values()) {
    const parent = node.parentId === '0' ? undefined : byId.get(node.parentId);
    if (parent && parent.id !== node.id) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

function mapHomeCourse(course: JavaSearchCourse): HomeCourseView {
  const price = toNumber(course.price);
  return {
    id: toId(course.id),
    name: stripHighlight(course.name),
    coverUrl: course.coverUrl ?? '',
    price,
    priceText: formatPrice(price),
    free: price === 0 ? 1 : 0,
    teacherNames: splitTeacherNames(course.teacher),
    sectionNum: toNumber(course.sections),
  };
}

function noteDegraded(section: HomeSection | CourseOverviewSection, reason: unknown): void {
  logger.warn('聚合接口部分依赖失败，已降级返回', { section, err: reason });
}

async function loadHomeCategories(): Promise<CategoryView[]> {
  const rows = await gatewayRequest<JavaCategory[]>('/course/v2/categorys/getAllOfOneLevel', {
    userId: env.gateway.anonymousUserId,
    timeoutMs: AGGREGATE_TIMEOUT_MS,
  });
  return buildCategoryTree(
    (rows ?? [])
      .filter((item) => item && item.id !== undefined && item.id !== null)
      .map((item) => ({
        id: toId(item.id),
        name: item.name ?? '',
        parentId: toId(item.parentId ?? '0'),
        level: toNumber(item.level),
        priority: toNumber(item.priority),
      })),
  );
}

async function loadHomeRecommended(userId?: string | null): Promise<HomeCourseView[]> {
  const courses = await gatewayRequest<JavaSearchCourse[]>('/search/v2/recommend/best', {
    userId: gatewayUserId(userId),
    timeoutMs: AGGREGATE_TIMEOUT_MS,
  });
  return (courses ?? []).slice(0, HOME_RECOMMEND_LIMIT).map(mapHomeCourse);
}

async function loadMyLearning(userId: string): Promise<MyLearningSummary> {
  const page = await gatewayRequest<JavaPage<JavaLesson>>('/learning/v2/lessons/page', {
    userId,
    query: { pageNo: 1, pageSize: LEARNING_PAGE_SIZE },
    timeoutMs: AGGREGATE_TIMEOUT_MS,
  });
  const list = page?.list ?? [];
  return {
    totalCourses: toNumber(page?.total),
    learning: list.filter((item) => toNumber(item.status) === 1).length,
    finished: list.filter((item) => toNumber(item.status) === 2).length,
    // 课表接口不按 status 过滤，只能取第一页后本地计数；超过一页时标记为不完整
    partial: toNumber(page?.total) > list.length,
  };
}

export async function getHome(userId?: string | null): Promise<HomeView> {
  const [categoriesResult, recommendedResult, myLearningResult] = await Promise.allSettled([
    loadHomeCategories(),
    loadHomeRecommended(userId),
    userId ? loadMyLearning(userId) : Promise.resolve(null),
  ] as const);

  const degraded: HomeSection[] = [];
  if (categoriesResult.status === 'rejected') {
    degraded.push('categories');
    noteDegraded('categories', categoriesResult.reason);
  }
  if (recommendedResult.status === 'rejected') {
    degraded.push('recommended');
    noteDegraded('recommended', recommendedResult.reason);
  }
  if (myLearningResult.status === 'rejected') {
    degraded.push('myLearning');
    noteDegraded('myLearning', myLearningResult.reason);
  }

  // 未登录只请求两个公开区块；登录后 myLearning 也失败才算"全部失败"
  const attempted = userId ? 3 : 2;
  if (degraded.length === attempted) {
    throw AppError.dependency('首页数据暂不可用，请稍后重试');
  }

  return {
    categories: categoriesResult.status === 'fulfilled' ? categoriesResult.value : [],
    recommended: recommendedResult.status === 'fulfilled' ? recommendedResult.value : [],
    myLearning: myLearningResult.status === 'fulfilled' ? myLearningResult.value : null,
    degraded,
  };
}

async function loadCourseDetail(courseId: string, userId?: string | null): Promise<JavaFullCourse> {
  return gatewayRequest<JavaFullCourse>(`/course/v2/course/${encodeURIComponent(courseId)}`, {
    userId: gatewayUserId(userId),
    query: { withCatalogue: false, withTeachers: false },
    timeoutMs: AGGREGATE_TIMEOUT_MS,
  });
}

async function loadCourseCatalogues(courseId: string, userId?: string | null): Promise<JavaCourseCatalogues> {
  return gatewayRequest<JavaCourseCatalogues>(
    `/course/v2/courses/${encodeURIComponent(courseId)}/catalogs`,
    { userId: gatewayUserId(userId), timeoutMs: AGGREGATE_TIMEOUT_MS },
  );
}

async function loadCourseTeachers(courseId: string, userId?: string | null): Promise<JavaCourseTeacher[]> {
  return gatewayRequest<JavaCourseTeacher[]>(
    `/course/v2/courses/${encodeURIComponent(courseId)}/teachers`,
    { userId: gatewayUserId(userId), timeoutMs: AGGREGATE_TIMEOUT_MS },
  );
}

function requireCourse(result: PromiseSettledResult<JavaFullCourse>): JavaFullCourse {
  if (result.status === 'fulfilled') {
    if (!result.value?.id) throw AppError.notFound('课程不存在或已下架');
    return result.value;
  }
  // 4xx 原样透传（课程不存在、id 非法等），5xx 与网络错误统一降级为 503
  if (result.reason instanceof AppError && result.reason.httpStatus < 500) throw result.reason;
  throw AppError.dependency('课程详情暂不可用，请稍后重试');
}

export async function getCourseOverview(
  courseId: string,
  userId?: string | null,
): Promise<CourseOverviewView> {
  const [detailResult, cataloguesResult, teachersResult] = await Promise.allSettled([
    loadCourseDetail(courseId, userId),
    loadCourseCatalogues(courseId, userId),
    loadCourseTeachers(courseId, userId),
  ] as const);

  const course = requireCourse(detailResult);
  const degraded: CourseOverviewSection[] = [];

  let chapterCount: number | null = null;
  let sectionCount = toNumber(course.sectionNum);
  if (cataloguesResult.status === 'fulfilled') {
    const chapters = cataloguesResult.value?.chapters ?? [];
    const counted = chapters.reduce((sum, chapter) => sum + (chapter.sections?.length ?? 0), 0);
    chapterCount = chapters.length;
    // 目录里的小节数为 0 时回退到课程表上的 sectionNum
    sectionCount = counted > 0 ? counted : toNumber(cataloguesResult.value?.sections ?? sectionCount);
  } else {
    degraded.push('catalogues');
    noteDegraded('catalogues', cataloguesResult.reason);
  }

  let teachers: CourseTeacherView[] = [];
  if (teachersResult.status === 'fulfilled') {
    teachers = (teachersResult.value ?? [])
      .filter((item) => item && item.id !== undefined && item.id !== null)
      .map((item) => ({
        id: toId(item.id),
        name: item.name ?? '讲师',
        job: item.job ?? null,
        icon: item.icon ?? null,
      }));
  } else {
    degraded.push('teachers');
    noteDegraded('teachers', teachersResult.reason);
  }

  const price = toNumber(course.price);
  return {
    id: toId(course.id),
    name: course.name ?? '',
    coverUrl: course.coverUrl ?? '',
    price,
    priceText: formatPrice(price),
    free: price === 0 ? 1 : 0,
    chapterCount,
    sectionCount,
    teachers,
    validMonths: toNumber(course.validDuration) || null,
    degraded,
  };
}
