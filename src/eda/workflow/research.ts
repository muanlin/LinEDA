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
import { Worker } from "node:worker_threads";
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

export async function readResponseWithSignal<T>(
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

const PDF_EXTRACT_TIMEOUT_MS = 10_000;
const MAX_PDF_SANITIZED_OBJECTS = 4000;
const MAX_PDF_NON_STREAM_BODY = 65_536;
const MAX_PDF_HEADER_BYTES = 65_536;
const MAX_PDF_TEXT_STREAM_BYTES = 2 * 1024 * 1024;

function isWordChar(code: number | undefined): boolean {
  if (code === undefined) return false;
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/**
 * 线性 O(N) 预清洗 PDF Buffer，规避宿主 `extractPdfTextFromBuffer` 内部正则
 * `/([\s\S]*?)\bstream\r?\n([\s\S]*?)\r?\n?endstream/` 在大对象缺失 `stream\r?\n...endstream` 时
 * 发生 O(N²) 灾难性回溯锁死事件循环的问题：
 * 1. 直接剔除图片、字体、XML 元数据等二进制流对象；
 * 2. 将 CR-only 的 `stream\r` 规范化为 `stream\r\n`；
 * 3. 丢弃缺少匹配 `endstream`（如二进制流内含 `endobj` 被截断）或超大无流对象。
 */
export function sanitizePdfForTextExtraction(rawBuf: Buffer): Buffer {
  const latin = rawBuf.toString("latin1");
  const kept: string[] = [];
  const objStartRe = /(\d+)\s+\d+\s+obj\b/g;
  let cursor = 0;

  for (;;) {
    objStartRe.lastIndex = cursor;
    const match = objStartRe.exec(latin);
    if (!match || kept.length >= MAX_PDF_SANITIZED_OBJECTS) break;
    const bodyStart = match.index + match[0].length;
    const endIdx = latin.indexOf("endobj", bodyStart);
    if (endIdx === -1) break;
    cursor = endIdx + 6;
    const body = latin.slice(bodyStart, endIdx);

    let streamIdx = -1;
    let needsLf = false;
    let searchPos = 0;
    while (searchPos < body.length) {
      const idx = body.indexOf("stream", searchPos);
      if (idx === -1) break;
      const before = idx > 0 ? body.charCodeAt(idx - 1) : undefined;
      const after = body.charCodeAt(idx + 6);
      const after2 = body.charCodeAt(idx + 7);
      if (!isWordChar(before)) {
        if (after === 10 || (after === 13 && after2 === 10)) {
          streamIdx = idx;
          break;
        }
        if (after === 13) {
          streamIdx = idx;
          needsLf = true;
          break;
        }
      }
      searchPos = idx + 6;
    }

    if (streamIdx === -1) {
      if (body.length <= MAX_PDF_NON_STREAM_BODY) {
        kept.push(`${match[0]}${body}endobj`);
      }
      continue;
    }

    const header = body.slice(0, streamIdx);
    if (header.length > MAX_PDF_HEADER_BYTES) continue;
    if (
      /\/Subtype\s*\/(?:Image|Type1C|CIDFontType0C|XML)\b/.test(header) ||
      /\/Length1\s+\d+/.test(header) ||
      /\/Filter\s*\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode)\b/.test(header)
    ) {
      continue;
    }

    const endstreamIdx = body.lastIndexOf("endstream");
    if (endstreamIdx <= streamIdx + 6) continue;
    if (endstreamIdx - streamIdx > MAX_PDF_TEXT_STREAM_BYTES) continue;

    const normalizedBody = needsLf
      ? `${body.slice(0, streamIdx + 7)}\n${body.slice(streamIdx + 7)}`
      : body;
    kept.push(`${match[0]}${normalizedBody}endobj`);
  }

  return Buffer.from(`%PDF-1.4\n${kept.join("\n")}\n%%EOF\n`, "latin1");
}

function resolveDocumentsModuleUrl(): string | undefined {
  try {
    return import.meta.resolve("lincode/documents");
  } catch {
    return undefined;
  }
}

const PDF_WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const { Buffer } = require("node:buffer");
import(workerData.moduleUrl)
  .then((mod) => {
    try {
      const text = mod.extractPdfTextFromBuffer(Buffer.from(workerData.bytes));
      parentPort.postMessage({ ok: true, text });
    } catch (err) {
      parentPort.postMessage({ ok: false, loadError: false, error: err instanceof Error ? err.message : String(err) });
    }
  })
  .catch((err) => {
    parentPort.postMessage({ ok: false, loadError: true, error: err instanceof Error ? err.message : String(err) });
  });
`;

/**
 * 在隔离工作线程中执行 PDF 文本提取并施加硬超时与取消中断，防止异常 PDF 阻塞主事件循环；
 * SEA 单文件模式下无法从磁盘动态解析模块时，自动回退到已预清洗 Buffer 的同步解析。
 */
async function extractPdfTextSafe(
  pdf: Buffer,
  signal: AbortSignal,
  timeoutMs = PDF_EXTRACT_TIMEOUT_MS
): Promise<string> {
  throwIfAborted(signal);
  const sanitized = sanitizePdfForTextExtraction(pdf);
  const moduleUrl = resolveDocumentsModuleUrl();
  if (!moduleUrl) {
    return extractPdfTextFromBuffer(sanitized);
  }

  const bytes = new Uint8Array(sanitized.buffer, sanitized.byteOffset, sanitized.byteLength);
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(PDF_WORKER_SCRIPT, {
      eval: true,
      workerData: { moduleUrl, bytes }
    });

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const onAbort = () => {
      void worker.terminate();
      finish(() => {
        const reason: unknown = signal.reason;
        if (reason instanceof Error) {
          reject(reason);
        } else {
          const err = new Error(typeof reason === "string" && reason ? reason : "用户已中止资料检索");
          err.name = "AbortError";
          reject(err);
        }
      });
    };

    const timer = setTimeout(() => {
      void worker.terminate();
      finish(() => {
        reject(new EdaResearchError("body-not-found", `PDF 解析超时（>${Math.round(timeoutMs / 1000)}s），已跳过直连解析。`));
      });
    }, timeoutMs);

    signal.addEventListener("abort", onAbort, { once: true });

    worker.once("message", (raw: unknown) => {
      void worker.terminate();
      if (typeof raw === "object" && raw !== null) {
        const msg = raw as { ok?: unknown; text?: unknown; loadError?: unknown; error?: unknown };
        if (msg.ok === true && typeof msg.text === "string") {
          finish(() => resolve(msg.text as string));
          return;
        }
        if (msg.loadError === true) {
          finish(() => {
            try {
              resolve(extractPdfTextFromBuffer(sanitized));
            } catch (err: unknown) {
              reject(err);
            }
          });
          return;
        }
        finish(() => reject(new EdaResearchError(
          "body-not-found",
          typeof msg.error === "string" && msg.error ? msg.error : "PDF 文本解析失败。"
        )));
        return;
      }
      finish(() => reject(new EdaResearchError("body-not-found", "PDF 解析工作线程返回了无效结果。")));
    });

    worker.once("error", () => {
      void worker.terminate();
      finish(() => {
        try {
          resolve(extractPdfTextFromBuffer(sanitized));
        } catch (err: unknown) {
          reject(err);
        }
      });
    });

    worker.once("exit", (code) => {
      if (!settled) {
        finish(() => reject(new EdaResearchError("body-not-found", `PDF 解析工作线程异常退出（code ${code}）。`)));
      }
    });
  });
}

async function deepseekJson(
  path: string, body: Record<string, unknown>, cred: DeepSeekCredentials,
  signal: AbortSignal, request: typeof fetch, timeoutMs: number
): Promise<unknown> {
  throwIfAborted(signal);
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const response = await request(new URL(`${cred.baseUrl}${path}`), {
    method: "POST",
    signal: combined,
    headers: { "Authorization": `Bearer ${cred.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (response.status !== 200) throw new Error(`DeepSeek ${path} HTTP ${response.status}`);
  return readResponseWithSignal(response.json(), combined, () => {
    void response.body?.cancel().catch(() => {});
  });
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
    throwIfAborted(signal);
    if (cred) {
      let responseStatus: number | undefined;
      try {
        const combined = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
        const response = await request(new URL(`${cred.baseUrl}/v1/tools/search`), {
          method: "POST",
          signal: combined,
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
          const payload: unknown = await readResponseWithSignal(response.json(), combined, () => {
            void response.body?.cancel().catch(() => {});
          });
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
        throwIfAborted(signal);
        attempts.push({
          engine: "deepseek", query: searchQuery,
          outcome: responseStatus === undefined ? "network-error" : "http-error",
          ...(responseStatus !== undefined ? { status: responseStatus } : {}),
          error: classifySearchError(error)
        });
      }
    }
    for (const host of engines) {
      throwIfAborted(signal);
      const endpoint = new URL(`https://${host}/search`);
      endpoint.searchParams.set("q", searchQuery);
      let responseStatus: number | undefined;
      try {
        const combined = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
        const response = await request(endpoint, {
          signal: combined,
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
        const html = await readResponseWithSignal(response.text(), combined, () => {
          void response.body?.cancel().catch(() => {});
        });
        const links = parseBingLinks(html);
        const uniqueLinks = dedupeResults(links);
        const allowed = uniqueLinks.filter((item) => isSourceUrl(new URL(item.url)));
        attempts.push({
          engine: host, query: searchQuery,
          outcome: allowed.length ? "hits" : "no-allowed-results",
          status: response.status, rawCount: links.length, allowedCount: allowed.length
        });
        if (allowed.length) return { results: dedupeResults(allowed).slice(0, 8), attempts };
      } catch (error: unknown) {
        throwIfAborted(signal);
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
        document = await extractPdfTextSafe(pdf, signal);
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
