import type { PermissionCommand, PermissionExample } from "../types/permissionOperations";

export interface PermissionExampleDraft {
  operation: PermissionCommand;
  vhost: string;
  exchange: string;
  queue: string;
  key: string | null;
}

export const initialPermissionExample: PermissionExampleDraft = {
  operation: "basic.publish", vhost: "/", exchange: "", queue: "", key: null,
};

export function permissionExample(principal: string, draft: PermissionExampleDraft): PermissionExample {
  const { operation, vhost, exchange, queue, key: routingKey } = draft;
  switch (operation) {
    case "basic.publish": return { operation, principal, vhost, exchange, routingKey };
    case "basic.consume": return { operation, principal, vhost, queue };
    case "queue.bind": return { operation, principal, vhost, queue, exchange, routingKey };
  }
}
