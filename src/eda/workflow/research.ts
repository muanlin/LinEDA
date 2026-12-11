/**
 * LinEDA - 原厂资料联网检索与阅读 (research)
 *
 * 2026-12-09 实测修复：本机（中国大陆网络）html.duckduckgo.com 与 r.jina.ai 均 CONNECT_TIMEOUT，
 * 而 cn.bing.com 与原厂官网直连可达。故：
 * - 存在 DEEPSEEK_API_KEY 时优先 DeepSeek 官方 Search/Fetch 原始 JSON API（与模型 API 同一 Bearer 鉴权；
 *   官方文档明确 Agent/自有程序应走该入口而非服务端联网工具），按成功请求计费；
 * - 搜索入口兜底为 Bing（cn → www）优先、DuckDuckGo html 兜底的多引擎链，任一引擎解析出允许域结果即返回；
 * - 阅读入口优先 DeepSeek Fetch（Markdown 正文），其次直连原厂页（follow 跳转后复核最终域名仍在允许域）；
 *   HTML 本地去标签，PDF 复用框架解析器；直连无法取得正文时回退 Jina Reader 转码。
 *   DeepSeek Fetch 的服务端跳转终域不可复核，白名单约束入口 URL；
 * - 全部 fetch 携带浏览器 UA/Accept-Language，redirect 改为 follow（原 redirect:"error" 遇 302 即 fetch failed）；
 * - 网络不可达时由工具层（eda-workflow）捕获并返回降级标记，禁止 agent 无限重试网络入口。
 * 允许域白名单不变：仅原厂与嘉立创 HTTPS 网址可作为资料正文来源。
 */

import { Buffer } from "node:buffer";
import { extractPdfTextFromBuffer } from "lincode/documents";

const SOURCE_DOMAINS = [
  "ti.com", "analog.com", "monolithicpower.com", "st.com", "microchip.com",
  "nxp.com", "onsemi.com", "diodes.com", "infineon.com", "renesas.com",
  "rohm.com", "murata.com", "vishay.com", "silabs.com", "espressif.com",
  "southchip.com", "silergy.com", "jlcpcb.com", "jlc.com", "lcsc.com"
];

const BROWSER_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"
};

export type EdaResearchErrorCode = "url-rejected" | "network-unavailable" | "body-not-found";

export class EdaResearchError extends Error {
  readonly code: EdaResearchErrorCode;

  constructor(code: EdaResearchErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EdaResearchError";
    this.code = code;
  }
}

function isSourceUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    SOURCE_DOMAINS.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
}

function decodeHtml(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/&(?:amp|quot|#39|lt|gt|nbsp);/g, (entity) => ({
      "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " "
    })[entity] ?? entity);
}

/** HTML 去标签取正文：剔除 script/style、块级标签换行、折叠空白，供关键词摘录 */
function htmlToText(html: string): string {
  return decodeHtml(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|tr|h[1-6]|table|section)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

async function fetchText(url: URL, signal: AbortSignal, request: typeof fetch): Promise<string> {
  const response = await request(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    redirect: "follow",
    headers: BROWSER_HEADERS
  });
  if (response.status !== 200) {
    throw new EdaResearchError(
      "body-not-found",
      `资料服务未返回可用正文（HTTP ${response.status}，${url.hostname}）`
    );
  }
  return response.text();
}

/** DeepSeek 官方 Search/Fetch 原始 JSON API 凭据：与模型适配器共用 DEEPSEEK_API_KEY（见 model/deepseek-provider.ts） */
interface DeepSeekCredentials { readonly apiKey: string; readonly baseUrl: string }

function deepseekCredentials(): DeepSeekCredentials | undefined {
  const apiKey = process.env["DEEPSEEK_API_KEY"]?.trim();
  if (!apiKey) return undefined;
  const raw = process.env["DEEPSEEK_BASE_URL"]?.trim() || "https://api.deepseek.com";
  return { apiKey, baseUrl: raw.replace(/\/+$/, "").replace(/\/v1$/, "") };
}

async function deepseekJson(
  path: string, body: Record<string, unknown>, cred: DeepSeekCredentials,
  signal: AbortSignal, request: typeof fetch, timeoutMs: number
): Promise<unknown> {
  const response = await request(new URL(`${cred.baseUrl}${path}`), {
    method: "POST",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    headers: { "Authorization": `Bearer ${cred.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (response.status !== 200) throw new Error(`DeepSeek ${path} HTTP ${response.status}`);
  return response.json();
}

/** Search API：query 上限 128 个 Unicode 字符；结果按允许域过滤后去重 */
async function searchViaDeepSeek(
  query: string, signal: AbortSignal, request: typeof fetch, cred: DeepSeekCredentials
): Promise<readonly { title: string; url: string }[]> {
  const payload = await deepseekJson(
    "/v1/tools/search", { query: query.slice(0, 128), count: 20, need_content: false },
    cred, signal, request, 20_000
  );
  const results = (payload as { results?: unknown }).results;
  if (!Array.isArray(results)) throw new Error("DeepSeek Search 响应缺少 results 数组");
  const out = new Map<string, { title: string; url: string }>();
  for (const item of results) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const href = typeof record["url"] === "string" ? record["url"] : "";
    if (!URL.canParse(href)) continue;
    const url = new URL(href);
    url.hash = ""; // DeepSeek 结果 URL 常带 #1 等定位片段，去除后再按允许域过滤与去重
    if (!isSourceUrl(url)) continue;
    out.set(url.href, { title: typeof record["title"] === "string" ? record["title"] : "", url: url.href });
    if (out.size === 8) break;
  }
  return [...out.values()];
}

/** Fetch API：返回 Markdown 正文；空正文视为失败以触发兜底链 */
async function fetchViaDeepSeek(
  url: URL, signal: AbortSignal, request: typeof fetch, cred: DeepSeekCredentials
): Promise<string> {
  const payload = await deepseekJson("/v1/tools/fetch", { url: url.href }, cred, signal, request, 25_000);
  const content = (payload as { content?: unknown }).content;
  const text = typeof content === "string" ? content : "";
  if (!text.trim()) throw new Error("DeepSeek Fetch 返回空正文");
  return markdownToText(text);
}

/** Markdown 正文转纯文本：解包图片/链接、去标题与强调标记，供关键词摘录 */
function markdownToText(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/(\*\*|__)([\s\S]*?)\1/g, "$2")
    .replace(/\r\n/g, "\n")
    .trim();
}

function stripTags(fragment: string): string {
  return decodeHtml(fragment.replace(/<[^>]+>/g, "")).trim();
}

/** Bing 结果解析：h2>a 直链或 bing.com/ck/a 跳转包装（u=a1<base64>） */
function parseBingResults(html: string): { title: string; url: string }[] {
  const out: { title: string; url: string }[] = [];
  for (const match of html.matchAll(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    let href = decodeHtml(match[1] ?? "");
    if (/^https?:\/\/(?:www\.)?bing\.com\/ck\/a/i.test(href)) {
      const wrapped = new URL(href).searchParams.get("u") ?? "";
      if (!wrapped.startsWith("a1")) continue;
      href = Buffer.from(wrapped.slice(2), "base64").toString("utf8");
    }
    if (!URL.canParse(href)) continue;
    const url = new URL(href);
    if (!isSourceUrl(url)) continue;
    out.push({ title: stripTags(match[2] ?? ""), url: url.href });
  }
  return out;
}

/** DuckDuckGo html 版结果解析（兜底引擎） */
function parseDuckResults(html: string, base: URL): { title: string; url: string }[] {
  const out: { title: string; url: string }[] = [];
  for (const match of html.matchAll(/<a\b[^>]*class=["'][^"']*\bresult__a\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = /\bhref=["']([^"']+)/i.exec(match[0])?.[1];
    if (!href) continue;
    const link = new URL(decodeHtml(href), base);
    const target = link.pathname === "/l/" ? link.searchParams.get("uddg") : link.href;
    if (!target || !URL.canParse(target)) continue;
    const url = new URL(target);
    if (!isSourceUrl(url)) continue;
    out.push({ title: stripTags(match[1] ?? ""), url: url.href });
  }
  return out;
}

export async function searchEdaSources(
  query: string, signal: AbortSignal, request: typeof fetch = fetch
): Promise<readonly { title: string; url: string }[]> {
  const cred = deepseekCredentials();
  if (cred) {
    try {
      const hits = await searchViaDeepSeek(query, signal, request, cred);
      if (hits.length > 0) return hits;
    } catch {
      // DeepSeek 入口失败（鉴权/余额/限速/网络）或无允许域结果：落回公共搜索引擎链
    }
  }
  const engines: readonly {
    readonly endpoint: URL;
    readonly parse: (html: string) => { title: string; url: string }[];
  }[] = [
    {
      endpoint: (() => { const u = new URL("https://cn.bing.com/search"); u.searchParams.set("q", query); return u; })(),
      parse: parseBingResults
    },
    {
      endpoint: (() => { const u = new URL("https://www.bing.com/search"); u.searchParams.set("q", query); return u; })(),
      parse: parseBingResults
    },
    {
      endpoint: (() => { const u = new URL("https://html.duckduckgo.com/html/"); u.searchParams.set("q", query); return u; })(),
      parse: (html) => parseDuckResults(html, new URL("https://html.duckduckgo.com/html/"))
    }
  ];
  let lastError: unknown;
  for (const engine of engines) {
    try {
      const html = await fetchText(engine.endpoint, signal, request);
      const results = new Map<string, { title: string; url: string }>();
      for (const hit of engine.parse(html)) {
        results.set(hit.url, hit);
        if (results.size === 8) break;
      }
      if (results.size > 0) return [...results.values()];
    } catch (err: unknown) {
      lastError = err;
    }
  }
  if (lastError !== undefined) throw lastError;
  return [];
}

export async function readEdaSource(
  source: string, terms: readonly string[], signal: AbortSignal, request: typeof fetch = fetch
): Promise<{ sourceUrl: string; excerpts: readonly string[]; missingTerms?: readonly string[] }> {
  let url: URL;
  try {
    url = new URL(source);
  } catch (error: unknown) {
    throw new EdaResearchError("url-rejected", "资料网址格式无效；请提供允许域名下的 HTTPS 原厂网址。", {
      cause: error
    });
  }
  if (!isSourceUrl(url)) {
    throw new EdaResearchError(
      "url-rejected",
      "资料网址不在原厂与嘉立创 HTTPS 允许域内；请使用器件厂商或嘉立创官网的链接。"
    );
  }
  url.hash = "";
  let document = "";
  const cred = deepseekCredentials();
  if (cred) {
    try {
      document = await fetchViaDeepSeek(url, signal, request, cred);
    } catch {
      document = "";
    }
  }
  if (!document) {
    try {
      // 直连原厂页：follow 跳转后复核最终域名，防止开放 redirect 逃出允许域
      const response = await request(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        redirect: "follow",
        headers: BROWSER_HEADERS
      });
      const finalUrl = new URL(response.url);
      if (!isSourceUrl(finalUrl)) {
        throw new EdaResearchError("url-rejected", `资料页跳转超出允许域：${finalUrl.hostname}`);
      }
      if (response.status !== 200) {
        throw new EdaResearchError(
          "body-not-found",
          `资料服务未返回正文（HTTP ${response.status}，${finalUrl.hostname}）`
        );
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("application/pdf") ||
          finalUrl.pathname.toLowerCase().endsWith(".pdf") || url.pathname.toLowerCase().endsWith(".pdf")) {
        const pdf = Buffer.from(await response.arrayBuffer());
        if (pdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
          throw new EdaResearchError("body-not-found", "原厂地址声明为 PDF，但响应内容不是有效 PDF。");
        }
        document = extractPdfTextFromBuffer(pdf);
        if (!document.trim()) throw new EdaResearchError("body-not-found", "PDF 手册未提取到可读文本。");
      } else {
        document = htmlToText(await response.text());
      }
    } catch {
      // 直连无法取得正文时回退 Jina Reader 转码入口
      const text = await fetchText(new URL(`https://r.jina.ai/${url.href}`), signal, request);
      document = text.replace(/\r\n/g, "\n");
      const header = document.slice(0, 1500);
      if (!document.trim() ||
          /^Warning:.*(?:returned error|captcha|access denied|redirected)|^Title: https?:\/\//im.test(header)) {
        throw new EdaResearchError("body-not-found", "未找到可读正文：资料站或转码服务返回了空内容、跳转、拦截或错误页。");
      }
    }
  }
  if (!document.trim()) {
    throw new EdaResearchError("body-not-found", "已连接资料页面，但未找到可读取的正文内容。");
  }
  if (!terms.length) return { sourceUrl: url.href, excerpts: [document.slice(0, 7500)] };
  const lines = document.split("\n");
  const missingTerms: string[] = [];
  const excerpts = terms.flatMap((term) => {
    const needle = term.toLowerCase();
    const matches = lines.flatMap((line, index) => {
      if (!line.toLowerCase().includes(needle)) return [];
      const excerpt = lines.slice(Math.max(index - 2, 0), index + 3).join("\n").slice(0, 800);
      const numeric = /\d(?:\.\d+)?\s*(?:mV|V|mA|A|kHz|MHz|°C)\b/.test(excerpt);
      return [{ excerpt, numeric }];
    });
    if (!matches.length) missingTerms.push(term);
    return [...new Set(matches.sort((a, b) => Number(b.numeric) - Number(a.numeric)).map(({ excerpt }) => excerpt))].slice(0, 3);
  });
  return { sourceUrl: url.href, excerpts: [...new Set(excerpts)], ...(missingTerms.length ? { missingTerms } : {}) };
}
