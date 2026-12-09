/**
 * LinEDA - 应用包公共 SDK
 *
 * 基座契约（插件定义、服务键、模型/工具/事件类型、错误与 DSH 兼容层）全部来自
 * `lincode/sdk` 运行时依赖；本入口在其上叠加 EDA 领域契约正典出口。
 * EDA 插件实现请从 `lineda/eda/plugins/*` 子路径导入，契约从 `lineda/eda/contracts` 导入。
 */

export * from "lincode/sdk";

// EDA 领域契约正典出口（服务键经 lincode/sdk 声明，事件负载保持 eda:* 名称不变）
export * from "./eda/contracts/eda.ts";
export type { EdaEventMap, EdaEventName } from "./eda/contracts/events.ts";

// 历史品牌名兼容别名（既有 lineda/sdk 消费者可继续使用；新代码请用 LinCode 正名）
export {
  LINCODE_PLUGIN_BRAND as LINEDA_PLUGIN_BRAND,
  LinCodeError as LinEdaError,
  isLinCodeError as isLinEdaError,
  type LinCodeErrorCode as LinEdaErrorCode
} from "lincode/sdk";

import type { LinCodeEventMap } from "lincode/sdk";
import type { EdaEventMap } from "./eda/contracts/events.ts";

/** 历史事件映射别名：基座事件 + EDA 领域事件的完整映射。 */
export type LinEdaEventMap = LinCodeEventMap & EdaEventMap;
export type LinEdaEventName = keyof LinEdaEventMap & string;