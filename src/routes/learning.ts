/**
 * 学习路由：我的课程、学习进度、上报进度。
 *
 * 全部**必须登录** —— 学习数据是强个人数据。
 */
import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { env } from '../config/env.js';
import { authGuard } from '../middleware/auth.js';
import { courseProgress, getPlaybackUrl, myCourses, reportProgress } from '../bff/learning.js';

const snowflakeId = t.String({ pattern: '^[0-9]{1,19}$' });

export const learningRoutes = new Elysia({ prefix: '/api/learning', tags: ['学习'] })
  .use(contextPlugin)
  .use(authGuard)
  .get(
    '/playback/:courseId/:sectionId',
    async ({ params, userId, reply, set }) => {
      set.headers['cache-control'] = 'no-store';
      return reply(await getPlaybackUrl(userId, params.courseId, params.sectionId));
    },
    {
      params: t.Object({ courseId: snowflakeId, sectionId: snowflakeId }),
      detail: { summary: '获取已报名视频或试看小节的临时播放地址' },
    }
  )
  .get(
    '/my-courses',
    async ({ query, userId, reply }) =>
      reply(
        await myCourses(userId, {
          status: query.status,
          pageNo: query.pageNo,
          pageSize: query.pageSize,
        })
      ),
    {
      query: t.Object({
        /** 不传 = 全部；1 = 在学，2 = 已学完（对应小程序的两个 tab） */
        status: t.Optional(t.Integer({ minimum: 0, maximum: 3 })),
        pageNo: t.Optional(t.Integer({ minimum: 1, maximum: 100_000, default: 1 })),
        pageSize: t.Optional(t.Integer({ minimum: 1, maximum: 50, default: env.business.pageSizeDefault })),
      }),
      detail: { summary: '我的课程（在学/已学完）' },
    }
  )
  .get(
    '/progress/:courseId',
    async ({ params, userId, reply }) => reply(await courseProgress(userId, params.courseId)),
    {
      params: t.Object({ courseId: snowflakeId }),
      detail: { summary: '某门课的学习进度明细（含每个小节看到第几秒）' },
    }
  )
  .post(
    '/progress',
    async ({ body, userId, reply }) =>
      reply(
        await reportProgress({
          userId,
          courseId: body.courseId,
          sectionId: body.sectionId,
          moment: body.moment,
          finished: body.finished ?? false,
        })
      ),
    {
      body: t.Object({
        courseId: snowflakeId,
        sectionId: snowflakeId,
        /** 视频当前播放到第几秒 */
        moment: t.Integer({ minimum: 0, maximum: 24 * 3600 }),
        /** 是否看完。⚠️ 服务端只会把它从 false 变 true，不会反向覆盖（见 service 注释） */
        finished: t.Optional(t.Boolean({ default: false })),
      }),
      detail: { summary: '上报学习进度（播放器定时调用）' },
    }
  );
