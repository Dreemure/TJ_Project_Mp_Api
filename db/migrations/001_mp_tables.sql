-- ============================================================================
-- 小程序 BFF —— **只新建自己的表**，不修改任何既有表结构。
-- ----------------------------------------------------------------------------
-- 为什么需要建表（而不是复用既有表）：
--   核对过 `db/schema.sql`：
--     · `tj_user.user` 只有 (id, username, cell_phone, password, type, status, ...)，
--       **没有 openid / unionid 字段**；
--     · `tj_user.user.cell_phone` 是 `NOT NULL` 且与 type 组成唯一键，
--       微信登录拿不到手机号时**没法**安全地插一条记录；
--     · `username` 也是 NOT NULL + 唯一键。
--   也就是说：想在小程序侧独立做"openid 登录"，就必须有自己的账号表。
--   为了不越界改别人的表，这里新建 `mp_account`；
--   与 Java 侧账号体系的关系用 `link_user_id` 表达（按手机号**只读**匹配），
--   匹配不到就纯小程序账号 —— 这正是用户拍板的"独立负责小程序全部业务"。
--
-- ⚠️ 本脚本必须在 MySQL 容器启动后执行。未执行时服务能正常启动，
--    但登录/下单类接口会报 "Table 'tj_user.mp_account' doesn't exist"，
--    会被 /health 归类为"依赖/迁移未完成"，不是代码 bug。
--
-- ⚠️ **前置条件：`tj_user` 库必须已存在**。本脚本第 28 行是 `USE \`tj_user\``，
--    它只建自己的表、**不建库**（正常部署里那个库由 Java 侧的
--    `TJ_Project_Api/db/schema.sql` 创建）。
--    在**全新的 MySQL** 上直接跑本脚本会以
--    `ERROR 1049 (42000): Unknown database 'tj_user'` 失败 ——
--    这个坑是在按 CI 的参数实跑一遍时才暴露的（README 式的执行方式漏写了这一步）。
--
-- 执行方式（全新环境，两条都要）：
--   mysql -h127.0.0.1 -P3306 -uroot -proot -e \
--     "CREATE DATABASE IF NOT EXISTS \`tj_user\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;"
--   mysql -h127.0.0.1 -P3306 -uroot -proot < db/migrations/001_mp_tables.sql
-- 或（容器内）：
--   docker exec <mysql容器> mysql -uroot -proot -e \
--     'CREATE DATABASE IF NOT EXISTS `tj_user` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;'
--   docker exec -i <mysql容器> mysql -uroot -proot < db/migrations/001_mp_tables.sql
--
-- ⚠️ 建库时的排序规则要与 Java 侧 schema.sql 一致（`utf8mb4_0900_ai_ci`）。
--    MySQL 的 `CREATE DATABASE IF NOT EXISTS` 是"已存在就完全不动"，**谁先建谁定调** ——
--    若这里用了别的排序规则，之后 Java 的 schema.sql 再跑就成了空操作，
--    整个库的排序规则与本项目其它环境不一致，影响的是"按手机号匹配 Java 账号"
--    这类跨库字符串比较的语义。
--
-- 幂等：全部使用 CREATE TABLE IF NOT EXISTS，可重复执行。
-- ============================================================================

USE `tj_user`;

-- ---------------------------------------------------------------------------
-- 小程序账号表
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `mp_account` (
  `id` bigint NOT NULL COMMENT '小程序账号id（雪花，由应用侧生成）',
  `openid` varchar(64) DEFAULT NULL COMMENT '微信小程序 openid；手机号登录时可能为空',
  `unionid` varchar(64) DEFAULT NULL COMMENT '开放平台 unionid，小程序绑定开放平台后才有',
  `cell_phone` varchar(11) DEFAULT NULL COMMENT '手机号；未授权时为空',
  `name` varchar(64) DEFAULT NULL COMMENT '昵称（微信昵称或用户自填）',
  `icon` varchar(512) DEFAULT NULL COMMENT '头像地址',
  `gender` tinyint NOT NULL DEFAULT '0' COMMENT '性别：0-未知，1-男，2-女',
  -- 下面几列刻意与 `tj_user.user_detail` 同名同义：
  -- 将来若要把小程序账号"归并"进主账号体系，字段名对得上，迁移脚本不用做映射表。
  `email` varchar(255) DEFAULT NULL COMMENT '邮箱',
  `birthday` date DEFAULT NULL COMMENT '生日',
  `province` varchar(32) DEFAULT NULL COMMENT '省',
  `city` varchar(32) DEFAULT NULL COMMENT '市',
  `intro` varchar(512) DEFAULT NULL COMMENT '个人介绍',
  `link_user_id` bigint DEFAULT NULL COMMENT '按手机号只读匹配到的 tj_user.user.id；NULL 表示纯小程序账号',
  `status` tinyint NOT NULL DEFAULT '1' COMMENT '账号状态：0-禁用，1-正常',
  `last_login_time` datetime DEFAULT NULL COMMENT '最近一次登录时间',
  `create_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `update_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (`id`),
  -- ⚠️ MySQL 的唯一索引允许多个 NULL，所以"手机号登录时 openid 为空"不会互相冲突；
  --    反过来，同一个 openid 也只能有一行（并发首登时靠它兜住重复插入）。
  UNIQUE KEY `uk_mp_openid` (`openid`),
  UNIQUE KEY `uk_mp_cell_phone` (`cell_phone`),
  KEY `idx_mp_link_user` (`link_user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='小程序账号表（本服务独立维护）';

-- ---------------------------------------------------------------------------
-- 这里**曾经**有 `mp_sign_key`（请求签名公钥登记表），已随
-- "小程序端不做请求签名"的决策删除（论证见 docs/why-no-request-signing.md）。
-- 如果你的库里已经有这张表，可以直接删掉；留着也不影响运行 ——
-- 应用代码里已经没有任何一句 SQL 会读它。
--   DROP TABLE IF EXISTS `tj_user`.`mp_sign_key`;
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 支付单与订单的桥接不需要新表：
--   tj_pay.pay_order  已有 biz_order_no / pay_order_no / status / expand_json 等字段，
--                     `expand_json` 正好用来存 openid 与 prepay_id，不必加列。
--   tj_trade.order    已有 status 1~6 全生命周期。
-- 热门搜索词不建表：用 Redis 有序集合 `mp:search:hot` 计数，天然带"随时间衰减"的
-- 可能性（可按周轮换 key），比建表 + 定时任务简单得多，Redis 挂了还有代码内兜底词表。
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 校验（执行后应返回 1 行）
-- ---------------------------------------------------------------------------
-- SHOW TABLES LIKE 'mp_account';
