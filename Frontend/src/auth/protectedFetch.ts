import { appPath } from "../lib/app-path.ts";

const unauthorizedListeners = new Set<() => void>();
let session = new AbortController();

export function watchUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => { unauthorizedListeners.delete(listener); };
}

export function invalidateProtectedRequests(): void {
  session.abort();
  session = new AbortController();
}

export async function protectedFetch(path: string, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ? AbortSignal.any([init.signal, session.signal]) : session.signal;
  const response = await fetch(path.startsWith("/") ? appPath(path) : path, { ...init, cache: "no-store", signal });
  if (response.status === 401 && !signal.aborted) {
    unauthorizedListeners.forEach((listener) => listener());
  }
  return response;
}
