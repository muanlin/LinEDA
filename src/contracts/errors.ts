/**
 * LinEDA - 结构化错误类型与错误码 (LinEdaError)
 *
 * 为运行时与插件提供机器可读的错误码与标准 Error.cause 链，
 * 避免调用方通过匹配中文/英文报错文案正则来判断故障类型。
 */

export type LinEdaErrorCode =
  | "TIMEOUT"
  | "ABORTED"
  | "POLICY_DENIED"
  | "VALIDATION_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "SCOPE_CLOSED"
  | "RUNTIME_REENTRANCY"
  | "EVENT_NAMESPACE_RESERVED"
  | "SECURITY_VIOLATION"
  | "PLUGIN_LOAD_ERROR"
  | "UNKNOWN";

export class LinEdaError extends Error {
  readonly code: LinEdaErrorCode;

  constructor(code: LinEdaErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LinEdaError";
    this.code = code;
  }
}

export function isLinEdaError(
  err: unknown,
  code?: LinEdaErrorCode
): err is LinEdaError {
  if (!(err instanceof LinEdaError)) {
    return false;
  }
  return code === undefined || err.code === code;
}
