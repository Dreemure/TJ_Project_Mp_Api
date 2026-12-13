import { Elysia, t } from 'elysia';
import { contextPlugin } from '../middleware/context.js';
import { authGuard } from '../middleware/auth.js';
import { gatewayRequest } from '../services/gateway.service.js';
import { getGatewayToken } from '../services/gateway-token.service.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

import { forwardAiAudio } from '../services/aigc-audio.service.js';
import { AI_ANSWER_TIMEOUT_MS, acquireAiAnswerSlot } from '../services/aigc-queue.service.js';

const id = t.String({ pattern: '^[a-f0-9-]{36}$' });
const question = t.Object({
  sessionId: id,
  question: t.String({ minLength: 1, maxLength: 4000 }),
  regenerateMessageId: t.Optional(id),
});

async function openAnswer(userId: string, body: typeof question.static, signal: AbortSignal) {
  const release = await acquireAiAnswerSlot(signal);
  const upstreamSignal = AbortSignal.any([signal, AbortSignal.timeout(AI_ANSWER_TIMEOUT_MS)]);
  try {
    const response = await fetch(env.gateway.baseUrl.replace(/\/+$/, '') + '/aigc/chat', {
      method: 'POST',
      headers: { authorization: await getGatewayToken(userId), 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: upstreamSignal,
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
      const error = await response.json().catch(() => ({})) as { code?: number; msg?: string };
      if (error.code === 409) throw AppError.conflict(error.msg ?? '已有回复正在生成');
      if (error.code === 429) throw AppError.tooManyRequests(error.msg ?? '调用额度已用完', 60);
      throw AppError.dependency(error.msg ?? '学习助手暂不可用');
    }
    return { response, body: response.body, release, signal: upstreamSignal };
  } catch (error) {
    await release();
    throw error;
  }
}

export const aigcRoutes = new Elysia({ prefix: '/api/aigc', tags: ['学习助手'] })
  .use(contextPlugin).use(authGuard)
  .get('/capabilities', async ({ userId, reply }) => reply(await gatewayRequest('/aigc/capabilities', { userId })))
  .post('/audio/stt', async ({ userId, body, reply }) => {
    const form = new FormData();
    form.append('audioFile', body.audioFile, body.audioFile.name);
    const response = await forwardAiAudio(userId, '/audio/stt', form);
    const result = await response.json() as { code: number; msg?: string; data: string };
    if (result.code !== 200) throw AppError.dependency(result.msg ?? '语音识别失败');
    return reply(result.data);
  }, { body: t.Object({ audioFile: t.File({ maxSize: '10m' }) }) })
  .post('/audio/speech', async ({ userId, body }) => {
    const response = await forwardAiAudio(userId, '/audio/tts-stream', body.text);
    if (!response.headers.get('content-type')?.startsWith('audio/')) throw AppError.dependency('语音合成失败');
    return new Response(response.body, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'private, no-store' } });
  }, { body: t.Object({ text: t.String({ minLength: 1, maxLength: 4000 }) }) })
  .post('/session', async ({ userId, reply }) => reply(await gatewayRequest('/aigc/session', { userId, method: 'POST' })))
  .get('/history', async ({ userId, reply }) => reply(await gatewayRequest('/aigc/session/history', { userId })))
  .get('/session/:id', async ({ userId, params, reply }) => reply(await gatewayRequest('/aigc/session/' + params.id, { userId })), { params: t.Object({ id }) })
  .put('/session/:id/feedback', async ({ userId, params, body, reply }) => reply(await gatewayRequest(
    '/aigc/session/' + params.id + '/feedback', { userId, method: 'PUT', body },
  )), { params: t.Object({ id }), body: t.Object({
    messageId: id, vote: t.Union([t.Literal('up'), t.Literal('down'), t.Literal('report'), t.Literal('clear')]),
  }) })
  .delete('/session/:id', async ({ userId, params, reply }) => reply(await gatewayRequest('/aigc/session/history', { userId, method: 'DELETE', query: { sessionId: params.id } })), { params: t.Object({ id }) })
  .put('/session/:id', async ({ userId, params, body, reply }) => reply(await gatewayRequest('/aigc/session/history', { userId, method: 'PUT', query: { sessionId: params.id, title: body.title } })), { params: t.Object({ id }), body: t.Object({ title: t.String({ minLength: 1, maxLength: 80 }) }) })
  .post('/stop', async ({ userId, body, reply }) => reply(await gatewayRequest('/aigc/chat/stop', { userId, method: 'POST', query: { sessionId: body.sessionId } })), { body: t.Object({ sessionId: id }) })
  .post('/stream', async ({ userId, body, request }) => {
    const upstream = await openAnswer(userId, body, request.signal);
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    // 直到整个响应结束或取消，才把并发名额还给下一位。
    void upstream.body.pipeTo(stream.writable, { signal: upstream.signal })
      .catch(() => undefined)
      .finally(upstream.release);
    return new Response(stream.readable, { headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'private, no-store, no-transform',
      'x-accel-buffering': 'no',
    } });
  }, { body: question })
  .post('/answer', async ({ userId, body, reply, request }) => {
    const upstream = await openAnswer(userId, body, request.signal);
    const source = await upstream.response.text().finally(upstream.release);
    let content = '', stopped = false;
    const tools: unknown[] = [];
    let messageId: unknown;
    let references: unknown = [];
    for (const frame of source.replace(/\r\n/g, '\n').split('\n\n')) {
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const event = JSON.parse(data) as { eventType: string; eventData: unknown };
      if (event.eventType === 'error') throw AppError.dependency(String(event.eventData));
      if (event.eventType === 'data') content += String(event.eventData);
      if (event.eventType === 'param') tools.push(event.eventData);
      if (event.eventType === 'message') messageId = event.eventData;
      if (event.eventType === 'references') references = event.eventData;
      if (event.eventType === 'stop') stopped = true;
    }
    if (!stopped) throw AppError.dependency('回复中断，请查看会话历史');
    return reply({ content, tools, messageId, references });
  }, { body: question });
