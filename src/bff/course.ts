/**
 * 课程/分类 BFF。
 *
 * 数据来源：
 * - 搜索与推荐：tj-search（Elasticsearch）
 * - 课程详情/分类：tj-course
 * - 教师资料：tj-user
 * - 是否已购：tj-learning
 *
 * 本模块不执行任何 SQL。
 */
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { gatewayRequest } from '../services/gateway.service.js';

interface JavaPage<T> {
  total?: number | string;
  pages?: number | string;
  pageNo?: number;
  pageSize?: number;
  list?: T[];
}

interface JavaSearchCourse {
  id?: string | number;
  name?: string;
  price?: string | number;
  teacher?: string;
  icon?: string;
  duration?: string | number;
  coverUrl?: string;
  sections?: string | number;
  sold?: string | number;
}

interface JavaFullCourse {
  id?: string | number;
  name?: string;
  coverUrl?: string;
  price?: string | number;
  firstCateId?: string | number;
  secondCateId?: string | number;
  thirdCateId?: string | number;
  sectionNum?: string | number;
  validDuration?: string | number;
  purchaseEndTime?: string | null;
  chapters?: JavaCatalogue[];
  teacherIds?: Array<string | number>;
}

interface JavaCourseOverview {
  introduce?: string;
  usePeople?: string;
}

interface JavaCatalogue {
  id?: string | number;
  name?: string;
  type?: string | number;
  mediaId?: string | number;
  mediaDuration?: string | number;
  trailer?: boolean;
  sections?: JavaCatalogue[];
}

interface JavaCategory {
  id?: string | number;
  name?: string;
  parentId?: string | number;
  level?: string | number;
  priority?: string | number;
  children?: JavaCategory[];
}

interface JavaUser {
  id?: string | number;
  name?: string;
  icon?: string;
  intro?: string;
}

export interface CourseCardView {
  id: string;
  name: string;
  coverUrl: string;
  courseType: number;
  free: number;
  price: number;
  priceText: string;
  sectionNum: number;
  score: number;
  scoreText: number;
  mediaDuration: number;
}

export interface CategoryView {
  id: string;
  name: string;
  parentId: string;
  level: number;
  priority: number;
  children?: CategoryView[];
}

export interface CatalogueNode {
  id: string;
  name: string;
  type: number;
  parentId: string;
  mediaId: string;
  videoId: string | null;
  videoName: string;
  mediaDuration: number;
  trailer: boolean;
  playBack: boolean;
  livingStartTime: string | null;
  livingEndTime: string | null;
  children: CatalogueNode[];
}

export interface CourseDetailView extends CourseCardView {
  categories: { first: string | null; second: string | null; third: string | null };
  teachers: Array<{ id: string; name: string; icon: string | null; intro: string | null }>;
  catalogues: CatalogueNode[];
  purchased: boolean;
  introduction: string;
  audience: string;
  validMonths: number | null;
}

export interface CourseListResult {
  total: number;
  pageNo: number;
  pageSize: number;
  list: CourseCardView[];
}

export interface CourseListQuery {
  categoryId?: string;
  courseType?: number;
  free?: number;
  sort?: string;
  pageNo?: number;
  pageSize?: number;
  keyword?: string;
}

function toId(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  return String(value);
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

function mapCourse(
  course: JavaSearchCourse,
  context: { userId?: string | null; free?: number; courseType?: number } = {},
): CourseCardView {
  const price = toNumber(course.price);
  const sections = toNumber(course.sections);
  return {
    id: toId(course.id),
    name: stripHighlight(course.name),
    coverUrl: course.coverUrl ?? '',
    courseType: context.courseType ?? 0,
    free: context.free ?? (price === 0 ? 1 : 0),
    price,
    priceText: formatPrice(price),
    sectionNum: sections,
    // ES 索引排除 score/sold 以外的评分信息；MP 列表按可用字段降级展示。
    score: 0,
    scoreText: 0,
    mediaDuration: toNumber(course.duration),
  };
}

function sortParams(sort: string | undefined): { sortBy: string; isAsc: boolean } {
  switch (sort) {
    case 'hot':
      return { sortBy: 'sold', isAsc: false };
    case 'score':
      return { sortBy: 'score', isAsc: false };
    case 'price_asc':
      return { sortBy: 'price', isAsc: true };
    case 'price_desc':
      return { sortBy: 'price', isAsc: false };
    case 'section':
      return { sortBy: 'sections', isAsc: false };
    case 'new':
    case 'default':
    default:
      return { sortBy: 'publishTime', isAsc: false };
  }
}

async function fetchAllCategories(): Promise<CategoryView[]> {
  const rows = await gatewayRequest<JavaCategory[]>(
    '/course/v2/categorys/getAllOfOneLevel',
    { userId: env.gateway.anonymousUserId },
  );
  return (rows ?? [])
    .filter((item) => item && item.id !== undefined && item.id !== null)
    .map((item) => ({
      id: toId(item.id),
      name: item.name ?? '',
      parentId: toId(item.parentId ?? '0'),
      level: toNumber(item.level),
      priority: toNumber(item.priority),
    }));
}

async function categoryQueryParams(categoryId?: string): Promise<{
  categoryIdLv1?: string;
  categoryIdLv2?: string;
  categoryIdLv3?: string;
}> {
  if (!categoryId) return {};
  const category = (await fetchAllCategories()).find((item) => item.id === categoryId);
  if (!category) throw AppError.notFound('课程分类不存在');
  return {
    [`categoryIdLv${category.level}`]: category.id,
  } as {
    categoryIdLv1?: string;
    categoryIdLv2?: string;
    categoryIdLv3?: string;
  };
}

async function queryCourses(input: CourseListQuery & { userId?: string | null }): Promise<CourseListResult> {
  const pageNo = Math.max(1, Math.trunc(input.pageNo ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.trunc(input.pageSize ?? env.business.pageSizeDefault)));
  const category = await categoryQueryParams(input.categoryId);
  const ordering = sortParams(input.sort);

  const page = await gatewayRequest<JavaPage<JavaSearchCourse>>('/search/v2/courses/portal', {
    userId: gatewayUserId(input.userId),
    query: {
      keyword: input.keyword?.trim() || undefined,
      pageNo,
      pageSize,
      type: input.courseType,
      free: input.free === undefined ? undefined : input.free === 1,
      status: 2,
      sortBy: ordering.sortBy,
      isAsc: ordering.isAsc,
      ...category,
    },
  });

  const list = (page?.list ?? []).map((course) =>
    mapCourse(course, {
      userId: input.userId,
      free: input.free,
      courseType: input.courseType,
    }),
  );
  return {
    total: toNumber(page?.total),
    pageNo,
    pageSize,
    list,
  };
}

export function listCourses(input: CourseListQuery): Promise<CourseListResult> {
  return queryCourses(input);
}

export async function recommendCourses(
  kind: 'best' | 'new' | 'free',
  limit = 6,
  userId?: string | null,
): Promise<CourseCardView[]> {
  const courses = await gatewayRequest<JavaSearchCourse[]>(`/search/v2/recommend/${kind}`, {
    userId: gatewayUserId(userId),
  });
  return (courses ?? [])
    .slice(0, Math.min(Math.max(1, limit), 20))
    .map((course) => mapCourse(course, { userId, free: kind === 'free' ? 1 : undefined }));
}

export async function listCategories(parentId?: string, level?: number): Promise<CategoryView[]> {
  return (await fetchAllCategories()).filter(
    (item) =>
      (parentId === undefined || parentId === '' || item.parentId === parentId) &&
      (level === undefined || item.level === level),
  );
}

export async function categoryTree(): Promise<CategoryView[]> {
  const flat = await fetchAllCategories();
  const map = new Map(flat.map((item) => [item.id, { ...item, children: [] as CategoryView[] }]));
  const roots: CategoryView[] = [];
  for (const node of map.values()) {
    const parent = node.parentId === '0' ? undefined : map.get(node.parentId);
    if (parent && parent.id !== node.id) parent.children!.push(node);
    else roots.push(node);
  }
  return roots;
}

function mapCatalogue(
  item: JavaCatalogue,
  parentId = '0',
): CatalogueNode {
  return {
    id: toId(item.id),
    name: item.name ?? '',
    type: toNumber(item.type),
    parentId,
    mediaId: toId(item.mediaId ?? '0'),
    videoId: null,
    videoName: '',
    mediaDuration: toNumber(item.mediaDuration),
    trailer: item.trailer === true,
    playBack: false,
    livingStartTime: null,
    livingEndTime: null,
    children: (item.sections ?? []).map((child) => mapCatalogue(child, toId(item.id))),
  };
}

async function loadTeachers(ids: string[]): Promise<Array<{
  id: string;
  name: string;
  icon: string | null;
  intro: string | null;
}>> {
  if (ids.length === 0) return [];
  const users = await gatewayRequest<JavaUser[]>('/user/v2/users/public-list', {
    userId: env.gateway.anonymousUserId,
    query: { ids: ids.join(',') },
  });
  const byId = new Map((users ?? []).map((user) => [toId(user.id), user]));
  return ids.map((id) => {
    const user = byId.get(id);
    return {
      id,
      name: user?.name ?? '讲师',
      icon: user?.icon ?? null,
      intro: user?.intro ?? null,
    };
  });
}

export async function getCourseDetail(
  courseId: string,
  userId?: string | null,
): Promise<CourseDetailView> {
  const course = await gatewayRequest<JavaFullCourse>(`/course/v2/course/${courseId}`, {
    userId: gatewayUserId(userId),
    query: { withCatalogue: true, withTeachers: true },
  });
  if (!course?.id) throw AppError.notFound('课程不存在或已下架');

  // 浏览量是旁路统计：Redis 写入失败不能影响课程详情正常返回。
  await gatewayRequest<number>(`/course/v2/courses/${courseId}/views`, {
    method: 'POST',
    userId: gatewayUserId(userId),
  }).catch(() => undefined);

  const [categories, overview] = await Promise.all([
    fetchAllCategories(),
    gatewayRequest<JavaCourseOverview>(`/course/v2/courses/baseInfo/${courseId}`, {
      userId: gatewayUserId(userId),
    }).catch(() => null),
  ]);
  const categoryName = (id: unknown) =>
    categories.find((item) => item.id === toId(id))?.name ?? null;

  const teacherIds = (course.teacherIds ?? []).map(toId).filter(Boolean);
  const teachers = await loadTeachers(teacherIds);
  const catalogues = (course.chapters ?? []).map((item) => mapCatalogue(item));
  const price = toNumber(course.price);

  let purchased = false;
  if (userId) {
    const lessonId = await gatewayRequest<unknown>(`/learning/v2/lessons/${courseId}/valid`, {
      userId,
    });
    purchased = lessonId !== null && lessonId !== undefined && toId(lessonId) !== '';
  }

  return {
    id: toId(course.id),
    name: course.name ?? '',
    coverUrl: course.coverUrl ?? '',
    courseType: 0,
    free: price === 0 ? 1 : 0,
    price,
    priceText: formatPrice(price),
    sectionNum: toNumber(course.sectionNum),
    score: 0,
    scoreText: 0,
    mediaDuration: 0,
    categories: {
      first: categoryName(course.firstCateId),
      second: categoryName(course.secondCateId),
      third: categoryName(course.thirdCateId),
    },
    teachers,
    catalogues,
    purchased,
    introduction: overview?.introduce ?? '',
    audience: overview?.usePeople ?? '',
    validMonths: toNumber(course.validDuration) || null,
  };
}

