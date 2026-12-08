/**
 * LinEDA - 业务服务契约统一出口 (ServiceKey Barrel)
 *
 * 按领域拆分为 core / runtime-ext / agent-ext / ui 四个子模块，
 * 本文件保留完整向后兼容导出，且严格保持契约层零向下依赖。
 */

export * from "./services/core.ts";
export * from "./services/runtime-ext.ts";
export * from "./services/agent-ext.ts";
export * from "./services/ui.ts";
export * from "./services/eda.ts";
export * from "./services/eda.ts";
