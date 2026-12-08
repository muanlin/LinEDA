/**
 * LinEDA - 工具参数轻量 JSON Schema 校验
 *
 * 只校验当前工具契约实际使用的结构关键字（type / required / additionalProperties / enum / items），
 * 对未识别关键字保持宽松，避免误伤 MCP 或外部插件提供的扩展 schema。
 */

import type { JsonSchemaObject } from "../contracts/tool.ts";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function describeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function validateValue(value: unknown, schema: unknown, path: string): void {
  if (!isObject(schema)) {
    return;
  }

  const declaredType = schema["type"];
  if (typeof declaredType === "string" && !matchesType(value, declaredType)) {
    throw new Error(`参数校验失败: '${path}' 必须是 ${declaredType}，实际为 ${describeValue(value)}`);
  }
  if (
    Array.isArray(declaredType) &&
    declaredType.length > 0 &&
    !declaredType.some((item) => typeof item === "string" && matchesType(value, item))
  ) {
    throw new Error(
      `参数校验失败: '${path}' 类型不匹配，允许 ${declaredType.join(" | ")}，实际为 ${describeValue(value)}`
    );
  }

  const enumValues = schema["enum"];
  if (
    Array.isArray(enumValues) &&
    enumValues.length > 0 &&
    !enumValues.some((candidate) => Object.is(candidate, value))
  ) {
    throw new Error(
      `参数校验失败: '${path}' 的值不在允许范围内（${enumValues.map(String).join(", ")}）`
    );
  }

  if (isObject(value)) {
    const properties = isObject(schema["properties"]) ? schema["properties"] : {};
    const required = Array.isArray(schema["required"])
      ? schema["required"].filter((item): item is string => typeof item === "string")
      : [];

    for (const key of required) {
      if (!(key in value)) {
        throw new Error(`参数校验失败: 缺少必填字段 '${key}'`);
      }
    }

    for (const [key, child] of Object.entries(value)) {
      const childSchema = properties[key];
      if (childSchema !== undefined) {
        validateValue(child, childSchema, `${path}.${key}`);
        continue;
      }
      if (schema["additionalProperties"] === false) {
        const allowed = Object.keys(properties);
        const allowedText = allowed.length > 0 ? `（允许字段: ${allowed.join(", ")}）` : "";
        throw new Error(`参数校验失败: 存在未知字段 '${key}'${allowedText}`);
      }
    }
  }

  if (Array.isArray(value)) {
    const items = schema["items"];
    if (Array.isArray(items)) {
      for (let index = 0; index < value.length && index < items.length; index += 1) {
        validateValue(value[index], items[index], `${path}[${index}]`);
      }
    } else if (isObject(items)) {
      for (let index = 0; index < value.length; index += 1) {
        validateValue(value[index], items, `${path}[${index}]`);
      }
    }
  }
}

/**
 * 在策略评估与工具执行之前校验模型传入的参数结构。
 */
export function validateToolArguments(
  schema: JsonSchemaObject,
  args: Record<string, unknown>
): void {
  validateValue(args, schema, "参数");
}
