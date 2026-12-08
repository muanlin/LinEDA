#!/usr/bin/env node
/**
 * 离线 Mock 外部编码 Agent CLI 夹具，供 P15-2 集成测试使用。
 * 支持模式：--mode ok | json | fail | slow | env
 */

const args = process.argv.slice(2);
let mode = "ok";
let task = "";

for (let i = 0; i < args.length; i += 1) {
  const cur = args[i];
  if (cur === "--mode" && i + 1 < args.length) {
    mode = args[i + 1];
    i += 1;
  } else if (cur === "--task" && i + 1 < args.length) {
    task = args[i + 1];
    i += 1;
  } else if (!cur.startsWith("--") && !task) {
    task = cur;
  }
}

if (mode === "slow") {
  const timer = setTimeout(() => {
    process.stdout.write("slow-finished\n");
    process.exit(0);
  }, 5_000);
  process.on("SIGTERM", () => {
    clearTimeout(timer);
    process.exit(143);
  });
} else if (mode === "fail") {
  process.stderr.write("mock external agent failure\n");
  process.exit(2);
} else if (mode === "env") {
  process.stdout.write(
    JSON.stringify({
      reply: `SECRET=${process.env.SECRET_TOKEN ?? "NONE"}|ALLOWED=${process.env.ALLOWED_MOCK_KEY ?? "NONE"}`
    }) + "\n"
  );
  process.exit(0);
} else if (mode === "json") {
  process.stdout.write(
    JSON.stringify({
      reply: `json-done:${task}`,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    }) + "\n"
  );
  process.exit(0);
} else {
  process.stdout.write(`ok-done:${task}\n`);
  process.exit(0);
}
