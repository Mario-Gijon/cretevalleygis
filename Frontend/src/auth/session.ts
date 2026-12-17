import type { GISSessionUser } from "./GISSessionContext";
import { appPath } from "../lib/app-path.ts";

export class SessionCheckError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("Shared session check failed");
    this.status = status;
  }
}

async function check(path: string, signal: AbortSignal, init?: RequestInit): Promise<Response> {
  const response = await fetch(appPath(path), { ...init, credentials: "same-origin", cache: "no-store", signal });
  if (!response.ok) throw new SessionCheckError(response.status);
  return response;
}

async function readProfile(signal: AbortSignal): Promise<GISSessionUser> {
  const profileData = (await (await check("/dss-auth/gis/me", signal)).json())?.data;
  const profile = profileData?.user;
  let identityResponse: Response;
  try {
    identityResponse = await check("/api/auth/me", signal);
  } catch (error) {
    // DSS has just accepted this cookie. A GIS-side 401 is an identity/configuration
    // mismatch, so refreshing the same DSS cookie would only create a redirect loop.
    if (error instanceof SessionCheckError && error.status === 401) throw new SessionCheckError(502);
    throw error;
  }
  const identity = await identityResponse.json();
  if (typeof profile?.email !== "string" || typeof identity?.user_id !== "string"
    || identity.user_id !== profileData.userId || typeof identity?.role !== "string"
    || profile?.role !== identity.role) throw new Error("Invalid shared profile");
  return {
    user_id: identity.user_id,
    email: profile.email,
    name: typeof profile.name === "string" ? profile.name : "",
    role: identity.role,
    isAdmin: identity.role === "admin",
  };
}

export async function establishSession(signal: AbortSignal): Promise<GISSessionUser> {
  try {
    return await readProfile(signal);
  } catch (error) {
    if (!(error instanceof SessionCheckError) || error.status !== 401) throw error;
  }
  await check("/dss-auth/refresh", signal);
  return readProfile(signal);
}

export async function validateDraftHandoff(state: string, signal: AbortSignal): Promise<void> {
  await check("/dss-auth/gis/handoff", signal, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state }),
  });
}
