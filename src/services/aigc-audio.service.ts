import { env } from '../config/env.js';
import { getGatewayToken } from './gateway-token.service.js';
import { AppError } from '../utils/errors.js';

export async function forwardAiAudio(userId: string, path: '/audio/stt' | '/audio/tts-stream', body: FormData | string): Promise<Response> {
  const headers: Record<string, string> = { authorization: await getGatewayToken(userId) };
  if (typeof body === 'string') headers['content-type'] = 'text/plain; charset=utf-8';
  const response = await fetch(env.gateway.baseUrl.replace(/\/+$/, '') + '/aigc' + path, {
    method: 'POST', headers, body, signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { msg?: string };
    throw AppError.dependency(error.msg ?? '语音服务暂不可用');
  }
  return response;
}
