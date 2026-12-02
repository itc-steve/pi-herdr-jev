import type { ManagedJob } from "./types.ts";
import type { Mailbox } from "./herd/mailbox.ts";

export type HerdState = {
  jobs: Record<string, ManagedJob>;
  order: string[];
  activeMonitors: Set<string>;
  mailboxes: Map<string, Mailbox>;
};

export function createHerdState(): HerdState {
  return {
    jobs: {},
    order: [],
    activeMonitors: new Set(),
    mailboxes: new Map(),
  };
}
