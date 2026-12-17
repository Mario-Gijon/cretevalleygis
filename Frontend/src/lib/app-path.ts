/** Resolve a same-origin application route under Vite's configured base path. */
const configuredBasePath = import.meta.env?.BASE_URL ?? "/";

export const APP_BASE_PATH = configuredBasePath.endsWith("/")
  ? configuredBasePath
  : `${configuredBasePath}/`;

export function appPath(path: string): string {
  const base = APP_BASE_PATH === "/" ? "" : APP_BASE_PATH.slice(0, -1);
  return `${base}/${path.replace(/^\/+/, "")}`;
}
