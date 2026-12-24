import type { ModelProvider, ModelRequest } from "lincode/sdk";

// runRoleTurn 不经过主会话的 context-basic / compaction-basic。只缩减发送副本，
// 不改 SDK 用于权限、重复调用校验的历史，也不跨角色借用摘要。
function estimate(value: unknown): number {
  const text = JSON.stringify(value);
  return Math.ceil(text.length / 3 + (text.match(/[^\x00-\x7f]/g)?.length ?? 0) * 2 / 3) + 8;
}

export function fitRoleContext(request: ModelRequest, model: ModelProvider) {
  const window = model.contextWindow ?? 128_000;
  const reserve = Math.min(request.maxTokens ?? 32_768, model.maxOutputTokens ?? 32_768, Math.floor(window / 4));
  const available = window - reserve;
  const trigger = Math.min(400_000, Math.floor(available * 0.8));
  const messages = [...request.messages];
  let size = estimate(request.tools ?? []) + messages.reduce((sum, m) => sum + estimate(m), 0);
  let compacted = false;
  // 同一角色反复进行事务预检时，只保留最后一次完整实板回读，保留历史操作和诊断。
  if (size >= trigger) {
    let haveBoard = false;
    for (let i = messages.length - 1; i >= 0 && size >= trigger; i--) {
      const m = messages[i]!;
      if (m.role !== "user") continue;
      const start = m.content.lastIndexOf("\n{") + 1;
      let task: unknown;
      try { task = JSON.parse(m.content.slice(start)); } catch { continue; }
      if (!task || typeof task !== "object") continue;
      const previous = "previous" in task ? task.previous : undefined;
      const key = previous && typeof previous === "object" && "board" in previous ? previous : undefined;
      if (!key?.board && !("latestBoard" in task && task.latestBoard)) continue;
      if (!haveBoard) { haveBoard = true; continue; }
      if (key) delete (key as { board?: unknown }).board;
      if ("latestBoard" in task) delete (task as { latestBoard?: unknown }).latestBoard;
      const short = { ...m, content: m.content.slice(0, start) + JSON.stringify(task) };
      size -= estimate(m) - estimate(short);
      messages[i] = short;
      compacted = true;
    }
  }
  // 决策补交、格式错误及局部事务都不能取代完整方案。
  const lastReply = size < trigger ? -1 : messages.findLastIndex(m => {
    if (m.role !== "assistant" || m.toolCalls?.length) return false;
    try {
      const reply: unknown = JSON.parse(m.content);
      return !!reply && typeof reply === "object" && ("design" in reply || "pcb" in reply);
    } catch { return false; }
  });
  const firstTask = messages.findIndex(m => m.role === "user");
  if (size >= trigger && firstTask >= 0 && lastReply > firstTask) {
    const lastTask = messages.findLastIndex((m, i) => i < lastReply && m.role === "user");
    // 保留查库证据和工具配对，避免 SDK 拒绝因历史丢失而重复发出的查询。
    for (let i = lastTask - 1; i > firstTask && size >= trigger; i--) {
      const m = messages[i]!;
      if (m.role !== "assistant" || m.toolCalls?.length) continue;
      size -= estimate(m);
      messages.splice(i, 1);
      if (i - 1 > firstTask && messages[i - 1]?.role === "user") {
        size -= estimate(messages[i - 1]);
        messages.splice(--i, 1);
      }
      compacted = true;
    }
  }
  for (let i = 0; i < messages.length && size >= trigger; i++) {
    const m = messages[i]!;
    if (m.role !== "tool" || m.content.length <= 800) continue;
    const short = { ...m, parts: undefined, content: m.content.slice(0, 520) +
      "\n[工具回执中段已压缩，缺失内容不可作为证据]\n" + m.content.slice(-200) };
    size -= estimate(m) - estimate(short);
    messages[i] = short;
    compacted = true;
  }
  if (size > available) throw new Error("角色上下文不足，压缩后估计输入 " + size + "，可用 " + available + "，窗口 " + window);
  // model-manager 对未登记的 Flash 型号默认只发 16K。预留值必须同时写入实际请求。
  return { request: { ...request, messages, maxTokens: reserve }, compacted, estimatedInput: size, window, trigger };
}
