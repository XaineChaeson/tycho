function settingsObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export function withoutSettingsKeys(text: string, keys: readonly string[]): string {
  const object = settingsObject(text);
  if (object === undefined || !keys.some((key) => Object.hasOwn(object, key))) return text;
  for (const key of keys) delete object[key];
  return `${JSON.stringify(object, null, 2)}\n`;
}

export function geminiTierFileText(text: string, managedAccount: boolean): string {
  const withoutEffort = withoutSettingsKeys(text, ['effort']);
  if (!managedAccount) return withoutEffort;
  const object = withoutEffort.trim() === '' ? {} : settingsObject(withoutEffort);
  if (object === undefined) return withoutEffort;
  if (Object.hasOwn(object, 'modelProvider') && object.modelProvider !== undefined && object.modelProvider !== '') {
    return withoutEffort;
  }
  return `${JSON.stringify({ ...object, modelProvider: 'gemini' }, null, 2)}\n`;
}
