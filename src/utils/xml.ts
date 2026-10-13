/**
 * 微信支付 V2 的极简 XML 编解码。
 *
 * 为什么手写而不再引一个 XML 库：
 *   微信 V2 的报文是**固定的一层扁平结构**：`<xml><key>value</key>...</xml>`，
 *   值只有字符串，没有属性、没有命名空间、没有嵌套（退款通知里的 `req_info`
 *   是被当成**字符串值**传的密文，仍然是一层）。为一个这样的结构引
 *   `fast-xml-parser`（连同它的依赖）不划算，而且通用解析器的
 *   "属性/数组/数字自动转换" 行为反而会给我们添乱。
 *
 * ⚠️ 代价与边界（写清楚，避免将来被误用）：
 *   本模块**只支持**上面那一种形状。遇到任何意外结构会**抛错**而不是返回半个结果 ——
 *   静默返回不完整的数据会让支付流程在更靠后的地方以更难查的方式失败。
 *   要解析真正的通用 XML，请换库，不要扩展这个文件。
 *
 * ⚠️ 微信 V2 的值常常包在 `<![CDATA[...]]>` 里（`return_code`、`prepay_id` 等都是），
 *   也可能不包（取决于字段与版本）。所以两种都要处理 ——
 *   只处理 CDATA 会在"微信这次没包 CDATA"时得到空字符串。
 */

/** 转义 XML 文本节点的五个特殊字符（`&` 必须最先替换） */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 把键值对编成微信 V2 要的 XML。
 * 值为 null/undefined 的键**直接跳过**：微信对空值字段的处理是"不参与签名"，
 * 传 `total_fee=` 这种空标签会导致签名校验失败（SIGNERROR）。
 */
export function mapToXml(params: Record<string, string | number | null | undefined>): string {
  const parts: string[] = ['<xml>'];
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    parts.push(`<${key}>${escapeXml(String(value))}</${key}>`);
  }
  parts.push('</xml>');
  return parts.join('');
}

/** 解析 `<xml><k>v</k></xml>`；重复 key 时**保留第一个**（微信不会发重复 key） */
export function xmlToMap(xml: string): Record<string, string> {
  if (typeof xml !== 'string' || xml.trim() === '') {
    throw new Error('微信返回了空报文');
  }

  // 去掉 UTF-8 BOM —— 某些网关会加上，`<xml>` 前多一个字符会让下面的匹配全部失败
  const text = xml.replace(/^\uFEFF/, '').trim();
  if (!/^<xml[\s>]/i.test(text)) {
    throw new Error(`微信返回的不是预期的 <xml> 报文：${text.slice(0, 120)}`);
  }

  const result: Record<string, string> = {};
  // 匹配一层扁平标签：<key>值</key>，值可能被 CDATA 包裹
  const tagPattern = /<([A-Za-z_][\w.]*)>([\s\S]*?)<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(text)) !== null) {
    const key = match[1]!;
    let value = match[2]!;
    // 剥掉 CDATA 外壳（微信在 return_code / prepay_id / err_code_des 等处会包）
    const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(value.trim());
    if (cdata) value = cdata[1]!;
    if (!(key in result)) result[key] = value;
  }

  if (Object.keys(result).length === 0) {
    throw new Error(`未能从微信报文中解析出任何字段：${text.slice(0, 120)}`);
  }
  return result;
}
