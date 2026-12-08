/**
 * LinEDA - 交互与控制面服务契约：斜杠命令、弹窗选择器与 Web UI 控制面
 */

import { defineServiceKey, type Disposer } from "../plugin.ts";
import type { ToolArtifactKind } from "../tool.ts";

export interface SlashCommandIo {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  raw(line: string): void;
}

export interface SlashCommandContextData {
  args: string[];
  rawArgs: string;
  cwd: string;
  io: SlashCommandIo;
}

export type SlashCommandOutcomeAction = "none" | "clear" | "exit" | "prompt";

export interface CommandExecutionResult {
  handled: boolean;
  action: SlashCommandOutcomeAction;
  prompt?: string | undefined;
}

export interface SlashCommandPromptOutcome {
  action: "prompt";
  prompt: string;
}

export interface SlashCommandDefinition {
  name: string;
  aliases?: readonly string[] | undefined;
  description: string;
  usage?: string | undefined;
  category?: string | undefined;
  execute(
    ctx: SlashCommandContextData
  ):
    | Promise<SlashCommandOutcomeAction | SlashCommandPromptOutcome | void>
    | SlashCommandOutcomeAction
    | SlashCommandPromptOutcome
    | void;
}

export interface CommandRegistry {
  register(command: SlashCommandDefinition): Disposer;
  list(): SlashCommandDefinition[];
  search(query: string): SlashCommandDefinition[];
  get(name: string): SlashCommandDefinition | undefined;
  execute(rawLine: string, cwd: string, io: SlashCommandIo): Promise<boolean>;
  executeWithResult(
    rawLine: string,
    cwd: string,
    io: SlashCommandIo
  ): Promise<CommandExecutionResult>;
}

/** 命令管理器契约别名（与 CommandRegistry 共享同一服务键） */
export type CommandManager = CommandRegistry;

export interface DialogActionButton {
  key: string;
  label: string;
}

export interface DialogOption {
  id: string;
  label: string;
  description?: string | undefined;
  badge?: string | undefined;
  isHeader?: boolean | undefined;
}

export interface ModalSpec {
  title: string;
  subtitle?: string | undefined;
  size?: "compact" | "medium" | "large" | undefined;
  searchable?: boolean | undefined;
  initialQuery?: string | undefined;
  inputPlaceholder?: string | undefined;
  maskInput?: boolean | undefined;
  items?: readonly DialogOption[] | undefined;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
  onSelect?(item: DialogOption): Promise<void> | void;
  onSubmitInput?(value: string): Promise<void> | void;
  onAction?(actionKey: string, item: DialogOption): Promise<void> | void;
  onClose?(): void;
}

export interface DialogKeyEvent {
  name?: string | undefined;
  ctrl?: boolean | undefined;
  meta?: boolean | undefined;
  shift?: boolean | undefined;
}

export interface DialogRenderState {
  title: string;
  subtitle?: string | undefined;
  size?: "compact" | "medium" | "large" | undefined;
  searchable?: boolean | undefined;
  isInputMode?: boolean | undefined;
  inputPlaceholder?: string | undefined;
  maskInput?: boolean | undefined;
  canGoBack?: boolean | undefined;
  query: string;
  items: readonly DialogOption[];
  selectedIndex: number;
  scrollOffset: number;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
}

export interface DialogService {
  openModal(spec: ModalSpec): void;
  pushModal?(spec: ModalSpec): void;
  popModal?(): void;
  updateModal(patch: Partial<ModalSpec>): void;
  closeModal(): void;
  isModalOpen(): boolean;
  getRenderState?(): DialogRenderState | undefined;
  onRenderChange?(listener: (state: DialogRenderState | undefined) => void): Disposer;
  setViewportLimits?(limits: { maxBodyRows?: number | undefined; maxScroll?: number | undefined }): void;
  handleKey?(str: string, key: DialogKeyEvent): boolean;
  handleScroll?(delta: number): void;
  handleSelectItem?(index: number, item: DialogOption): void;
  handleAction?(actionKey: string): void;
}

/** 本地 Web UI HTTP/SSE 控制面运行信息（不含任何敏感令牌） */
export interface WebServerInfo {
  host: string;
  port: number;
  url: string;
  running: boolean;
  connectedClients: number;
}

/** 插件向 Web 控制面注册的受控 HTTP 请求上下文（已通过 Bearer Token + Host/Origin 安全校验） */
export interface WebPluginRouteRequest {
  method: string;
  pathname: string;
  query: URLSearchParams;
  body?: unknown;
}

export interface WebPluginRouteResponse {
  status?: number | undefined;
  contentType?: string | undefined;
  body: unknown;
}

/** 业务插件向 Web UI 挂载的自定义路由（自动限定于 `/api/plugins/<pluginId>/<subpath>`） */
export interface WebPluginRoute {
  pluginId: string;
  method: "GET" | "POST";
  /** 相对于 `/api/plugins/<pluginId>/` 的子路径，例如 `"preview"` 或 `"bom"` */
  subpath: string;
  handler(req: WebPluginRouteRequest): Promise<WebPluginRouteResponse> | WebPluginRouteResponse;
}

/** 业务插件向 Web 工作台声明的自定义预览面板描述 */
export interface WebPanelSpec {
  id: string;
  pluginId: string;
  title: string;
  description?: string | undefined;
  artifactKinds?: readonly ToolArtifactKind[] | undefined;
  /** 可选数据拉取接口路径（相对于宿主根路径，如 `/api/plugins/my-eda/summary`） */
  apiPath?: string | undefined;
}

/** Web 控制面服务契约；getAuthToken 仅供进程内测试/集成方读取，严禁写入日志 */
export interface WebServerService {
  getInfo(): WebServerInfo;
  getAuthToken(): string;
  registerRoute?(route: WebPluginRoute): Disposer;
  registerPanel?(panel: WebPanelSpec): Disposer;
  listPanels?(): readonly WebPanelSpec[];
}

export const CommandRegistryKey = defineServiceKey<CommandRegistry>("command.registry");
export const CommandManagerKey = CommandRegistryKey;
export const DialogServiceKey = defineServiceKey<DialogService>("ui.dialog");
export const WebServerServiceKey = defineServiceKey<WebServerService>("ui.web.server");
