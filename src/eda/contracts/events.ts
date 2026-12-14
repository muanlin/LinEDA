/**
 * LinEDA - EDA 领域事件契约 (EdaEventMap)
 *
 * 定义 EDA 插件与宿主/面板之间的 `eda:*` 事件负载结构。
 * 事件名称与数据保持与迁移前完全一致，供 LinEDA SDK 与独立 LinCode 宿主共同消费。
 */

export interface EdaEventMap {
  "eda:project:loaded": {
    projectDir: string;
    projectName: string;
    sheetCount: number;
    pcbCount: number;
  };
  "eda:project:changed": {
    projectDir: string;
    projectName: string;
    action: "build" | "copy" | "patch";
    modifiedFiles: readonly string[];
  };
  "eda:cli:session:opened": {
    sessionId: string;
    projectDir?: string | undefined;
    headless: boolean;
  };
  "eda:cli:session:closed": {
    sessionId: string;
    reason: "normal" | "dispose" | "error";
  };
  "eda:verify:completed": {
    projectDir: string;
    projectName: string;
    ok: boolean;
    errorCount: number;
    warningCount: number;
    gatesExecuted: readonly string[];
  };
  "eda:render:captured": {
    projectDir: string;
    outDir: string;
    imagePaths: readonly string[];
  };
}

export type EdaEventName = keyof EdaEventMap & string;