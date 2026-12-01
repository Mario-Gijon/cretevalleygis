import { createContext, useContext } from "react";

export type GISSessionUser = {
  user_id: string;
  email: string;
  name: string;
  role: string;
  isAdmin: boolean;
};

type GISSessionContextValue = {
  user: GISSessionUser;
  dssReturnUrl: string;
  draftHandoff: string | null;
  draftId: string | null;
  logout: () => Promise<void>;
};

export const GISSessionContext = createContext<GISSessionContextValue | null>(null);

export function useGISSession(): GISSessionContextValue {
  const value = useContext(GISSessionContext);
  if (!value) throw new Error("GISSessionContext is missing.");
  return value;
}
