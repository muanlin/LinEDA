/**
 * LinEDA - 原厂资料联网检索与阅读 (research)
 *
 * 搜索使用 Bing cn → www 多引擎链，避免把单次无结果误判为网络不可用。故：
 * - 存在 DEEPSEEK_API_KEY 时优先 DeepSeek 官方 Search/Fetch 原始 JSON API（与模型 API 同一 Bearer 鉴权；
 *   官方文档明确 Agent/自有程序应走该入口而非服务端联网工具），按成功请求计费；
 * - 搜索入口仅使用 Bing（cn → www）多引擎链，任一引擎解析出允许域结果即返回；
 * - 阅读入口优先 DeepSeek Fetch（Markdown 正文），其次直连原厂页（follow 跳转后复核最终域名仍在允许域）；
 *   HTML 本地去标签，PDF 复用框架解析器；直连无法取得正文时回退 Jina Reader 转码。
 *   DeepSeek Fetch 的服务端跳转终域不可复核，白名单约束入口 URL；
 * - 全部 fetch 携带浏览器 UA/Accept-Language，redirect 改为 follow（原 redirect:"error" 遇 302 即 fetch failed）；
 * - 仅当所有搜索 attempt 都是网络层错误时才报告 network-unavailable；HTTP 响应代表网络可达。
 * 仅原厂与嘉立创 HTTPS 网址可作为资料正文来源。
 */

import { Buffer } from "node:buffer";
import { extractPdfTextFromBuffer } from "lincode/documents";

const SOURCE_DOMAINS = [
  "ti.com", "analog.com", "monolithicpower.com", "st.com", "microchip.com",
  "nxp.com", "onsemi.com", "diodes.com", "infineon.com", "renesas.com",
  "rohm.com", "murata.com", "vishay.com", "silabs.com", "espressif.com",
  "southchip.com", "silergy.com", "jlcpcb.com", "jlc.com", "lcsc.com", "szlcsc.com", "ti.com.cn"
];

/** 浏览器请求头：直连资料站与 Bing 兜底共用，全部 fetch 携带 UA/Accept-Language */
export const BROWSER_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"
};

export type EdaResearchErrorCode = "url-rejected" | "network-unavailable" | "body-not-found";

export interface EdaSearchAttempt {
  readonly engine: string;
  readonly query: string;
  readonly outcome: "hits" | "no-allowed-results" | "http-error" | "network-error";
  readonly status?: number | undefined;
  readonly rawCount?: number | undefined;
  readonly allowedCount?: number | undefined;
  readonly error?: string | undefined;
}

export interface EdaSourceLink {
  readonly title: string;
  readonly url: string;
  /** DeepSeek Search 返回的长摘要（600–800 字符）；Bing 兜底结果没有摘要 */
  readonly summary?: string | undefined;
  readonly authority?: number | undefined;
}

export interface EdaSearchResult {
  readonly results: readonly EdaSourceLink[];
  readonly attempts: readonly EdaSearchAttempt[];
}

export class EdaResearchError extends Error {
  readonly code: EdaResearchErrorCode;
  readonly attempts?: readonly EdaSearchAttempt[] | undefined;

  constructor(
    code: EdaResearchErrorCode,
    message: string,
    options?: ErrorOptions & { readonly attempts?: readonly EdaSearchAttempt[] | undefined }
  ) {
    super(message, options);
    this.name = "EdaResearchError";
    this.code = code;
    this.attempts = options?.attempts;
  }
}

export function isSourceUrl(url: URL): boolean {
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
export function htmlToText(html: string): string {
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

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) throw reason;
    const err = new Error(typeof reason === "string" && reason ? reason : "用户已中止资料检索");
    err.name = "AbortError";
    throw err;
  }
}

async function readResponseWithSignal<T>(
  readPromise: Promise<T>,
  combinedSignal: AbortSignal,
  cancelBody?: () => void
): Promise<T> {
  throwIfAborted(combinedSignal);
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      try { cancelBody?.(); } catch { /* ignore */ }
      const reason: unknown = combinedSignal.reason;
      if (reason instanceof Error) {
        reject(reason);
      } else {
        const err = new Error(typeof reason === "string" && reason ? reason : "请求超时或已被中止");
        err.name = "AbortError";
        reject(err);
      }
    };
    combinedSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([readPromise, abortPromise]);
  } finally {
    if (onAbort) combinedSignal.removeEventListener("abort", onAbort);
  }
}

async function fetchText(
  url: URL,
  signal: AbortSignal,
  request: typeof fetch,
  timeoutMs = 15_000
): Promise<string> {
  throwIfAborted(signal);
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const response = await request(url, {
    signal: combined,
    redirect: "follow",
    headers: BROWSER_HEADERS
  });
  if (response.status !== 200) {
    throw new EdaResearchError(
      "body-not-found",
      `资料服务未返回可用正文（HTTP ${response.status}，${url.hostname}）`
    );
  }
  return readResponseWithSignal(response.text(), combined, () => {
    void response.body?.cancel().catch(() => {});
  });
}

/** DeepSeek 官方 Search/Fetch 原始 JSON API 凭据：独立使用 DEEPSEEK_API_KEY，不复用百炼凭据 */
interface DeepSeekCredentials { readonly apiKey: string; readonly baseUrl: string }

export function deepseekCredentials(): DeepSeekCredentials | undefined {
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

/** Bing 结果解析：收集全部可解析的 h2>a 链接，之后再单独应用来源白名单。 */
export function parseBingLinks(html: string): { title: string; url: string }[] {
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
    out.push({ title: stripTags(match[2] ?? ""), url: url.href });
  }
  return out;
}

function classifySearchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 160);
}

function normalizedQueries(query: string): string[] {
  const trimmed = query.trim();
  const model = /\b[A-Z]{2,}[A-Z0-9-]*\d{2,}[A-Z0-9-]*\b/i.exec(trimmed)?.[0];
  if (!model) return [trimmed.slice(0, 80)];
  if (/\b(datasheet|规格书|数据手册)\b/i.test(trimmed)) return [trimmed];
  return [`${model} datasheet`, trimmed];
}

function dedupeResults<T extends { title: string; url: string }>(results: readonly T[]): T[] {
  const out = new Map<string, T>();
  for (const result of results) {
    if (!out.has(result.url)) out.set(result.url, result);
  }
  return [...out.values()];
}

/** DeepSeek Search 结果里可直接透传的文本字段 */
function readTextFields(item: object): Pick<EdaSourceLink, "summary" | "authority"> {
  const record = item as Record<string, unknown>;
  const summary = typeof record["summary"] === "string" && record["summary"].trim() !== ""
    ? record["summary"]
    : undefined;
  const authority = typeof record["authority"] === "number" ? record["authority"] : undefined;
  return {
    ...(summary ? { summary: summary.slice(0, 1000) } : {}),
    ...(authority !== undefined ? { authority } : {})
  };
}

export async function searchEdaSources(
  query: string,
  signal: AbortSignal,
  request: typeof fetch = fetch
): Promise<EdaSearchResult> {
  const attempts: EdaSearchAttempt[] = [];
  const queries = normalizedQueries(query);
  const cred = deepseekCredentials();
  const engines = ["cn.bing.com", "www.bing.com"] as const;
  for (const searchQuery of queries) {
    if (cred) {
      let responseStatus: number | undefined;
      try {
        const response = await request(new URL(`${cred.baseUrl}/v1/tools/search`), {
          method: "POST",
          signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
          headers: { "Authorization": `Bearer ${cred.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query: searchQuery.slice(0, 128), count: 20, need_content: false })
        });
        responseStatus = response.status;
        if (response.status !== 200) {
          attempts.push({
            engine: "deepseek", query: searchQuery, outcome: "http-error", status: response.status,
            error: `DeepSeek Search HTTP ${response.status}`
          });
        } else {
          const payload: unknown = await response.json();
          const raw = typeof payload === "object" && payload !== null && "results" in payload
            ? (payload as { results?: unknown }).results
            : undefined;
          if (!Array.isArray(raw)) {
            attempts.push({ engine: "deepseek", query: searchQuery, outcome: "http-error", status: response.status, error: "DeepSeek Search 响应缺少 results 数组" });
          } else {
            const links: EdaSourceLink[] = [];
            for (const item of raw) {
              if (!item || typeof item !== "object" || !("url" in item) || typeof item.url !== "string" || !URL.canParse(item.url)) continue;
              const url = new URL(item.url);
              url.hash = "";
              links.push({
                title: "title" in item && typeof item.title === "string" ? item.title : "",
                url: url.href,
                ...readTextFields(item)
              });
            }
            const allowed = links.filter((item) => isSourceUrl(new URL(item.url)));
            attempts.push({
              engine: "deepseek", query: searchQuery,
              outcome: allowed.length ? "hits" : "no-allowed-results",
              status: response.status, rawCount: links.length, allowedCount: allowed.length
            });
            if (allowed.length) return { results: dedupeResults(allowed).slice(0, 8), attempts };
          }
        }
      } catch (error: unknown) {
        attempts.push({
          engine: "deepseek", query: searchQuery,
          outcome: responseStatus === undefined ? "network-error" : "http-error",
          ...(responseStatus !== undefined ? { status: responseStatus } : {}),
          error: classifySearchError(error)
        });
      }
    }
    for (const host of engines) {
      const endpoint = new URL(`https://${host}/search`);
      endpoint.searchParams.set("q", searchQuery);
      let responseStatus: number | undefined;
      try {
        const response = await request(endpoint, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
          redirect: "follow",
          headers: BROWSER_HEADERS
        });
        responseStatus = response.status;
        if (response.status !== 200) {
          attempts.push({
            engine: host, query: searchQuery, outcome: "http-error", status: response.status,
            error: `HTTP ${response.status}`
          });
          continue;
        }
        const links = parseBingLinks(await response.text());
        const uniqueLinks = dedupeResults(links);
        const allowed = uniqueLinks.filter((item) => isSourceUrl(new URL(item.url)));
        attempts.push({
          engine: host, query: searchQuery,
          outcome: allowed.length ? "hits" : "no-allowed-results",
          status: response.status, rawCount: links.length, allowedCount: allowed.length
        });
        if (allowed.length) return { results: dedupeResults(allowed).slice(0, 8), attempts };
      } catch (error: unknown) {
        attempts.push({
          engine: host, query: searchQuery,
          outcome: responseStatus === undefined ? "network-error" : "http-error",
          ...(responseStatus !== undefined ? { status: responseStatus } : {}),
          error: classifySearchError(error)
        });
      }
    }
  }
  if (attempts.length > 0 && attempts.every((attempt) => attempt.outcome === "network-error")) {
    throw new EdaResearchError(
      "network-unavailable",
      "本次调用中的所有检索入口均无法连接。",
      { attempts }
    );
  }
  return { results: [], attempts };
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
  throwIfAborted(signal);
  url.hash = "";
  let document = "";
  const cred = deepseekCredentials();
  if (cred) {
    try {
      document = await fetchViaDeepSeek(url, signal, request, cred);
    } catch (err: unknown) {
      throwIfAborted(signal);
      void err;
      document = "";
    }
  }
  if (!document) {
    throwIfAborted(signal);
    try {
      // 直连原厂页：follow 跳转后复核最终域名，防止开放 redirect 逃出允许域；正文读取同样受 combined signal 约束，支持秒级手动中止
      const combined = AbortSignal.any([signal, AbortSignal.timeout(18_000)]);
      const response = await request(url, {
        signal: combined,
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
      const cancelBody = () => { void response.body?.cancel().catch(() => {}); };
      if (contentType.includes("application/pdf") ||
          finalUrl.pathname.toLowerCase().endsWith(".pdf") || url.pathname.toLowerCase().endsWith(".pdf")) {
        const contentLen = Number(response.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLen) && contentLen > 12 * 1024 * 1024) {
          cancelBody();
          throw new EdaResearchError("body-not-found", `PDF 文件过大（${(contentLen / 1024 / 1024).toFixed(1)} MB），已跳过直连解析。`);
        }
        const pdf = Buffer.from(await readResponseWithSignal(response.arrayBuffer(), combined, cancelBody));
        throwIfAborted(signal);
        if (pdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
          throw new EdaResearchError("body-not-found", "原厂地址声明为 PDF，但响应内容不是有效 PDF。");
        }
        document = extractPdfTextFromBuffer(pdf);
        if (!document.trim()) throw new EdaResearchError("body-not-found", "PDF 手册未提取到可读文本。");
      } else {
        document = htmlToText(await readResponseWithSignal(response.text(), combined, cancelBody));
      }
    } catch (err: unknown) {
      throwIfAborted(signal);
      void err;
      // 直连无法取得正文时回退 Jina Reader 转码入口（仅在用户未中止时回退）
      const text = await fetchText(new URL(`https://r.jina.ai/${url.href}`), signal, request, 15_000);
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
