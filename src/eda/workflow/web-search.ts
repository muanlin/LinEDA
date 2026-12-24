/**
 * LinEDA - 通用网页搜索与阅读 (web-search)
 *
 * 为 `web_search` / `web_fetch` 提供实现，覆盖 eda_research 不处理的公开资料：参考电路、拓扑接法、
 * 典型应用与最新公开信息。eda_research 只在原厂与嘉立创允许域内检索，器件选型参数仍以它为准。
 * - 存在 DEEPSEEK_API_KEY 时使用 DeepSeek 官方 Search/Fetch 原始 JSON API（官方文档指定 Agent 程序走该入口），
 *   按成功请求计费；Search 结果带摘要，可选带正文片段。
 * - 无 Key 时搜索回退 Bing（只有标题和链接），阅读回退直连取正文。
 * - 网页内容属于不可信资料：调用方须在返回值中提示仅作技术参考，不得作为器件参数证据。
 * - 直连入口只访问公网 HTTP(S) 地址，拒绝本机、内网与链路本地网段，防止经工具访问本机服务。
 */

import { BROWSER_HEADERS, deepseekCredentials, htmlToText, parseBingLinks, readResponseWithSignal } from "./research.ts";
import { isRecord } from "../shared/guards.ts";

export type WebSearchErrorCode = "invalid-url" | "url-rejected" | "network-unavailable" | "body-not-found";

export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode;

  constructor(code: WebSearchErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WebSearchError";
    this.code = code;
  }
}

export interface WebSearchItem {
  readonly title: string;
  readonly url: string;
  readonly siteName?: string | undefined;
  readonly date?: string | undefined;
  readonly snippet?: string | undefined;
  readonly summary?: string | undefined;
  readonly authority?: number | undefined;
  /** 仅在 withContent 时返回的网页正文片段 */
  readonly content?: string | undefined;
}

export interface WebSearchOutcome {
  readonly engine: "deepseek" | "bing";
  readonly results: readonly WebSearchItem[];
}

export interface WebPage {
  readonly url: string;
  readonly title: string;
  readonly content: string;
  readonly truncated: boolean;
}

/** 直连读取的正文上限：超过即视为异常响应，不做完整下载 */
const MAX_DIRECT_BODY_BYTES = 5 * 1024 * 1024;

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (host.startsWith("[")) {
    return host !== "[::1]" && !/^\[f[cd][0-9a-f]{2}:/.test(host) && !/^\[fe[89ab][0-9a-f]:/.test(host);
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return true;
  const first = Number(ipv4[1]);
  const second = Number(ipv4[2]);
  const reserved =
    first === 0 || first === 10 || first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    first >= 224;
  return !reserved;
}

/** 仅允许公网 HTTP(S) 网址；入口与跳转后的终域都要复核 */
export function isPublicWebUrl(url: URL): boolean {
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    return false;
  }
  return isPublicHostname(url.hostname);
}

function readText(record: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : undefined;
}

function toSearchItem(raw: unknown, withContent: boolean, maxContentChars: number): WebSearchItem | undefined {
  if (!isRecord(raw) || typeof raw["url"] !== "string" || !URL.canParse(raw["url"])) return undefined;
  const url = new URL(raw["url"]);
  url.hash = "";
  const content = withContent ? readText(raw, "content", maxContentChars) : undefined;
  return {
    title: readText(raw, "title", 300) ?? "",
    url: url.href,
    ...(readText(raw, "site_name", 120) ? { siteName: readText(raw, "site_name", 120) } : {}),
    ...(readText(raw, "date", 64) ? { date: readText(raw, "date", 64) } : {}),
    ...(readText(raw, "snippet", 400) ? { snippet: readText(raw, "snippet", 400) } : {}),
    ...(readText(raw, "summary", 1200) ? { summary: readText(raw, "summary", 1200) } : {}),
    ...(typeof raw["authority"] === "number" ? { authority: raw["authority"] } : {}),
    ...(content ? { content } : {})
  };
}

async function searchViaBing(
  query: string, count: number, signal: AbortSignal, request: typeof fetch
): Promise<WebSearchItem[]> {
  const collected = new Map<string, WebSearchItem>();
  let reachable = false;
  for (const host of ["cn.bing.com", "www.bing.com"] as const) {
    const endpoint = new URL(`https://${host}/search`);
    endpoint.searchParams.set("q", query);
    try {
      const bingSig = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
      const response = await request(endpoint, {
        signal: bingSig,
        redirect: "follow",
        headers: BROWSER_HEADERS
      });
      reachable = true;
      if (response.status !== 200) continue;
      const html = await readResponseWithSignal(response.text(), bingSig, () => {
        void response.body?.cancel().catch(() => {});
      });
      for (const link of parseBingLinks(html)) {
        if (!collected.has(link.url) && /^https?:/i.test(link.url)) collected.set(link.url, link);
      }
      // 任一引擎已有结果即返回，不为凑满条数再去请求下一个引擎；没有结果时才继续尝试下一个引擎
      if (collected.size > 0) break;
    } catch (error: unknown) {
      if (signal.aborted) throw error;
    }
  }
  if (!reachable && collected.size === 0) {
    throw new WebSearchError("network-unavailable", "Bing 搜索入口均无法连接。");
  }
  return [...collected.values()].slice(0, count);
}

export async function searchWeb(
  query: string,
  options: { readonly count?: number; readonly withContent?: boolean; readonly maxContentChars?: number } | undefined,
  signal: AbortSignal,
  request: typeof fetch = fetch
): Promise<WebSearchOutcome> {
  const count = Math.min(10, Math.max(1, Math.floor(options?.count ?? 6)));
  const withContent = options?.withContent === true;
  const maxContentChars = options?.maxContentChars ?? 3000;
  const cred = deepseekCredentials();
  if (cred) {
    try {
      const response = await request(new URL(`${cred.baseUrl}/v1/tools/search`), {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        headers: { "Authorization": `Bearer ${cred.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: query.slice(0, 128), count, need_content: withContent })
      });
      if (response.status === 200) {
        const payload: unknown = await response.json();
        const raw = isRecord(payload) ? payload["results"] : undefined;
        if (!Array.isArray(raw)) throw new WebSearchError("network-unavailable", "DeepSeek Search 响应缺少 results 数组。");
        const results = raw
          .map((item) => toSearchItem(item, withContent, maxContentChars))
          .filter((item): item is WebSearchItem => item !== undefined);
        // 同一网址保留排序最靠前的一条
        const unique: WebSearchItem[] = [];
        const seen = new Set<string>();
        for (const item of results) {
          if (!seen.has(item.url)) {
            seen.add(item.url);
            unique.push(item);
          }
        }
        return { engine: "deepseek", results: unique.slice(0, count) };
      }
      // 401/402/429 等鉴权、余额与限流错误不重试 DeepSeek，直接改走 Bing
    } catch (error: unknown) {
      if (signal.aborted) throw error;
    }
  }
  return { engine: "bing", results: await searchViaBing(query, count, signal, request) };
}

export async function fetchWebPage(
  source: string,
  options: { readonly maxChars?: number } | undefined,
  signal: AbortSignal,
  request: typeof fetch = fetch
): Promise<WebPage> {
  const maxChars = Math.min(60_000, Math.max(500, Math.floor(options?.maxChars ?? 12_000)));
  let url: URL;
  try {
    url = new URL(source);
  } catch (error: unknown) {
    throw new WebSearchError("invalid-url", "网页地址格式无效；请提供完整的 HTTP(S) 公网网址。", { cause: error });
  }
  if (!isPublicWebUrl(url)) {
    throw new WebSearchError("url-rejected", "只允许读取公网 HTTP(S) 网页；本机、内网地址与带账号密码的地址已拒绝。");
  }
  url.hash = "";
  let page: WebPage | undefined;
  const cred = deepseekCredentials();
  if (cred) {
    try {
      const response = await request(new URL(`${cred.baseUrl}/v1/tools/fetch`), {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        headers: { "Authorization": `Bearer ${cred.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url: url.href })
      });
      if (response.status === 200) {
        const payload: unknown = await response.json();
        const content = isRecord(payload) && typeof payload["content"] === "string" ? payload["content"] : "";
        if (content.trim()) {
          page = {
            url: url.href,
            title: isRecord(payload) ? readText(payload, "title", 300) ?? "" : "",
            content: content.trim().slice(0, maxChars),
            truncated: content.trim().length > maxChars
          };
        }
      }
    } catch (error: unknown) {
      if (signal.aborted) throw error;
    }
  }
  if (!page) {
    // 无 Key 或 DeepSeek Fetch 未取到正文时直连；跳转后的终域同样必须是公网地址
    let response: Response;
    try {
      response = await request(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        redirect: "follow",
        headers: BROWSER_HEADERS
      });
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      throw new WebSearchError("network-unavailable", `无法连接网页（${url.hostname}）。`, { cause: error });
    }
    const finalUrl = new URL(response.url);
    if (!isPublicWebUrl(finalUrl)) {
      throw new WebSearchError("url-rejected", `网页跳转到了非公网地址：${finalUrl.hostname}`);
    }
    if (response.status !== 200) {
      throw new WebSearchError("body-not-found", `网页未返回正文（HTTP ${response.status}，${finalUrl.hostname}）。`);
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (contentType.includes("application/pdf") || declaredLength > MAX_DIRECT_BODY_BYTES) {
      throw new WebSearchError(
        "body-not-found",
        "该地址是 PDF 或体积过大的文件，web_fetch 不直接解析；请下载到工作区后用 read_document 读取。"
      );
    }
    const html = await response.text();
    if (Buffer.byteLength(html, "utf8") > MAX_DIRECT_BODY_BYTES) {
      throw new WebSearchError("body-not-found", "网页体积过大，web_fetch 不读取；请改用更具体的页面地址。");
    }
    const text = htmlToText(html);
    if (!text.trim()) {
      throw new WebSearchError("body-not-found", "网页没有可读取的正文（可能需要登录、由脚本渲染或被站点拦截）。");
    }
    page = {
      url: finalUrl.href,
      title: "",
      content: text.slice(0, maxChars),
      truncated: text.length > maxChars
    };
  }
  return page;
}
