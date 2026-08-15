const sensitiveKeyPattern = /(password|secret|token|authorization|api.?key|ssn|account.?number|member.?id)/i;

const textPatterns: Array<[RegExp, string]> = [
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[REDACTED_SSN]"],
  [/\b(?:\d[ -]*?){13,19}\b/g, "[REDACTED_ACCOUNT_NUMBER]"],
  [/\b(?:sk[-][A-Za-z0-9_-]{12,}|gsk[_][A-Za-z0-9]{12,}|gh[pousr][_][A-Za-z0-9]{20,}|xox[baprs][-][A-Za-z0-9-]{10,})\b/g, "[REDACTED_API_KEY]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, "Bearer [REDACTED_TOKEN]"],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED_EMAIL]"]
];

export function redactText(value: string, sensitiveValues: string[] = []): string {
  let safeValue = value;
  const exactValues = [...new Set(sensitiveValues)]
    .filter((sensitiveValue) => sensitiveValue.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const sensitiveValue of exactValues) {
    safeValue = safeValue.split(sensitiveValue).join("[REDACTED_INPUT]");
  }
  for (const [pattern, replacement] of textPatterns) {
    safeValue = safeValue.replace(pattern, replacement);
  }
  return safeValue;
}

export function redactForLog(
  value: unknown,
  keyName = "",
  sensitiveValues: string[] = []
): unknown {
  if (sensitiveKeyPattern.test(keyName)) {
    return "[REDACTED]";
  }

  if (typeof value === "string") {
    return redactText(value, sensitiveValues);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => redactForLog(entry, "", sensitiveValues));
  }

  if (value && typeof value === "object") {
    const safeObject: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      safeObject[childKey] = redactForLog(childValue, childKey, sensitiveValues);
    }
    return safeObject;
  }

  return value;
}

export function scrubSensitiveInput(
  inputName: string,
  value: string,
  sensitiveInputNames: string[]
): string {
  const isSensitive = sensitiveInputNames.some(
    (name) => name.toLowerCase() === inputName.toLowerCase()
  );
  return isSensitive ? `[REDACTED:${inputName}]` : redactText(value);
}
