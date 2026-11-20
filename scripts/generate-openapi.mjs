import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = resolve(root, 'openapi/mp-api.openapi.json')

const ref = name => ({ $ref: `#/components/schemas/${name}` })
const text = { type: 'string' }
const int = { type: 'integer', format: 'int32' }
const int64 = { type: 'string', pattern: '^\\d+$', description: '雪花 id，使用字符串避免 JS 精度丢失' }
const nullableText = { type: 'string', nullable: true }
const envelope = data => ({
  type: 'object',
  required: ['code', 'msg', 'data', 'requestId'],
  properties: {
    code: { type: 'integer', example: 200 },
    msg: { type: 'string', example: 'OK' },
    data,
    requestId: { type: 'string', example: 'ff6d66d7f618f000' },
  },
})
const jsonResponse = (description, schema) => ({
  description,
  content: { 'application/json': { schema } },
})
const errorResponses = {
  400: jsonResponse('请求参数错误', ref('ErrorEnvelope')),
  401: jsonResponse('未登录或登录已过期', ref('ErrorEnvelope')),
  403: jsonResponse('无权限', ref('ErrorEnvelope')),
  404: jsonResponse('资源不存在', ref('ErrorEnvelope')),
  409: jsonResponse('业务状态冲突', ref('ErrorEnvelope')),
  429: jsonResponse('请求过于频繁', ref('ErrorEnvelope')),
  503: jsonResponse('依赖或配置不可用', ref('ErrorEnvelope')),
}
const ok = (schema, description = '成功') => ({
  200: jsonResponse(description, envelope(schema)),
})
const noAuth = []
const optionalAuth = [{}, { bearerAuth: [] }]
const bearer = [{ bearerAuth: [] }]
const tag = name => [name]
const idParam = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', pattern: '^\\d+$' },
}
const pageParams = [
  { name: 'pageNo', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } },
  { name: 'pageSize', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } },
]
const jsonBody = schema => ({
  required: true,
  content: { 'application/json': { schema } },
})

const aiId = { type: 'string', pattern: '^[a-f0-9-]{36}$' }
const aiSession = { type: 'object', properties: { id: aiId, title: text, updatedAt: { type: 'integer', format: 'int64' } } }
const aiReference = { type: 'object', properties: { id: aiId, title: text, source: text, version: int, chunk: int, text } }
const aiReferences = { type: 'array', items: aiReference }
const aiVote = { type: 'string', enum: ['up', 'down', 'report', 'clear'] }
const aiMessage = { type: 'object', properties: { id: aiId, role: text, content: text, references: aiReferences, feedback: aiVote } }
const aiQuestion = jsonBody({
  type: 'object',
  required: ['sessionId', 'question'],
  properties: { sessionId: aiId, question: { type: 'string', minLength: 1, maxLength: 4000 }, regenerateMessageId: aiId },
})
const aiResponse = (operationId, summary, schema, extra = {}) => ({ tags: ['学习助手'], operationId, summary, security: bearer, responses: { ...ok(schema), ...errorResponses }, ...extra })
const paths = {
  '/api/aigc/capabilities': { get: aiResponse('getAiCapabilities', '助手功能状态', {type:'object',properties:{chatEnabled:{type:'boolean'},audioEnabled:{type:'boolean'}}}) },
  '/api/aigc/audio/stt': { post: aiResponse('transcribeAiAudio','语音转文字',text,{requestBody:{required:true,content:{'multipart/form-data':{schema:{type:'object',required:['audioFile'],properties:{audioFile:{type:'string',format:'binary'}}}}}}}) },
  '/api/aigc/audio/speech': { post: { ...aiResponse('synthesizeAiSpeech','回复朗读',text,{requestBody:jsonBody({type:'object',required:['text'],properties:{text:{type:'string',minLength:1,maxLength:4000}}})}), responses:{200:{description:'MP3 音频',content:{'audio/mpeg':{schema:{type:'string',format:'binary'}}}},...errorResponses} } },
  '/api/aigc/session': { post: aiResponse('createAiSession', '创建助手会话', aiSession) },
  '/api/aigc/history': { get: aiResponse('listAiSessions', '会话历史', { type: 'array', items: aiSession }) },
  '/api/aigc/session/{id}': {
    parameters: [{ name: 'id', in: 'path', required: true, schema: aiId }],
    get: aiResponse('getAiMessages', '会话消息', { type: 'array', items: aiMessage }),
    delete: aiResponse('deleteAiSession', '删除会话', { nullable: true }),
    put: aiResponse('renameAiSession', '修改会话标题', { nullable: true }, { requestBody: jsonBody({ type: 'object', required: ['title'], properties: { title: { type: 'string', minLength: 1, maxLength: 80 } } }) }),
  },
  '/api/aigc/stop': { post: aiResponse('stopAiAnswer', '停止生成', { nullable: true }, { requestBody: jsonBody({ type: 'object', required: ['sessionId'], properties: { sessionId: aiId } }) }) },
  '/api/aigc/answer': { post: aiResponse('getAiAnswer', '学习助手回复（完整回复）', {
    type: 'object',
    properties: { content: text, tools: { type: 'array', items: { type: 'object' } }, messageId: aiId, references: aiReferences },
  }, { requestBody: aiQuestion, description: '与流式回复共用等候队列。队列已满或等待超时返回 429。' }) },
  '/api/aigc/stream': { post: aiResponse('streamAiAnswer', '学习助手回复（逐段返回）', text, {
    requestBody: aiQuestion,
    description: '与完整回复共用等候队列。队列已满或等待超时返回 429。',
    responses: {
      200: { description: 'SSE。事件类型为 data、param、references、message、error、stop。空闲时发送心跳注释。', content: { 'text/event-stream': { schema: text } } },
      ...errorResponses,
    },
  }) },
  '/api/aigc/session/{id}/feedback': {
    parameters: [{ name: 'id', in: 'path', required: true, schema: aiId }],
    put: aiResponse('setAiFeedback', '提交或撤回回复反馈', { nullable: true }, {
      requestBody: jsonBody({ type: 'object', required: ['messageId', 'vote'], properties: { messageId: aiId, vote: aiVote } }),
    }),
  },
  '/': {
    get: {
      tags: tag('运维'),
      operationId: 'getServiceInfo',
      summary: '服务说明',
      security: noAuth,
      responses: ok(ref('ServiceInfo')),
    },
  },
  '/health': {
    get: {
      tags: tag('运维'),
      operationId: 'getHealth',
      summary: '综合健康检查',
      security: noAuth,
      responses: ok(ref('HealthReport')),
    },
  },
  '/health/live': {
    get: {
      tags: tag('运维'),
      operationId: 'getLiveness',
      summary: '存活探针',
      security: noAuth,
      responses: ok({ type: 'object', properties: { alive: { type: 'boolean' }, pid: int } }),
    },
  },
  '/health/ready': {
    get: {
      tags: tag('运维'),
      operationId: 'getReadiness',
      summary: '就绪探针',
      security: noAuth,
      responses: {
        200: jsonResponse('已就绪', envelope(ref('Readiness'))),
        503: jsonResponse('依赖不可用', envelope(ref('ErrorEnvelope'))),
      },
    },
  },
  '/version': {
    get: {
      tags: tag('运维'),
      operationId: 'getVersion',
      summary: '版本与进程信息',
      security: noAuth,
      responses: ok(ref('ServiceInfo')),
    },
  },
  '/api/auth/wx-login': {
    post: {
      tags: tag('认证'),
      operationId: 'wxLogin',
      summary: '微信 code 登录',
      security: noAuth,
      requestBody: jsonBody(ref('WxLoginRequest')),
      responses: { ...ok(ref('LoginResult')), ...errorResponses },
    },
  },
  '/api/auth/phone-login': {
    post: {
      tags: tag('认证'),
      operationId: 'phoneLogin',
      summary: '手机号一键登录',
      security: noAuth,
      requestBody: jsonBody(ref('PhoneLoginRequest')),
      responses: { ...ok(ref('LoginResult')), ...errorResponses },
    },
  },
  '/api/auth/refresh': {
    post: {
      tags: tag('认证'),
      operationId: 'refreshSession',
      summary: '刷新令牌（一次性轮换）',
      description: '前端并发 401 必须单飞，同一个 refreshToken 重复使用会吊销整条会话链。',
      security: noAuth,
      requestBody: jsonBody(ref('RefreshRequest')),
      responses: { ...ok(ref('RefreshResult')), ...errorResponses },
    },
  },
  '/api/auth/config-status': {
    get: {
      tags: tag('认证'),
      operationId: 'getAuthConfigStatus',
      summary: '登录与支付能力预检',
      security: noAuth,
      responses: ok(ref('AuthConfigStatus')),
    },
  },
  '/api/auth/me': {
    get: {
      tags: tag('认证'),
      operationId: 'getCurrentAccount',
      summary: '当前登录账号',
      security: bearer,
      responses: { ...ok(ref('Account')), ...errorResponses },
    },
  },
  '/api/auth/logout': {
    post: {
      tags: tag('认证'),
      operationId: 'logout',
      summary: '退出登录并吊销刷新会话',
      security: bearer,
      requestBody: { required: false, content: { 'application/json': { schema: ref('LogoutRequest') } } },
      responses: { ...ok(ref('LogoutResult')), ...errorResponses },
    },
  },
  '/api/auth/accounts/{accountId}': {
    get: {
      tags: tag('认证'),
      operationId: 'getAccountStatus',
      summary: '按账号 id 查询非敏感状态',
      security: optionalAuth,
      parameters: [{
        name: 'accountId',
        in: 'path',
        required: true,
        schema: { type: 'string', pattern: '^\\d+$' },
      }],
      responses: { ...ok(ref('AccountStatus')), ...errorResponses },
    },
  },
  '/api/course/list': {
    get: {
      tags: tag('课程'),
      operationId: 'listCourses',
      summary: '课程分页列表',
      security: optionalAuth,
      parameters: [
        { name: 'categoryId', in: 'query', schema: text },
        { name: 'courseType', in: 'query', schema: { type: 'integer', enum: [1, 2] } },
        { name: 'free', in: 'query', schema: { type: 'integer', enum: [0, 1] } },
        { name: 'sort', in: 'query', schema: { type: 'string', enum: ['default', 'new', 'hot', 'score', 'price_asc', 'price_desc', 'section'] } },
        ...pageParams,
      ],
      responses: { ...ok(ref('CoursePage')), ...errorResponses },
    },
  },
  '/api/course/detail/{id}': {
    get: {
      tags: tag('课程'),
      operationId: 'getCourseDetail',
      summary: '课程详情',
      security: optionalAuth,
      parameters: [idParam],
      responses: { ...ok(ref('CourseDetail')), ...errorResponses },
    },
  },
  '/api/course/detail/{id}/catalogues': {
    get: {
      tags: tag('课程'),
      operationId: 'getCourseCatalogues',
      summary: '课程章节目录',
      security: optionalAuth,
      parameters: [idParam],
      responses: { ...ok({ type: 'array', items: ref('CatalogueNode') }), ...errorResponses },
    },
  },
  '/api/course/categories': {
    get: {
      tags: tag('课程'),
      operationId: 'listCourseCategories',
      summary: '课程分类列表',
      security: optionalAuth,
      parameters: [
        { name: 'parentId', in: 'query', schema: text },
        { name: 'level', in: 'query', schema: { type: 'integer', enum: [1, 2, 3] } },
      ],
      responses: { ...ok({ type: 'array', items: ref('Category') }), ...errorResponses },
    },
  },
  '/api/course/categories/tree': {
    get: {
      tags: tag('课程'),
      operationId: 'getCourseCategoryTree',
      summary: '课程分类树',
      security: optionalAuth,
      responses: { ...ok({ type: 'array', items: ref('Category') }), ...errorResponses },
    },
  },
  '/api/course/recommend/{kind}': {
    get: {
      tags: tag('课程'),
      operationId: 'recommendCourses',
      summary: '推荐课程',
      security: optionalAuth,
      parameters: [
        { name: 'kind', in: 'path', required: true, schema: { type: 'string', enum: ['best', 'new', 'free'] } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 20, default: 6 } },
      ],
      responses: { ...ok({ type: 'array', items: ref('CourseCard') }), ...errorResponses },
    },
  },
  '/api/search/courses': {
    get: {
      tags: tag('搜索'),
      operationId: 'searchCourses',
      summary: '课程关键词搜索',
      security: optionalAuth,
      parameters: [
        { name: 'key', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 32 } },
        { name: 'categoryId', in: 'query', schema: text },
        { name: 'sort', in: 'query', schema: { type: 'string', enum: ['default', 'new', 'hot', 'score', 'price_asc', 'price_desc', 'section'] } },
        ...pageParams,
      ],
      responses: { ...ok(ref('CoursePage')), ...errorResponses },
    },
  },
  '/api/search/hot': {
    get: {
      tags: tag('搜索'),
      operationId: 'getHotKeywords',
      summary: '热门搜索词',
      security: optionalAuth,
      parameters: [
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } },
        { name: 'withScore', in: 'query', schema: { type: 'boolean', default: false } },
      ],
      responses: { ...ok(ref('HotKeywords')), ...errorResponses },
    },
  },
  '/api/learning/my-courses': {
    get: {
      tags: tag('学习'),
      operationId: 'getMyCourses',
      summary: '我的课程',
      security: bearer,
      parameters: [
        { name: 'status', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 3 } },
        ...pageParams,
      ],
      responses: { ...ok(ref('MyCoursePage')), ...errorResponses },
    },
  },
  '/api/learning/playback/{courseId}/{sectionId}': {
    get: {
      tags: tag('学习'),
      operationId: 'getCoursePlayback',
      summary: '获取小节的临时播放地址',
      security: bearer,
      parameters: [
        { name: 'courseId', in: 'path', required: true, schema: int64 },
        { name: 'sectionId', in: 'path', required: true, schema: int64 },
      ],
      responses: {
        ...ok({ type: 'object', required: ['mediaUrl'], properties: { mediaUrl: { type: 'string', format: 'uri' } } }),
        ...errorResponses,
      },
    },
  },
  '/api/learning/progress/{courseId}': {
    get: {
      tags: tag('学习'),
      operationId: 'getCourseProgress',
      summary: '课程学习进度',
      security: bearer,
      parameters: [{ name: 'courseId', in: 'path', required: true, schema: int64 }],
      responses: { ...ok(ref('CourseProgress')), ...errorResponses },
    },
  },
  '/api/learning/progress': {
    post: {
      tags: tag('学习'),
      operationId: 'reportLearningProgress',
      summary: '上报学习进度',
      security: bearer,
      requestBody: jsonBody(ref('ReportProgressRequest')),
      responses: { ...ok(ref('ReportProgressResult')), ...errorResponses },
    },
  },
  '/api/cart': {
    get: {
      tags: tag('购物车'),
      operationId: 'listCart',
      summary: '查询我的购课清单',
      security: bearer,
      responses: { ...ok({ type: 'array', items: ref('CartItem') }), ...errorResponses },
    },
    post: {
      tags: tag('购物车'),
      operationId: 'addCartCourse',
      summary: '添加一门课程',
      security: bearer,
      requestBody: jsonBody({
        type: 'object',
        required: ['courseId'],
        properties: { courseId: int64 },
      }),
      responses: { ...ok({ nullable: true }), ...errorResponses },
    },
    delete: {
      tags: tag('购物车'),
      operationId: 'removeCartItems',
      summary: '删除指定购物车条目',
      security: bearer,
      parameters: [{
        name: 'ids',
        in: 'query',
        required: true,
        description: '购物车条目 ID，最多 20 个，以逗号分隔',
        schema: text,
      }],
      responses: { ...ok({ nullable: true }), ...errorResponses },
    },
  },
  '/api/favorites': {
    get: {
      tags: tag('课程收藏'),
      operationId: 'listFavoriteCourses',
      summary: '我的收藏',
      security: bearer,
      parameters: pageParams,
      responses: { ...ok(ref('FavoriteCoursePage')), ...errorResponses },
    },
  },
  '/api/favorites/{courseId}': {
    get: {
      tags: tag('课程收藏'),
      operationId: 'getFavoriteCourseState',
      summary: '课程收藏状态',
      security: bearer,
      parameters: [{ ...idParam, name: 'courseId' }],
      responses: { ...ok(ref('FavoriteCourseState')), ...errorResponses },
    },
    put: {
      tags: tag('课程收藏'),
      operationId: 'updateFavoriteCourseState',
      summary: '收藏或取消收藏课程',
      security: bearer,
      parameters: [{ ...idParam, name: 'courseId' }],
      requestBody: jsonBody(ref('FavoriteCourseState')),
      responses: { ...ok(ref('FavoriteCourseState')), ...errorResponses },
    },
  },
  '/api/order/create': {
    post: {
      tags: tag('订单'),
      operationId: 'createOrder',
      summary: '创建订单',
      description: '价格由 Java 订单服务计算。免费课程由报名接口开通。',
      security: bearer,
      requestBody: jsonBody(ref('CreateOrderRequest')),
      responses: { ...ok(ref('CreateOrderResult')), ...errorResponses },
    },
  },
  '/api/order/list': {
    get: {
      tags: tag('订单'),
      operationId: 'listOrders',
      summary: '我的订单',
      security: bearer,
      parameters: [
        { name: 'status', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 6 } },
        ...pageParams,
      ],
      responses: { ...ok(ref('OrderPage')), ...errorResponses },
    },
  },
  '/api/order/detail/{id}': {
    get: {
      tags: tag('订单'),
      operationId: 'getOrder',
      summary: '订单详情',
      security: bearer,
      parameters: [idParam],
      responses: { ...ok(ref('Order')), ...errorResponses },
    },
  },
  '/api/order/close/{id}': {
    post: {
      tags: tag('订单'),
      operationId: 'closeOrder',
      summary: '关闭待支付订单',
      security: bearer,
      parameters: [idParam],
      responses: { ...ok(ref('CloseOrderResult')), ...errorResponses },
    },
  },
  '/api/profile': {
    get: {
      tags: tag('个人资料'),
      operationId: 'getProfile',
      summary: '查询个人资料',
      security: bearer,
      responses: { ...ok(ref('Profile')), ...errorResponses },
    },
    put: {
      tags: tag('个人资料'),
      operationId: 'updateProfile',
      summary: '更新个人资料',
      description: 'HTTP 方法为 PUT，但服务端按 PATCH 语义只更新显式传入字段。',
      security: bearer,
      requestBody: jsonBody(ref('UpdateProfileRequest')),
      responses: { ...ok(ref('UpdateProfileResult')), ...errorResponses },
    },
  },
  '/api/pay/readiness': {
    get: {
      tags: tag('支付'),
      operationId: 'getPayReadiness',
      summary: '支付能力自检',
      security: noAuth,
      responses: ok(ref('PayReadiness')),
    },
  },
  '/api/pay/prepay': {
    post: {
      tags: tag('支付'),
      operationId: 'createPrepay',
      summary: '微信小程序预支付',
      security: bearer,
      requestBody: jsonBody(ref('PrepayRequest')),
      responses: { ...ok(ref('PrepayResult')), ...errorResponses },
    },
  },
  '/api/pay/status': {
    get: {
      tags: tag('支付'),
      operationId: 'getPayStatus',
      summary: '查询支付状态',
      security: bearer,
      parameters: [{ name: 'orderId', in: 'query', required: true, schema: int64 }],
      responses: { ...ok(ref('PayStatus')), ...errorResponses },
    },
  },
  '/api/pay/notify/wx': {
    post: {
      tags: tag('支付'),
      operationId: 'wxPayNotify',
      summary: '微信支付结果回调',
      description: 'BFF 将原始 XML 原样转发给 Java tj-pay，验签和幂等由 tj-pay 完成。',
      security: noAuth,
      requestBody: {
        required: true,
        content: { 'application/xml': { schema: { type: 'string' } } },
      },
      responses: {
        200: { description: '微信格式 XML', content: { 'application/xml': { schema: { type: 'string' } } } },
      },
    },
  },
}

const schemas = {
  ErrorEnvelope: envelope({
    type: 'object',
    nullable: true,
    properties: { code: int, msg: text },
  }),
  ServiceInfo: {
    type: 'object',
    properties: { name: text, runtime: text, pid: int, portSharing: text, docs: text },
  },
  HealthReport: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['ok', 'degraded', 'down'] },
      pid: int,
      checks: { type: 'object', additionalProperties: true },
      features: { type: 'object', additionalProperties: true },
    },
  },
  Readiness: {
    type: 'object',
    properties: { ready: { type: 'boolean' }, pid: int, mysql: { type: 'boolean' }, redis: { type: 'boolean' }, gateway: { type: 'boolean' } },
  },
  WxLoginRequest: {
    type: 'object',
    required: ['code'],
    properties: { code: text, nickName: text, avatarUrl: text },
  },
  PhoneLoginRequest: {
    type: 'object',
    required: ['code'],
    properties: { code: text },
  },
  RefreshRequest: {
    type: 'object',
    required: ['refreshToken'],
    properties: { refreshToken: { type: 'string', minLength: 40, maxLength: 256 } },
  },
  Account: {
    type: 'object',
    required: ['accountId', 'userId', 'status', 'linked'],
    properties: {
      accountId: int64,
      userId: int64,
      openid: nullableText,
      cellPhone: nullableText,
      name: nullableText,
      icon: nullableText,
      gender: int,
      email: nullableText,
      birthday: nullableText,
      province: nullableText,
      city: nullableText,
      intro: nullableText,
      linked: { type: 'boolean' },
      status: int,
      lastLoginTime: nullableText,
      createTime: nullableText,
    },
  },
  AccountStatus: {
    type: 'object',
    properties: { accountId: int64, status: int, linked: { type: 'boolean' }, createTime: nullableText },
  },
  LoginResult: {
    type: 'object',
    required: ['token', 'expiresIn', 'refreshToken', 'refreshExpiresIn', 'userInfo'],
    properties: {
      token: text,
      expiresIn: int,
      refreshToken: { ...nullableText },
      refreshExpiresIn: int,
      userInfo: ref('Account'),
    },
  },
  RefreshResult: {
    allOf: [ref('LoginResult')],
  },
  AuthConfigStatus: {
    type: 'object',
    properties: {
      wxConfigured: { type: 'boolean' },
      wxPayConfigured: { type: 'boolean' },
      tokenExpireSeconds: int,
      refreshExpireSeconds: int,
    },
  },
  LogoutRequest: {
    type: 'object',
    properties: { refreshToken: text },
  },
  LogoutResult: {
    type: 'object',
    properties: {
      loggedOut: { type: 'boolean' },
      refreshRevoked: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['chain', 'all', 'none'] }, chains: int },
      },
    },
  },
  CourseCard: {
    type: 'object',
    required: ['id', 'name', 'price', 'priceText', 'sectionNum'],
    properties: {
      id: int64,
      name: text,
      coverUrl: text,
      courseType: int,
      free: int,
      price: int,
      priceText: text,
      sectionNum: int,
      score: int,
      scoreText: { type: 'number' },
      mediaDuration: int,
    },
  },
  CoursePage: {
    type: 'object',
    properties: {
      total: int,
      pageNo: int,
      pageSize: int,
      list: { type: 'array', items: ref('CourseCard') },
    },
  },
  Teacher: {
    type: 'object',
    properties: { id: int64, name: text, icon: nullableText, intro: nullableText },
  },
  CatalogueNode: {
    type: 'object',
    properties: {
      id: int64,
      name: text,
      type: int,
      parentId: int64,
      mediaId: int64,
      videoId: int64,
      videoName: text,
      mediaDuration: int,
      trailer: { type: 'boolean' },
      playBack: { type: 'boolean' },
      livingStartTime: nullableText,
      livingEndTime: nullableText,
      children: { type: 'array', items: ref('CatalogueNode') },
    },
  },
  CourseDetail: {
    allOf: [
      ref('CourseCard'),
      {
        type: 'object',
        properties: {
          categories: {
            type: 'object',
            properties: { first: nullableText, second: nullableText, third: nullableText },
          },
          teachers: { type: 'array', items: ref('Teacher') },
          catalogues: { type: 'array', items: ref('CatalogueNode') },
          purchased: { type: 'boolean' },
          introduction: text,
          audience: text,
          validMonths: { ...int, nullable: true },
        },
      },
    ],
  },
  FavoriteCourseState: {
    type: 'object',
    required: ['saved'],
    properties: { saved: { type: 'boolean' } },
  },
  FavoriteCoursePage: {
    type: 'object',
    properties: {
      total: int,
      pageNo: int,
      pageSize: int,
      list: {
        type: 'array',
        items: {
          type: 'object',
          properties: { courseId: int64, name: text, coverUrl: text, savedAt: text },
        },
      },
    },
  },
  Category: {
    type: 'object',
    properties: {
      id: int64,
      name: text,
      parentId: int64,
      level: int,
      priority: int,
      children: { type: 'array', items: ref('Category') },
    },
  },
  HotKeywords: {
    type: 'object',
    properties: {
      list: { type: 'array', items: text },
      scored: {
        type: 'array',
        items: { type: 'object', properties: { keyword: text, score: int } },
      },
    },
  },
  MyCourse: {
    type: 'object',
    properties: {
      lessonId: int64,
      courseId: int64,
      courseName: text,
      coverUrl: text,
      status: int,
      learnedSections: int,
      totalSections: int,
      progressPercent: int,
      latestSectionId: int64,
      latestLearnTime: nullableText,
      expireTime: nullableText,
      expired: { type: 'boolean' },
    },
  },
  MyCoursePage: {
    type: 'object',
    properties: {
      total: int,
      pageNo: int,
      pageSize: int,
      list: { type: 'array', items: ref('MyCourse') },
    },
  },
  CourseProgress: {
    type: 'object',
    properties: {
      courseId: int64,
      lessonId: int64,
      status: int,
      learnedSections: int,
      totalSections: int,
      progressPercent: int,
      latestSectionId: int64,
      expireTime: nullableText,
      sections: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            sectionId: int64,
            moment: int,
            finished: { type: 'boolean' },
            finishTime: nullableText,
            updateTime: nullableText,
          },
        },
      },
    },
  },
  ReportProgressRequest: {
    type: 'object',
    required: ['courseId', 'sectionId', 'moment'],
    properties: {
      courseId: int64,
      sectionId: int64,
      moment: { type: 'integer', minimum: 0, maximum: 86400 },
      finished: { type: 'boolean', default: false },
    },
  },
  ReportProgressResult: {
    type: 'object',
    properties: {
      sectionId: int64,
      moment: int,
      finished: { type: 'boolean' },
      learnedSections: int,
      progressPercent: int,
    },
  },
  CartItem: {
    type: 'object',
    required: ['id', 'courseId', 'name', 'coverUrl', 'price', 'expired'],
    properties: {
      id: int64,
      courseId: int64,
      name: text,
      coverUrl: text,
      price: { ...int, description: '当前价格，单位分' },
      expired: { type: 'boolean', description: '已失效的课程无法结算' },
    },
  },
  OrderDetail: {
    type: 'object',
    properties: {
      id: int64,
      courseId: int64,
      name: text,
      coverUrl: text,
      price: int,
      priceText: text,
      realPayAmount: int,
      validDuration: int,
      courseExpireTime: nullableText,
      status: int,
    },
  },
  Order: {
    type: 'object',
    properties: {
      id: int64,
      status: int,
      message: text,
      totalAmount: int,
      realAmount: int,
      discountAmount: { type: 'number' },
      totalAmountText: text,
      realAmountText: text,
      payChannel: text,
      payOrderNo: int64,
      createTime: nullableText,
      payTime: nullableText,
      closeTime: nullableText,
      finishTime: nullableText,
      details: { type: 'array', items: ref('OrderDetail') },
    },
  },
  OrderPage: {
    type: 'object',
    properties: {
      total: int,
      pageNo: int,
      pageSize: int,
      list: { type: 'array', items: ref('Order') },
    },
  },
  CreateOrderRequest: {
    type: 'object',
    required: ['courseIds'],
    properties: {
      courseIds: { type: 'array', minItems: 1, maxItems: 20, items: int64 },
    },
  },
  CreateOrderResult: {
    allOf: [ref('Order'), { type: 'object', properties: { needPay: { type: 'boolean' } } }],
  },
  CloseOrderResult: {
    type: 'object',
    properties: { closed: { type: 'boolean' }, orderId: int64 },
  },
  Profile: {
    allOf: [
      ref('Account'),
      {
        type: 'object',
        properties: {
          missingFields: { type: 'array', items: text },
          legacy: {
            type: 'object',
            nullable: true,
            properties: {
              job: nullableText,
              district: nullableText,
              qq: nullableText,
              photo: nullableText,
              courseAmount: int,
            },
          },
        },
      },
    ],
  },
  UpdateProfileRequest: {
    type: 'object',
    properties: {
      name: { type: 'string', maxLength: 64 },
      icon: { type: 'string', maxLength: 512 },
      gender: { type: 'integer', enum: [0, 1, 2] },
      email: { type: 'string', maxLength: 255 },
      birthday: { type: 'string', maxLength: 10 },
      province: { type: 'string', maxLength: 32 },
      city: { type: 'string', maxLength: 32 },
      intro: { type: 'string', maxLength: 512 },
    },
  },
  UpdateProfileResult: {
    type: 'object',
    properties: {
      updated: { type: 'array', items: text },
      profile: ref('Profile'),
    },
  },
  PayReadiness: {
    type: 'object',
    properties: {
      configured: { type: 'boolean' },
      missing: { type: 'array', items: text },
      signType: text,
      notifyUrlConfigured: { type: 'boolean' },
    },
  },
  PrepayRequest: {
    type: 'object',
    required: ['orderId'],
    properties: { orderId: int64 },
  },
  PrepayResult: {
    type: 'object',
    properties: {
      orderId: int64,
      payOrderNo: int64,
      amount: int,
      payParams: {
        type: 'object',
        properties: {
          timeStamp: text,
          nonceStr: text,
          package: text,
          signType: text,
          paySign: text,
        },
      },
    },
  },
  PayStatus: {
    type: 'object',
    properties: {
      orderId: int64,
      orderStatus: int,
      payOrderNo: int64,
      payStatus: int,
      paySuccessTime: nullableText,
    },
  },
}

const document = {
  openapi: '3.0.3',
  info: {
    title: '天机学堂 MP BFF API',
    version: '1.0.0',
    description:
      '小程序专用 BFF。业务数据经 Java 网关访问 tj-course / tj-learning / tj-trade / tj-pay / tj-user / tj-search；' +
      'BFF 只保留小程序账号、刷新会话、限流和小程序资料等必要自有状态。',
  },
  servers: [
    { url: 'http://127.0.0.1:8080', description: '本地开发' },
    { url: 'http://mp-api.localhost', description: 'Kubernetes Ingress 本地环境' },
    { url: 'https://mp-api.example.com', description: '生产示例，请替换为 BFF 的已备案 HTTPS 域名' },
  ],
  tags: [
    { name: '运维', description: '健康、版本与运行状态' },
    { name: '认证', description: '小程序登录与 BFF 会话' },
    { name: '课程', description: '课程、目录、分类与推荐' },
    { name: '搜索', description: '搜索与热词' },
    { name: '学习', description: '我的课程与学习进度' },
    { name: '购物车', description: '列出、添加和移出课程' },
    { name: '订单', description: '下单、查询与关闭' },
    { name: '个人资料', description: '小程序资料与关联档案' },
    { name: '支付', description: '微信小程序支付' },
  ],
  paths,
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: '登录后返回的 MP BFF access token，直接放在 Authorization 头，不需要 Bearer 前缀。',
      },
    },
    schemas,
  },
}

await mkdir(dirname(output), { recursive: true })
await writeFile(output, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
console.log(`Generated ${output}`)

