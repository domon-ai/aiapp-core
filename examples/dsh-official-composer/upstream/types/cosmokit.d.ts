export function isNullable(value: unknown): value is null | undefined
export function isPlainObject(value: unknown): value is Record<string, unknown>
export function sleep(ms: number): Promise<void>
export function noop(): void
export function pick<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K>
export function omit<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Omit<T, K>
