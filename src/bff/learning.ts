/**
 * 学习 BFF：课表、学习记录和进度上报全部调用 tj-learning。
 */
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { gatewayRequest } from '../services/gateway.service.js';

interface JavaPage<T> {
  total?: number | string;
  pages?: number | string;
  list?: T[];
}

interface JavaLesson {
  id?: string | number;
  courseId?: string | number;
  courseName?: string;
  courseCoverUrl?: string;
  sections?: string | number;
  status?: string | number;
  learnedSections?: string | number;
  createTime?: string | null;
  expireTime?: string | null;
  latestSectionName?: string | null;
}

interface JavaLearningRecord {
  sectionId?: string | number;
  moment?: string | number;
  finished?: boolean;
}

interface JavaLearningLessonDetail {
  id?: string | number;
  latestSectionId?: string | number | null;
  records?: JavaLearningRecord[];
}

interface JavaVideoSection {
  courseId?: string | number;
  mediaId?: string | number;
  trailer?: boolean;
}

export interface MyCourseView {
  lessonId: string;
  courseId: string;
  courseName: string;
  coverUrl: string;
  status: number;
  learnedSections: number;
  totalSections: number;
  progressPercent: number;
  latestSectionId: string | null;
  latestLearnTime: string | null;
  expireTime: string | null;
  expired: boolean;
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
  sections: Array<{
    sectionId: string;
    moment: number;
    finished: boolean;
    finishTime: string | null;
    updateTime: string | null;
  }>;
}

export interface ReportProgressResult {
  sectionId: string;
  moment: number;
  finished: boolean;
  learnedSections: number;
  progressPercent: number;
}

function toId(value: unknown): string {
  return value === null || value === undefined || value === '' ? '' : String(value);
}

function toNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function percent(learned: number, total: number): number {
  return total > 0 ? Math.min(100, Math.round((learned / total) * 100)) : 0;
}

function isPast(dateTime: string | null | undefined): boolean {
  if (!dateTime) return false;
  const ts = new Date(dateTime.replace(' ', 'T')).getTime();
  return Number.isFinite(ts) && ts < Date.now();
}

function mapMyCourse(lesson: JavaLesson): MyCourseView {
  const learned = toNumber(lesson.learnedSections);
  const total = toNumber(lesson.sections);
  const status = toNumber(lesson.status);
  return {
    lessonId: toId(lesson.id),
    courseId: toId(lesson.courseId),
    courseName: lesson.courseName ?? '',
    coverUrl: lesson.courseCoverUrl ?? '',
    status,
    learnedSections: learned,
    totalSections: total,
    progressPercent: percent(learned, total),
    latestSectionId: null,
    latestLearnTime: null,
    expireTime: lesson.expireTime ?? null,
    expired: status === 3 || isPast(lesson.expireTime),
  };
}

export async function myCourses(
  userId: string,
  options: { status?: number; pageNo?: number; pageSize?: number } = {},
): Promise<{ total: number; pageNo: number; pageSize: number; list: MyCourseView[] }> {
  const pageNo = Math.max(1, Math.trunc(options.pageNo ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.trunc(options.pageSize ?? env.business.pageSizeDefault)));
  const page = await gatewayRequest<JavaPage<JavaLesson>>('/learning/v2/lessons/page', {
    userId,
    query: {
      status: options.status,
      pageNo,
      pageSize,
    },
  });
  return {
    total: toNumber(page?.total),
    pageNo,
    pageSize,
    list: (page?.list ?? []).map(mapMyCourse),
  };
}

async function getLesson(userId: string, courseId: string): Promise<JavaLesson> {
  const lesson = await gatewayRequest<JavaLesson>(`/learning/v2/lessons/${encodeURIComponent(courseId)}`, {
    userId,
  });
  if (!lesson?.id) throw AppError.forbidden('你还没有购买该课程');
  return lesson;
}

async function getRecords(userId: string, courseId: string): Promise<JavaLearningLessonDetail> {
  return gatewayRequest<JavaLearningLessonDetail>(
    `/learning/v2/learning-records/course/${encodeURIComponent(courseId)}`,
    { userId },
  );
}

async function getVideoSection(
  userId: string,
  courseId: string,
  sectionId: string,
): Promise<JavaVideoSection> {
  const section = await gatewayRequest<JavaVideoSection>(
    `/course/v2/course/section/${encodeURIComponent(sectionId)}`,
    { userId },
  );
  if (!section || toId(section.courseId) !== courseId) {
    throw AppError.notFound('该课程中没有这个视频小节');
  }
  return section;
}

export async function getPlaybackUrl(
  userId: string,
  courseId: string,
  sectionId: string,
): Promise<{ mediaUrl: string }> {
  const section = await getVideoSection(userId, courseId, sectionId);
  if (!section.mediaId || String(section.mediaId) === '0') {
    throw AppError.notFound('这个小节暂未上传视频');
  }
  if (section.trailer !== true) {
    const lessonId = await gatewayRequest<string | number | null>(
      `/learning/v2/lessons/${encodeURIComponent(courseId)}/valid`,
      { userId },
    );
    if (!lessonId || String(lessonId) === '0') {
      throw AppError.forbidden('请报名课程或确认学习有效期后再播放');
    }
  }

  const video = await gatewayRequest<{ mediaUrl?: string }>('/media/v2/medias/signature/play', {
    userId,
    query: { sectionId },
  });
  if (!video?.mediaUrl || !/^https?:\/\//i.test(video.mediaUrl)) {
    throw AppError.dependency('视频地址暂不可用，请稍后重试');
  }
  return { mediaUrl: video.mediaUrl };
}

export async function courseProgress(userId: string, courseId: string): Promise<CourseProgressView> {
  const lesson = await getLesson(userId, courseId);
  const detail = await getRecords(userId, courseId);
  const learnedSections = toNumber(lesson.learnedSections);
  const totalSections = toNumber(lesson.sections);
  return {
    courseId,
    lessonId: toId(lesson.id),
    status: toNumber(lesson.status),
    learnedSections,
    totalSections,
    progressPercent: percent(learnedSections, totalSections),
    latestSectionId: toId(detail?.latestSectionId) || null,
    expireTime: lesson.expireTime ?? null,
    sections: (detail?.records ?? []).map((record) => ({
      sectionId: toId(record.sectionId),
      moment: toNumber(record.moment),
      finished: record.finished === true,
      finishTime: null,
      updateTime: null,
    })),
  };
}

export async function reportProgress(input: {
  userId: string;
  courseId: string;
  sectionId: string;
  moment: number;
  finished: boolean;
}): Promise<ReportProgressResult> {
  const [lesson] = await Promise.all([
    getLesson(input.userId, input.courseId),
    getVideoSection(input.userId, input.courseId, input.sectionId),
  ]);
  if (toNumber(lesson.status) === 3 || isPast(lesson.expireTime)) {
    throw AppError.forbidden('该课程已过学习有效期');
  }

  const moment = Math.max(0, Math.trunc(input.moment));
  // Java 学习服务用“观看时长达到总时长一半”判定学完。BFF 不持有小节时长，
  // 因而用明确的 moment/duration 关系表达 finished 语义。
  const duration = input.finished ? Math.max(1, moment) : Math.max(1, moment * 2 + 1);
  const saveRecord = () => gatewayRequest<void>('/learning/v2/learning-records', {
    method: 'POST',
    userId: input.userId,
    body: {
      sectionType: 1,
      lessonId: lesson.id,
      sectionId: input.sectionId,
      duration,
      moment,
      commitTime: new Date().toISOString().slice(0, 19),
    },
  });

  const findCurrentRecord = async () => {
    const detail = await getRecords(input.userId, input.courseId);
    return detail?.records?.find((record) => toId(record.sectionId) === input.sectionId);
  };
  await saveRecord();
  let current = await findCurrentRecord();
  // Java may create the first video record without evaluating completion.
  if (input.finished && moment > 0 && current?.finished === false) {
    await saveRecord();
    current = await findCurrentRecord();
  }
  const updatedLesson = await getLesson(input.userId, input.courseId);
  const learnedSections = toNumber(updatedLesson.learnedSections);
  const totalSections = toNumber(updatedLesson.sections);

  return {
    sectionId: input.sectionId,
    moment: toNumber(current?.moment, moment),
    finished: current?.finished === true,
    learnedSections,
    progressPercent: percent(learnedSections, totalSections),
  };
}

