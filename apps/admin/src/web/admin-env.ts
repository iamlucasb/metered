import type { Session } from "../auth";
import type { GatewayKeys } from "../billing/readiness";

/** What the admin's middleware leaves on each request. */
export type AdminEnv = {
  Variables: {
    session: Session | null;
    token: string | undefined;
    /** The gateway's keys, read for a page's sidebar; null if unreadable. */
    gatewayKeys: GatewayKeys | undefined;
  };
};
