export type GeometryOperationRequestRef<T> = { current: T };

export function invalidateGeometryOperationRequest(
  requestTokenRef: GeometryOperationRequestRef<number>,
  activeControllerRef: GeometryOperationRequestRef<AbortController | null>,
): void {
  requestTokenRef.current += 1;
  activeControllerRef.current?.abort();
  activeControllerRef.current = null;
}
