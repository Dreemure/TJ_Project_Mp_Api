/**
 * 图形验证码（小程序登录前的人机校验）。
 *
 * <p>图片由 `captcha-image.ts` 用 Node 自带 zlib 手写 PNG（无原生依赖）；
 * 这里只负责 Redis 存取：一次性校验用 GETDEL，未校验的 5 分钟过期。
 */
import { randomBytes } from 'node:crypto';
import { getRedis } from '../db/redis.js';
import { AppError, toDependencyError } from '../utils/errors.js';
import { randomCaptchaCode, renderCaptchaImage } from './captcha-image.js';

const TTL_SECONDS = 300;
const KEY_PREFIX = 'mp:captcha:';

/** 生成一张验证码：id 用于校验，image 是可直接给 `<image>` 用的 base64 PNG。 */
export async function createCaptcha(): Promise<{
  captchaId: string;
  image: string;
  expiresIn: number;
}> {
  const code = randomCaptchaCode();
  const captchaId = randomBytes(9).toString('base64url');
  const redis = getRedis();
  try {
    if (redis.status === 'wait') await redis.connect();
    await redis.set(`${KEY_PREFIX}${captchaId}`, code, 'EX', TTL_SECONDS);
  } catch (e) {
    throw toDependencyError(e, 'Redis');
  }
  return {
    captchaId,
    image: `data:image/png;base64,${renderCaptchaImage(code).toString('base64')}`,
    expiresIn: TTL_SECONDS,
  };
}

/** 校验并立即销毁；错误统一抛 400，前端可以直接展示 msg。 */
export async function verifyCaptcha(captchaId: string, captchaCode: string): Promise<void> {
  const redis = getRedis();
  let expected: string | null = null;
  try {
    if (redis.status === 'wait') await redis.connect();
    expected = await redis.getdel(`${KEY_PREFIX}${captchaId}`);
  } catch (e) {
    throw toDependencyError(e, 'Redis');
  }
  if (expected === null || expected !== captchaCode.trim()) {
    throw AppError.badRequest('图形验证码错误或已过期');
  }
}
