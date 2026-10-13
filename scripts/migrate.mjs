/**
 * 迁移执行器：把 db/migrations/*.sql 按文件名顺序执行。
 *
 * 为什么需要它而不是让使用者手敲 `mysql < file`：
 *   1. 环境变量（host/port/user/password）已经在 .env 里了，
 *      让使用者再拼一次命令行很容易连错库；
 *   2. 脚本可以**先检查库是否存在**，给出"tj_user 不存在"这种明确提示，
 *      而不是 mysql 客户端那句 `Unknown database 'tj_user'`；
 *   3. 可以顺带做**执行后校验**（表真的建出来了吗），避免"命令成功了但没生效"。
 *
 * 用法：
 *   node scripts/migrate.mjs            # 执行全部迁移
 *   node scripts/migrate.mjs --dry-run  # 只打印将执行的语句
 *
 * ⚠️ 迁移脚本只允许 CREATE TABLE IF NOT EXISTS / CREATE INDEX 这类**加性**变更。
 * 本项目约定"写操作只碰自己负责的表"，绝不允许修改 Java 侧既有表结构。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { config as loadDotenv } from 'dotenv';

loadDotenv();

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_DIR = join(__dirname, '..', 'db', 'migrations');

const dryRun = process.argv.includes('--dry-run');

const connection = {
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  connectTimeout: 5000,
  // 迁移是"一次执行多条语句"的场景，必须开 multipleStatements。
  // 业务连接池里**不要**开（见 src/db/mysql.ts 的注释），这里是一次性脚本，安全。
  multipleStatements: true,
};

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

async function main() {
  log(`迁移目录：${MIGRATION_DIR}`);
  log(`目标：${connection.user}@${connection.host}:${connection.port}${dryRun ? '（dry-run）' : ''}`);

  const files = readdirSync(MIGRATION_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  if (files.length === 0) {
    log('没有找到任何 .sql 迁移文件');
    return;
  }

  let conn;
  try {
    conn = await mysql.createConnection({ ...connection, multipleStatements: true });
  } catch (e) {
    log(`\n❌ 无法连接 MySQL：${e.code ?? ''} ${e.message}`);
    log('   请确认 MySQL 容器已启动，且 .env 里的 MYSQL_HOST/PORT/USER/PASSWORD 正确。');
    process.exitCode = 1;
    return;
  }

  try {
    // 先看库在不在 —— 迁移脚本第一句就是 USE `tj_user`，
    // 库不存在时报的错很含糊，这里提前给出明确结论
    const requiredDbs = ['tj_user'];
    const [rows] = await conn.query('SHOW DATABASES');
    const existing = new Set(rows.map((r) => Object.values(r)[0]));
    const missing = requiredDbs.filter((db) => !existing.has(db));
    if (missing.length > 0) {
      log(`\n❌ 缺少数据库：${missing.join(', ')}`);
      log('   本项目**只新建自己的表**，不负责创建 Java 侧的库。');
      log('   请先导入 TJ_Project_Api/db/schema.sql，或启动完整的 docker compose。');
      process.exitCode = 1;
      return;
    }
    log(`✅ 依赖的库存在：${requiredDbs.join(', ')}`);

    for (const file of files) {
      const sql = readFileSync(join(MIGRATION_DIR, file), 'utf8');
      log(`\n── 执行 ${file} ──────────────────────────────────────`);
      if (dryRun) {
        log(sql);
        continue;
      }
      await conn.query(sql);
      log(`✅ ${file} 执行完成`);
    }

    if (dryRun) return;

    // 执行后校验：把该有的表列出来，避免"命令成功但表没建出来"
    log('\n── 校验（tj_user 下本服务的表）────────────────────');
    const [tables] = await conn.query(
      "SELECT TABLE_NAME, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'tj_user' AND TABLE_NAME LIKE 'mp\\_%' ORDER BY TABLE_NAME"
    );
    if (tables.length === 0) {
      log('⚠️ 没有查到 mp_ 前缀的表，迁移可能没有生效');
      process.exitCode = 1;
      return;
    }
    for (const t of tables) {
      const [cols] = await conn.query(
        'SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        ['tj_user', t.TABLE_NAME]
      );
      log(`  ✅ ${t.TABLE_NAME}（${cols[0].c} 列）— ${t.TABLE_COMMENT}`);
    }
    log('\n迁移完成。');
  } catch (e) {
    log(`\n❌ 迁移失败：${e.code ?? ''} ${e.message}`);
    process.exitCode = 1;
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  log(`❌ 未预期错误：${e?.stack ?? e}`);
  process.exit(1);
});
