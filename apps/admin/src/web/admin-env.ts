import type { Session } from "../auth";

/** What the admin's middleware leaves on each request. */
export type AdminEnv = {
  Variables: {
    session: Session | null;
    token: string | undefined;
  };
};
