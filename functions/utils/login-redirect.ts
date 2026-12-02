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
 * - 桌面端跨站 Referer 按默认 strict-origin-when-cross-origin 通常只剩纯 origin
 *   根路径（如 https://zhang.ge/），noopener 场景下甚至整个丢失。这类「纯 origin
 *   根路径」必须拒绝：前台首页实测没有挂载 Waline（无 waline.js / Waline.init /
 *   #waline 容器），?token= 的同步逻辑位于 @waline/client 主组件 onMounted 内，
 *   回跳到首页不会执行，JWT 白白留在地址栏且无人 history.replaceState 清理，
 *   属于无效回跳、反而扩大令牌暴露面；此时宁可放弃兜底（保留原 showPage('admin')
 *   流程），也不要做无效跳转。
 * - 可靠来源是 pathname 非 '/' 的完整文章页 URL：移动端 redirect 参数原生就是这种
 *   形态，桌面端则由配套的 Blog PR 给 window.open 补上 redirect 参数。带任意其他
 *   query 的目标也放行（说明是具体页面而非站点根），规则不过度收紧。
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

    // 白名单校验通过后、清理 hash/token 之前，先排除「纯 origin 根路径」目标：
    // 前台首页 https://zhang.ge/ 实测不挂载 Waline 主组件（无 waline.js script src、
    // 无 Waline.init、无 id="waline" / wl-* 容器），?token= 同步逻辑位于主组件 onMounted 内，
    // 回跳过去既不会执行同步（写不进 WALINE_USER），也不会被 history.replaceState 清掉
    // URL 里的 JWT —— 属于无效回跳，反而扩大令牌暴露面。
    // 桌面端跨站 Referer 常只剩这种纯 origin，此时宁可放弃兜底（保留原 showPage('admin')
    // 流程），也不要做无效跳转；pathname 非 '/' 的完整文章页 URL（移动端 redirect 参数、
    // 配套 Blog PR 的桌面 redirect 参数）必须照常放行，这是兜底唯一可靠来源。
    // 注意必须是 continue 而非 return null：['纯origin', '完整文章页URL'] 仍能命中第二个候选。
    if (u.pathname === '/') {
      const otherParams = [...u.searchParams.keys()].filter((k) => k !== 'token');
      if (otherParams.length === 0) continue;
    }

    // 去掉 hash 与已有的 token 参数（避免叠加或残留旧令牌），其余 path/query 保留。
    u.hash = '';
    u.searchParams.delete('token');
    return u.toString();
  }

  return null;
}
