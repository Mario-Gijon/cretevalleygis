export type PreferenceRead<T> =
  | { status: "missing" | "invalid" }
  | { status: "valid"; value: T };

export function readStoredChoicePreference<T extends string>(
  stored: string | null,
  choices: readonly T[],
): PreferenceRead<T> {
  if (stored === null) return { status: "missing" };
  return choices.includes(stored as T) ? { status: "valid", value: stored as T } : { status: "invalid" };
}

export function choicePreferenceOrDefault<T extends string>(
  stored: string | null,
  choices: readonly T[],
  fallback: T,
): T {
  const result = readStoredChoicePreference(stored, choices);
  return result.status === "valid" ? result.value : fallback;
}

export function isBoundedPreferenceNumber(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;
}

export function readStoredNumberPreference(
  stored: string | null,
  minimum: number,
  maximum: number,
): PreferenceRead<number> {
  if (stored === null) return { status: "missing" };
  if (stored.trim() === "") return { status: "invalid" };
  const value = Number(stored);
  return isBoundedPreferenceNumber(value, minimum, maximum)
    ? { status: "valid", value }
    : { status: "invalid" };
}

export function numberPreferenceOrDefault(
  stored: string | null,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const result = readStoredNumberPreference(stored, minimum, maximum);
  return result.status === "valid" ? result.value : fallback;
}

export function readStoredBooleanPreference(stored: string | null): PreferenceRead<boolean> {
  if (stored === null) return { status: "missing" };
  if (stored === "true") return { status: "valid", value: true };
  if (stored === "false") return { status: "valid", value: false };
  return { status: "invalid" };
}

export function booleanPreferenceOrDefault(stored: string | null, fallback: boolean): boolean {
  const result = readStoredBooleanPreference(stored);
  return result.status === "valid" ? result.value : fallback;
}

export function colorPreferenceOrDefault(stored: string | null, fallback: string): string {
  return stored !== null && /^#[\da-f]{6}$/i.test(stored) ? stored : fallback;
}
