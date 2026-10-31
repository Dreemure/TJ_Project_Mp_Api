/**
 * 个人资料 BFF。
 *
 * MP 自己的昵称/头像等字段属于小程序账号域，保留在 mp_account；
 * 已关联 Java 学员账号时，通过 tj-user 读取主账号档案，不再直接读 user_detail。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, type SqlParam } from '../db/mysql.js';
import { findAccountById, toAccountView, type AccountView } from '../services/auth.service.js';
import { gatewayRequest } from '../services/gateway.service.js';
import { AppError } from '../utils/errors.js';
import { toIdOrNull } from '../utils/cast.js';

interface JavaUserDetail {
  job?: string;
  district?: string;
  qq?: string;
  photo?: string;
  intro?: string;
  email?: string;
  province?: string;
  city?: string;
  gender?: number;
}

export interface ProfileView extends AccountView {
  legacy: {
    job: string | null;
    district: string | null;
    qq: string | null;
    photo: string | null;
    courseAmount: number;
  } | null;
}

const UPDATABLE_FIELDS = {
  name: 'name',
  icon: 'icon',
  gender: 'gender',
  email: 'email',
  birthday: 'birthday',
  province: 'province',
  city: 'city',
  intro: 'intro',
} as const;

type UpdatableKey = keyof typeof UPDATABLE_FIELDS;

function normalize(key: UpdatableKey, value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (key === 'gender') {
    const n = Number(value);
    if (![0, 1, 2].includes(n)) throw AppError.badRequest('性别只能是 0/1/2');
    return n;
  }
  const text = String(value).trim();
  if (text === '') return null;
  if (key === 'icon' && !/^https?:\/\//i.test(text)) {
    throw AppError.badRequest('头像地址必须是 http(s) 链接');
  }
  if (key === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
    throw AppError.badRequest('邮箱格式不正确');
  }
  if (key === 'birthday' && !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw AppError.badRequest('生日格式应为 YYYY-MM-DD');
  }
  const limits: Record<UpdatableKey, number> = {
    name: 64,
    icon: 512,
    gender: 1,
    email: 255,
    birthday: 10,
    province: 32,
    city: 32,
    intro: 512,
  };
  return text.slice(0, limits[key]);
}

async function loadLegacy(userId: string | null): Promise<ProfileView['legacy']> {
  if (!userId) return null;
  try {
    const detail = await gatewayRequest<JavaUserDetail>('/user/v2/users/me', { userId });
    if (!detail) return null;
    return {
      job: detail.job ?? null,
      district: detail.district ?? null,
      qq: detail.qq ?? null,
      photo: detail.photo ?? null,
      courseAmount: 0,
    };
  } catch {
    // 个人档案属于可选补充信息，上游不可用不应让资料页整体失败。
    return null;
  }
}

export async function getProfile(accountId: string): Promise<ProfileView> {
  const account = await findAccountById(accountId);
  if (!account) throw AppError.unauthorized('账号不存在，请重新登录');
  const view = toAccountView(account);
  const linkedId = toIdOrNull(account.link_user_id);
  const legacy = await loadLegacy(linkedId);
  return { ...view, legacy };
}

export interface UpdateProfileResult {
  updated: string[];
  profile: ProfileView;
}

/**
 * 更新 MP 自有资料字段。
 *
 * 这是 BFF 唯一保留的业务表写入：mp_account 是小程序身份域，
 * Java 的 user_detail 不使用同一套微信资料模型。
 */
export async function updateProfile(
  accountId: string,
  patch: Record<string, unknown>,
): Promise<UpdateProfileResult> {
  const sets: string[] = [];
  const params: SqlParam[] = [];
  const updated: string[] = [];

  for (const key of Object.keys(patch) as UpdatableKey[]) {
    if (!(key in UPDATABLE_FIELDS)) throw AppError.badRequest(`不支持修改字段 "${key}"`);
    if (patch[key] === undefined) continue;
    sets.push(`${UPDATABLE_FIELDS[key]} = ?`);
    params.push(normalize(key, patch[key]));
    updated.push(key);
  }
  if (sets.length === 0) throw AppError.badRequest('没有需要更新的字段');

  params.push(accountId);
  await execute(
    'user',
    `UPDATE mp_account SET ${sets.join(', ')}, update_time = NOW() WHERE id = ?`,
    params,
  );
  return { updated, profile: await getProfile(accountId) };
}

export function missingProfileFields(profile: ProfileView): string[] {
  const missing: string[] = [];
  if (!profile.name) missing.push('name');
  if (!profile.icon) missing.push('icon');
  if (!profile.cellPhone) missing.push('cellPhone');
  if (!profile.birthday) missing.push('birthday');
  return missing;
}

/** 保留导出名，避免其它模块未来引用时再次复制数据层逻辑。 */
export async function legacyProfileOf(userId: string | null): Promise<ProfileView['legacy']> {
  return loadLegacy(userId);
}

