/**
 * LinEDA - 联网检索多引擎/直连阅读与原理图自动布局翻页确定性测试
 *
 * 回归背景：
 * - 搜索仅使用 Bing cn → www 与可选 DeepSeek Search，Jina 仅用于资料阅读兜底；
 * - autoPlaceSchematic 单页 4×7=28 槽位，37 器件溢出硬报错阻断 eda_design_plan。
 * 覆盖：Bing 优先与 ck/a 解包、允许域过滤、attempt 诊断、直连阅读摘录、跳转出域回退、
 * PDF 内置解析与回退转码、37 器件自动翻页且连通性门禁通过。
 * 网络全部使用注入的 fake request，不联网；磁盘零写入。
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import { autoPlaceSchematic } from "../../src/eda/design/auto-wire.ts";
import { runPrewriteConnectivityGate } from "../../src/eda/design/connectivity-gate.ts";
import { materializeDesignSpec } from "../../src/eda/design/project-builder.ts";
import { EdaResearchError, isSourceUrl, readEdaSource, searchEdaSources } from "../../src/eda/workflow/research.ts";

function htmlResponse(body: string, url: string, contentType = "text/html; charset=utf-8"): Response {
  const res = new Response(body, { status: 200, headers: { "content-type": contentType } });
  Object.defineProperty(res, "url", { value: url });
  return res;
}

function fetchFailed(): Error {
  return Object.assign(new Error("fetch failed"), { cause: new Error("UND_ERR_CONNECT_TIMEOUT") });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

// 单测不得依赖运行环境真实 DEEPSEEK_API_KEY：模块加载即清空，DeepSeek 用例自行注入假 key 并在 finally 复原
process.env["DEEPSEEK_API_KEY"] = "";

test("searchEdaSources: Bing 优先、ck/a 解包与允许域过滤", async () => {
  const wrapped = `a1${Buffer.from("https://www.analog.com/en/products/ltc3119.html").toString("base64")}`;
  const bingHtml = [
    '<li class="b_algo"><h2><a href="https://www.ti.com/product/SC8701">SC8701 TI</a></h2></li>',
    `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&&p=1&u=${wrapped}&ntb=1">LTC3119</a></h2></li>`,
    '<li class="b_algo"><h2><a href="https://example.com/off-list">off list</a></h2></li>'
  ].join("");
  const called: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    called.push(url.hostname);
    if (url.hostname === "cn.bing.com") return htmlResponse(bingHtml, url.href);
    throw fetchFailed();
  };
  const results = await searchEdaSources("SC8701 datasheet", AbortSignal.timeout(5000), request);
  assert.equal(called[0], "cn.bing.com");
  assert.equal(results.results.length, 2);
  assert.equal(results.results[0]?.url, "https://www.ti.com/product/SC8701");
  assert.equal(results.results[1]?.url, "https://www.analog.com/en/products/ltc3119.html");
  assert.deepEqual(results.attempts[0], {
    engine: "cn.bing.com",
    query: "SC8701 datasheet",
    outcome: "hits",
    status: 200,
    rawCount: 3,
    allowedCount: 2
  });
});

test("searchEdaSources: Bing cn 无命中时尝试 Bing www，不访问其他搜索引擎", async () => {
  const called: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    called.push(url.hostname);
    if (url.hostname === "www.bing.com") {
      return htmlResponse('<li class="b_algo"><h2><a href="https://www.ti.com/product/TPS55288">TPS55288</a></h2></li>', url.href);
    }
    if (url.hostname === "cn.bing.com") return htmlResponse("<html></html>", url.href);
    throw fetchFailed();
  };
  const results = await searchEdaSources("TPS55288", AbortSignal.timeout(5000), request);
  assert.deepEqual(called, ["cn.bing.com", "www.bing.com"]);
  assert.equal(results.results.length, 1);
  assert.equal(results.results[0]?.url, "https://www.ti.com/product/TPS55288");
});

test("readEdaSource: 直连原厂 HTML 本地取正文并摘录关键词", async () => {
  const called: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    called.push(url.hostname);
    return htmlResponse(
      "<html><body><p>SC8701 input voltage 2.7V to 36V synchronous buck-boost controller.</p><script>var x = 1;</script></body></html>",
      url.href
    );
  };
  const res = await readEdaSource("https://www.southchip.com/product/SC8701", ["input voltage"], AbortSignal.timeout(5000), request);
  assert.deepEqual(called, ["www.southchip.com"]);
  assert.equal(res.excerpts.length, 1);
  assert.match(res.excerpts[0] ?? "", /2\.7V to 36V/);
  assert.ok(!(res.excerpts[0] ?? "").includes("var x"));
});

test("readEdaSource: 拒绝白名单外网址并区分正文缺失", async () => {
  await assert.rejects(
    () => readEdaSource("https://example.com/datasheet.pdf", [], AbortSignal.timeout(5000), fetch),
    (error: unknown) => error instanceof EdaResearchError && error.code === "url-rejected"
  );
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "r.jina.ai") {
      return htmlResponse("Warning: access denied\n", url.href, "text/plain");
    }
    return new Response("blocked", { status: 403 });
  };
  await assert.rejects(
    () => readEdaSource("https://www.ti.com/product/sample", [], AbortSignal.timeout(5000), request),
    (error: unknown) => error instanceof EdaResearchError && error.code === "body-not-found"
  );
});

test("readEdaSource: 直连跳转出允许域时回退 Jina 转码", async () => {
  const called: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    called.push(url.hostname);
    if (url.hostname === "r.jina.ai") {
      return htmlResponse("Title: SC8701\n\nSC8701 input voltage 2.7V to 36V.\n", url.href, "text/plain");
    }
    return htmlResponse("<html><body>redirected</body></html>", "https://evil.example.com/landing");
  };
  const res = await readEdaSource("https://www.southchip.com/product/SC8701", ["input voltage"], AbortSignal.timeout(5000), request);
  assert.ok(called.includes("r.jina.ai"));
  assert.match(res.excerpts[0] ?? "", /2\.7V to 36V/);
});

test("readEdaSource: 直连 PDF 用内置引擎摘录关键词", async () => {
  const content = "BT /F1 12 Tf (Output current 2A continuous) Tj ET";
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Type /Page /Contents 2 0 R >> endobj",
    `2 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
    "%%EOF"
  ].join("\n");
  const sourceUrl = "https://www.ti.com/lit/ds/symlink/sample.pdf";
  for (const contentType of ["application/pdf", "application/octet-stream"]) {
    const request: typeof fetch = async (input) => {
      assert.equal(String(input), sourceUrl);
      return htmlResponse(pdf, sourceUrl, contentType);
    };
    const res = await readEdaSource(sourceUrl, ["output current"], AbortSignal.timeout(5000), request);
    assert.equal(res.sourceUrl, sourceUrl);
    assert.match(res.excerpts[0] ?? "", /Output current 2A continuous/);
    assert.equal(res.missingTerms, undefined);
  }
});

test("readEdaSource: PDF 无可读文本时回退转码服务", async () => {
  const called: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    called.push(url.hostname);
    if (url.hostname === "r.jina.ai") {
      return htmlResponse("Title: datasheet\n\nOutput current 2A continuous.\n", url.href, "text/plain");
    }
    return htmlResponse("%PDF-1.7", url.href, "application/pdf");
  };
  const res = await readEdaSource("https://www.ti.com/lit/ds/symlink/sc8701.pdf", [], AbortSignal.timeout(5000), request);
  assert.ok(called.includes("r.jina.ai"));
  assert.match(res.excerpts[0] ?? "", /2A continuous/);
});

test("searchEdaSources: 有 DEEPSEEK_API_KEY 时优先官方 Search API 并按允许域过滤", async () => {
  process.env["DEEPSEEK_API_KEY"] = "unit-test-key";
  try {
    const called: { host: string; method: string; body: string }[] = [];
    const request: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      called.push({ host: url.hostname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "" });
      if (url.hostname === "api.deepseek.com" && url.pathname === "/v1/tools/search") {
        return jsonResponse({ results: [
          { title: "SC8701", url: "https://www.southchip.com/en/product/SC8701" },
          { title: "off list", url: "https://example.com/x" }
        ] });
      }
      throw fetchFailed();
    };
    const results = await searchEdaSources("SC8701 datasheet", AbortSignal.timeout(5000), request);
    assert.equal(called.length, 1);
    assert.equal(called[0]?.host, "api.deepseek.com");
    assert.equal(called[0]?.method, "POST");
    const sent = JSON.parse(called[0]?.body ?? "{}") as { query?: unknown };
    assert.ok(typeof sent.query === "string" && sent.query.length <= 128);
    assert.equal(results.results.length, 1);
    assert.equal(results.results[0]?.url, "https://www.southchip.com/en/product/SC8701");
    assert.equal(results.attempts[0]?.engine, "deepseek");
  } finally {
    process.env["DEEPSEEK_API_KEY"] = "";
  }
});

test("searchEdaSources: DeepSeek Search 401 时回退 Bing 引擎链", async () => {
  process.env["DEEPSEEK_API_KEY"] = "unit-test-key";
  try {
    const called: string[] = [];
    const request: typeof fetch = async (input) => {
      const url = new URL(String(input));
      called.push(url.hostname);
      if (url.hostname === "api.deepseek.com") return jsonResponse({ error: { message: "invalid key" } }, 401);
      if (url.hostname === "cn.bing.com") {
        return htmlResponse('<li class="b_algo"><h2><a href="https://www.ti.com/product/SC8701">SC8701</a></h2></li>', url.href);
      }
      throw fetchFailed();
    };
    const results = await searchEdaSources("SC8701 datasheet", AbortSignal.timeout(5000), request);
    assert.deepEqual(called, ["api.deepseek.com", "cn.bing.com"]);
    assert.equal(results.results.length, 1);
    assert.equal(results.attempts[0]?.outcome, "http-error");
  } finally {
    process.env["DEEPSEEK_API_KEY"] = "";
  }
});

test("searchEdaSources: 型号优先改写并接受扩展原厂域", async () => {
  const called: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    called.push(url.hostname);
    if (url.hostname === "cn.bing.com") {
      assert.equal(url.searchParams.get("q"), "TP4056 datasheet");
      return htmlResponse([
        '<li class="b_algo"><h2><a href="https://item.szlcsc.com/354934.html">LCSC</a></h2></li>',
        '<li class="b_algo"><h2><a href="https://ti.com.cn/product/sample">TI CN</a></h2></li>',
        '<li class="b_algo"><h2><a href="https://evilti.com.cn.example.org/">spoof</a></h2></li>'
      ].join(""), url.href);
    }
    throw fetchFailed();
  };
  const result = await searchEdaSources("TP4056 Type-C lithium battery charger", AbortSignal.timeout(5000), request);
  assert.deepEqual(called, ["cn.bing.com"]);
  assert.deepEqual(result.results.map((item) => item.url), [
    "https://item.szlcsc.com/354934.html",
    "https://ti.com.cn/product/sample"
  ]);
  assert.equal(isSourceUrl(new URL("https://www.ti.com.cn/product/zh-cn/TLC555")), true);
  assert.equal(isSourceUrl(new URL("https://datasheet5.oss-cn-shanghai.aliyuncs.com/x.pdf")), false);
});

test("searchEdaSources: HTTP 响应无命中不报告网络不可用，纯网络失败附带 attempts", async () => {
  const noHits = await searchEdaSources("TPS55288 datasheet", AbortSignal.timeout(5000), async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "cn.bing.com") return htmlResponse(
      '<li class="b_algo"><h2><a href="https://example.com/not-allowed">other</a></h2></li>', url.href
    );
    throw fetchFailed();
  });
  assert.deepEqual(noHits.results, []);
  assert.equal(noHits.attempts.length, 2);
  assert.deepEqual(noHits.attempts.map((attempt) => attempt.outcome), ["no-allowed-results", "network-error"]);

  await assert.rejects(
    () => searchEdaSources("TPS55288 datasheet", AbortSignal.timeout(5000), async () => {
      throw fetchFailed();
    }),
    (error: unknown) =>
      error instanceof EdaResearchError &&
      error.code === "network-unavailable" &&
      error.attempts?.length === 2 &&
      error.attempts.every((attempt) => attempt.outcome === "network-error")
  );
});

test("searchEdaSources: 收到 HTTP 响应后解析失败记为 http-error", async () => {
  process.env["DEEPSEEK_API_KEY"] = "unit-test-key";
  try {
    const result = await searchEdaSources("TPS55288 datasheet", AbortSignal.timeout(5000), async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "api.deepseek.com") return new Response("{invalid", { status: 200 });
      throw fetchFailed();
    });
    assert.deepEqual(result.results, []);
    assert.equal(result.attempts[0]?.outcome, "http-error");
    assert.equal(result.attempts[0]?.status, 200);
    assert.equal(result.attempts[1]?.outcome, "network-error");
  } finally {
    process.env["DEEPSEEK_API_KEY"] = "";
  }
});

test("readEdaSource: 有 key 时优先 DeepSeek Fetch 并将 Markdown 转纯文本摘录", async () => {
  process.env["DEEPSEEK_API_KEY"] = "unit-test-key";
  try {
    const called: string[] = [];
    const request: typeof fetch = async (input) => {
      const url = new URL(String(input));
      called.push(url.hostname);
      if (url.hostname === "api.deepseek.com" && url.pathname === "/v1/tools/fetch") {
        return jsonResponse({
          title: "SC8701",
          content: "# SC8701\n\n[Datasheet](https://www.southchip.com/ds.pdf)\n\nInput voltage **2.7V to 36V** synchronous buck-boost.\n"
        });
      }
      throw fetchFailed();
    };
    const res = await readEdaSource("https://www.southchip.com/product/SC8701", ["input voltage"], AbortSignal.timeout(5000), request);
    assert.deepEqual(called, ["api.deepseek.com"]);
    assert.match(res.excerpts[0] ?? "", /2\.7V to 36V/);
    assert.ok(!(res.excerpts[0] ?? "").includes("**"));
    assert.ok(!(res.excerpts[0] ?? "").includes("]("));
  } finally {
    process.env["DEEPSEEK_API_KEY"] = "";
  }
});

test("readEdaSource: DeepSeek Fetch 404 时回退直连原厂页", async () => {
  process.env["DEEPSEEK_API_KEY"] = "unit-test-key";
  try {
    const called: string[] = [];
    const request: typeof fetch = async (input) => {
      const url = new URL(String(input));
      called.push(url.hostname);
      if (url.hostname === "api.deepseek.com") return jsonResponse({ error: { message: "not found" } }, 404);
      return htmlResponse("<html><body><p>SC8701 input voltage 2.7V to 36V.</p></body></html>", url.href);
    };
    const res = await readEdaSource("https://www.southchip.com/product/SC8701", ["input voltage"], AbortSignal.timeout(5000), request);
    assert.deepEqual(called, ["api.deepseek.com", "www.southchip.com"]);
    assert.match(res.excerpts[0] ?? "", /2\.7V to 36V/);
  } finally {
    process.env["DEEPSEEK_API_KEY"] = "";
  }
});

/** 37 器件（5 功能件 + 32 电阻两两配对）单页 28 槽位必然溢出，验证自动翻页与跨页 port 连通 */
function create37ComponentSpec(): DesignSpec {
  const components: DesignSpec["components"] = [
    { ref: "J1", value: "HDR-1x2", symbol: "HDR2", footprint: "HDR2" },
    { ref: "J2", value: "HDR-1x2", symbol: "HDR2", footprint: "HDR2" },
    { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0603" },
    { ref: "C2", value: "10uF", symbol: "CAP", footprint: "C0603" },
    { ref: "U1", value: "AMS1117-3.3", symbol: "AMS1117", footprint: "SOT223" },
    ...Array.from({ length: 32 }, (_, i) => ({ ref: `R${i + 1}`, value: "10k", symbol: "RES", footprint: "R0603" }))
  ];
  const nets: Record<string, string[]> = {
    VIN: ["J1.1", "C1.1", "U1.3"],
    VOUT: ["U1.2", "U1.4", "C2.1", "J2.1"],
    GND: ["J1.2", "C1.2", "U1.1", "C2.2", "J2.2"]
  };
  for (let k = 1; k <= 16; k += 1) {
    nets[`KA${k}`] = [`R${2 * k - 1}.1`, `R${2 * k}.1`];
    nets[`KB${k}`] = [`R${2 * k - 1}.2`, `R${2 * k}.2`];
  }
  return {
    projectName: "Paginate_37",
    schematicTitle: "S1",
    pcbTitle: "B1",
    sheets: ["P1"],
    board: { widthMm: 50, heightMm: 35, layers: 2 },
    components,
    nets,
    sch: { autoPlaceGroups: [components.map((c) => c.ref)], place: [], wires: [], flags: [], autoWire: true },
    pcb: { place: [], autoPlace: true }
  };
}

test("autoPlaceSchematic: 37 器件自动翻页且写盘前连通性门禁通过", () => {
  const spec = create37ComponentSpec();
  const placed = autoPlaceSchematic(spec);
  assert.ok((placed.sheets?.length ?? 0) >= 2, `应自动增页，实际 sheets=${JSON.stringify(placed.sheets)}`);
  assert.equal(placed.sch.place.length, 37);
  assert.equal(new Set(placed.sch.place.map((p) => p.ref)).size, 37);
  const plan = runPrewriteConnectivityGate(materializeDesignSpec(spec));
  assert.equal(plan.ok, true, `跨页 port 连通应过门禁，实际错误: ${JSON.stringify(plan.errors)}`);
});
