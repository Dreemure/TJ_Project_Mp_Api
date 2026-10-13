/**
 * 个人资料：查询与修改。
 *
 * ── 数据归属（这是最容易做错的地方）──
 * 资料分成两部分：
 *   1. **小程序侧自己的字段**（昵称/头像/性别/邮箱/生日/省市/简介）
 *      → 存在 `tj_user.mp_account`（本服务自己的表），读写都在这里；
 *   2. **Java 侧学员档案**（`tj_user.user_detail` 的 job/photo/district/qq 等）
 *      → 只读，用于补齐小程序没存的字段。
 *
 * 为什么修改只写 mp_account、不去写 user_detail：
 *   项目约定"写操作只碰自己负责的表"。改 `user_detail` 会与 Java 侧
 *   后台管理功能形成双向写入，很快就没人能说清"这个昵称是谁改的"。
 *   代价是老学员在小程序里改了昵称，Protal 端看不到 —— 这是**已知且接受**的边界，
 *   写在 docs/diff-vs-java.md 里，需要打通时应由用户决定由哪一侧做单向同步。
 *
 * ⚠️ 可更新字段必须走**白名单**。把前端传来的对象直接拼成 `SET a=?, b=?`
 * 是最典型的注入/越权路径（能改 `status`、`link_user_id` 甚至 `id`）。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { type SqlParam, execute, queryOne } from '../db/mysql.js';
import { toIdOrNull, toNumber, toStr } from '../utils/cast.js';
import { AppError } from '../utils/errors.js';
import { type AccountView, findAccountById, toAccountView } from './auth.service.js';

/**
 * 允许客户端修改的字段白名单。
 * 每项包含：列名、校验/归一函数、错误提示。
 * 新增可改字段必须在这里登记 —— 只改 route 的 TypeBox schema 是不够的，
 * 那样会出现"接口接受了但库里没改"的静默失败。
 */
const UPDATABLE_FIELDS = {
  name: {
    column: 'name',
    normalize: (v: unknown): string | null => {
      const s = typeof v === 'string' ? v.trim() : '';
      if (s === '') return null; // 允许清空
      if (s.length > 64) throw AppError.badRequest('昵称最长 64 个字符');
      return s;
    },
  },
  icon: {
    column: 'icon',
    normalize: (v: unknown): string | null => {
      const s = typeof v === 'string' ? v.trim() : '';
      if (s === '') return null;
      if (s.length > 512) throw AppError.badRequest('头像地址过长');
      // 只允许 http(s) —— 挡掉 javascript:/data: 这类会在前端造成 XSS 的协议
      if (!/^https?:\/\//i.test(s)) throw AppError.badRequest('头像地址必须是 http(s) 链接');
      return s;
    },
  },
  gender: {
    column: 'gender',
    normalize: (v: unknown): number => {
      const n = Number(v);
      if (![0, 1, 2].includes(n)) throw AppError.badRequest('性别只能是 0(未知)/1(男)/2(女)');
      return n;
    },
  },
  email: {
    column: 'email',
    normalize: (v: unknown): string | null => {
      const s = typeof v === 'string' ? v.trim() : '';
      if (s === '') return null;
      // 只做最基本的形态校验。**不**追求完备的 RFC 5322 正则：
      // 那种正则既难维护又会误杀合法地址，真正的验证手段是发确认邮件。
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 255) {
        throw AppError.badRequest('邮箱格式不正确');
      }
      return s;
    },
  },
  birthday: {
    column: 'birthday',
    normalize: (v: unknown): string | null => {
      const s = typeof v === 'string' ? v.trim() : '';
      if (s === '') return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw AppError.badRequest('生日格式应为 YYYY-MM-DD');
      const ts = new Date(`${s}T00:00:00`).getTime();
      if (!Number.isFinite(ts)) throw AppError.badRequest('生日不是合法日期');
      if (ts > Date.now()) throw AppError.badRequest('生日不能是未来日期');
      return s;
    },
  },
  province: {
    column: 'province',
    normalize: (v: unknown): string | null => {
      const s = typeof v === 'string' ? v.trim() : '';
      return s === '' ? null : s.slice(0, 32);
    },
  },
  city: {
    column: 'city',
    normalize: (v: unknown): string | null => {
      const s = typeof v === 'string' ? v.trim() : '';
      return s === '' ? null : s.slice(0, 32);
    },
  },
  intro: {
    column: 'intro',
    normalize: (v: unknown): string | null => {
      const s = typeof v === 'string' ? v.trim() : '';
      if (s === '') return null;
      if (s.length > 512) throw AppError.badRequest('个人介绍最长 512 个字符');
      return s;
    },
  },
} as const;

type UpdatableKey = keyof typeof UPDATABLE_FIELDS;

export interface ProfileView extends AccountView {
  /** 只读：来自 Java 侧 user_detail 的补充字段（未关联主账号时为 null） */
  legacy: {
    job: string | null;
    district: string | null;
    qq: string | null;
    photo: string | null;
    courseAmount: number;
  } | null;
}

/**
 * 读取个人资料。
 *
 * 关联到主账号（`link_user_id` 非空）时顺带把 `user_detail` 的可读字段带上；
 * 查不到**不报错**（老师/员工账号可能没有 user_detail 行），
 * 只是 legacy 为 null —— 资料页不该因为一个附属表缺失就整页打不开。
 * ⚠️ `user_detail` **没有 deleted 列**。
 */
export async function getProfile(accountId: string): Promise<ProfileView> {
  const account = await findAccountById(accountId);
  if (!account) throw AppError.unauthorized('账号不存在，请重新登录');
  const view = toAccountView(account);

  const legacyId = toIdOrNull(account.link_user_id);
  if (legacyId === null) return { ...view, legacy: null };

  const detail = await queryOne<RowDataPacket>(
    'user',
    'SELECT job, district, qq, photo, course_amount FROM user_detail WHERE id = ? LIMIT 1',
    [legacyId]
  );
  if (!detail) return { ...view, legacy: null };

  return {
    ...view,
    legacy: {
      job: toStr(detail.job),
      district: toStr(detail.district),
      qq: toStr(detail.qq),
      photo: toStr(detail.photo),
      courseAmount: toNumber(detail.course_amount),
    },
  };
}

export interface UpdateProfileResult {
  updated: string[];
  profile: ProfileView;
}

/**
 * 更新个人资料。
 *
 * 只更新**显式传了**的字段（`undefined` 跳过，`null`/`''` 表示清空）——
 * 这一点很重要：如果无脑把所有字段都写一遍，
 * 一个只想改昵称的请求会把头像、生日全清掉（经典的 PATCH vs PUT 语义混淆）。
 * 所以这里实现的是 PATCH 语义，虽然 HTTP 方法用 PUT 更常见（前端习惯），
 * 但**语义按 PATCH 处理**并在文档里写明。
 */
export async function updateProfile(accountId: string, patch: Record<string, unknown>): Promise<UpdateProfileResult> {
  const sets: string[] = [];
  const params: SqlParam[] = [];
  const updated: string[] = [];

  for (const key of Object.keys(patch) as UpdatableKey[]) {
    const field = UPDATABLE_FIELDS[key];
    if (!field) {
      // 明确报错而不是忽略：传了 `status: 0` 这种字段却"成功返回"会让人以为改成功了
      throw AppError.badRequest(`不支持修改字段 "${key}"`);
    }
    if (patch[key] === undefined) continue;
    sets.push(`${field.column} = ?`);
    params.push(field.normalize(patch[key]));
    updated.push(key);
  }

  if (sets.length === 0) throw AppError.badRequest('没有需要更新的字段');

  params.push(accountId);
  // 列名来自上面的白名单常量（编译期封闭集合），值一律走占位符 —— 没有注入面
  await execute('user', `UPDATE mp_account SET ${sets.join(', ')}, update_time = NOW() WHERE id = ?`, params);

  return { updated, profile: await getProfile(accountId) };
}

/**
 * 只读地取一次主账号档案，用于"学习中心"展示班级/岗位等信息。
 * 单独导出是因为学习页和资料页都需要，避免两处各写一份 SQL。
 */
export async function legacyProfileOf(linkUserId: string | null): Promise<ProfileView['legacy']> {
  if (!linkUserId) return null;
  const detail = await queryOne<RowDataPacket>(
    'user',
    'SELECT job, district, qq, photo, course_amount FROM user_detail WHERE id = ? LIMIT 1',
    [linkUserId]
  );
  if (!detail) return null;
  return {
    job: toStr(detail.job),
    district: toStr(detail.district),
    qq: toStr(detail.qq),
    photo: toStr(detail.photo),
    courseAmount: toNumber(detail.course_amount),
  };
}

/** 供将来做"资料完整度"提示用：返回缺失的字段名 */
export function missingProfileFields(profile: ProfileView): string[] {
  const missing: string[] = [];
  if (!profile.name) missing.push('name');
  if (!profile.icon) missing.push('icon');
  if (!profile.cellPhone) missing.push('cellPhone');
  if (!profile.birthday) missing.push('birthday');
  return missing;
}
