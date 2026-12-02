import { normalizeAllowedOrigin } from './cors-origin.js';

/**
 * 解析「前台登录态回跳兜底」允许的目标地址（纯函数，不读写任何外部状态）。
 *
 * 设计理由（安全）：
 * - @waline/client 唯一认的登录态同步通道是目标页 URL 上的 `?token=`，
 *   回跳等价于把管理员 JWT 短暂放进地址栏。若目标可被任意指定，就会同时造成
 *   开放重定向与 JWT 泄露（`/ui/login?redirect=https://evil.com`）。
 *   因此目标必须在服务端按白名单逐一校验，只把令牌传给已配置的可信站点。
 * - 白名单为空时直接返回 null 禁用兜底：安全优先，宁可退回手工登录方案。
 * - 拒绝非 http(s) 协议、URL 内嵌 credential、以及 api 域自身 origin
 *   （避免循环回跳、避免把 JWT 留在管理域）。
 * - 桌面端 window.open 不带 redirect 参数，且 Referer 常因
 *   strict-origin-when-cross-origin 只剩 origin（如 https://zhang.ge/）；
 *   这仍可用，因为 WALINE_USER 是域级 localStorage，回跳同域首页即可完成同步。
 */
export function resolveSafeRedirect(
  candidates: Array<string | null | undefined>,
  allowedHosts: string[],
  selfOrigin: string,
): string | null {
  // 白名单为空 => 兜底整体禁用，不做任何回跳，避免 JWT 外泄。
  if (!allowedHosts.length) return null;

  // 复用 normalizeAllowedOrigin 语义：去掉协议/路径、统一小写。
  // 其返回值可能是 host，也可能是 host:port，故后续需同时比对 u.host 与 u.hostname。
  const hosts = [...new Set(allowedHosts
    .map((h) => normalizeAllowedOrigin(String(h)))
    .filter(Boolean))];
  if (!hosts.length) return null;

  for (const candidate of candidates) {
    if (!candidate) continue;

    let u: URL;
    try {
      u = new URL(candidate);
    } catch {
      continue; // 解析失败（含空串、相对地址等）直接跳过
    }

    // 只允许 https；http 仅限本地调试用的 localhost / 127.0.0.1。
    const localHttp = (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && localHttp)) continue;

    // 拒绝 user:pass@host 形式的内嵌 credential。
    if (u.username || u.password) continue;
    // 拒绝 api 域自身 origin，避免循环并把 JWT 留在管理域。
    if (u.origin === selfOrigin) continue;

    const host = u.host.toLowerCase();
    const hostname = u.hostname.toLowerCase();
    const allowed = hosts.some((d) =>
      host === d || host.endsWith(`.${d}`) ||
      hostname === d || hostname.endsWith(`.${d}`),
    );
    if (!allowed) continue;

    // 去掉 hash 与已有的 token 参数（避免叠加或残留旧令牌），其余 path/query 保留。
    u.hash = '';
    u.searchParams.delete('token');
    return u.toString();
  }

  return null;
}
