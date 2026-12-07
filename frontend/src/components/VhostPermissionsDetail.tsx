import type { ConfiguredVhostCap, PermissionPage, VhostPermissionDetail } from "../types/topology";
import { GrantCount, Pattern, PermissionPageControls } from "./PermissionsReportParts";

const capStatus: Record<ConfiguredVhostCap["status"], string> = {
  capped: "Capped",
  blocked: "Blocked",
  unlimited: "Unlimited",
  cleared: "Cleared",
  unset: "Unset",
  unavailable: "Unavailable",
};

function Cap({ label, cap }: { label: string; cap: ConfiguredVhostCap }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{cap.value === null ? capStatus[cap.status] : `${capStatus[cap.status]} (${cap.value})`}</dd>
    </div>
  );
}

function GrantPageControls({ page, pending, onPage }: {
  page: PermissionPage<unknown> | null;
  pending: boolean;
  onPage: (offset: number) => void;
}) {
  if (!page || page.total <= page.limit) return <p><GrantCount count={page?.total ?? null} /></p>;
  const status = pending ? "Loading grants…" : `Grants ${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`;
  return <PermissionPageControls page={page} status={status} pending={pending} onPage={onPage} />;
}

function GrantPrincipal({ name, pending, onOpen }: {
  name: string;
  pending: boolean;
  onOpen: VhostDetailProps["onOpenPrincipal"];
}) {
  return (
    <div>
      <dt>Principal</dt>
      <dd><button type="button" className="text-button principal-grant-link" disabled={pending}
        onClick={(event) => onOpen(name, event.currentTarget)}>
        {name || "Empty principal name"}
      </button></dd>
    </div>
  );
}

interface VhostDetailProps {
  detail: VhostPermissionDetail;
  pending: boolean;
  onOpenPrincipal: (name: string, opener: HTMLButtonElement) => void;
  onPermissionPage: (offset: number) => void;
  onTopicPermissionPage: (offset: number) => void;
}

export function VhostPermissionsDetail({
  detail, pending, onOpenPrincipal, onPermissionPage, onTopicPermissionPage,
}: VhostDetailProps) {
  const { permissions, topicPermissions } = detail;

  return (
    <>
      <h3>{detail.name || "Empty vhost name"}</h3>
      <section aria-label="Configured caps">
        <h4>Configured caps</h4>
        <dl className="principal-capture-evidence">
          <Cap label="Maximum queues" cap={detail.maxQueues} />
          <Cap label="Maximum connections" cap={detail.maxConnections} />
        </dl>
      </section>
      <section aria-label="Ordinary permissions">
        <h4>Ordinary permissions</h4>
        <GrantPageControls page={permissions} pending={pending} onPage={onPermissionPage} />
        {permissions && permissions.items.map(({ principal, grant }, index) => (
          <dl className="principal-patterns" key={permissions.offset + index}>
            <GrantPrincipal name={principal} pending={pending} onOpen={onOpenPrincipal} />
            <Pattern label="Configure" pattern={grant.configure} />
            <Pattern label="Write" pattern={grant.write} />
            <Pattern label="Read" pattern={grant.read} />
          </dl>
        ))}
      </section>
      <section aria-label="Topic permissions">
        <h4>Topic permissions</h4>
        <GrantPageControls page={topicPermissions} pending={pending} onPage={onTopicPermissionPage} />
        {topicPermissions && topicPermissions.items.map(({ principal, grant }, index) => (
          <dl className="principal-patterns" key={topicPermissions.offset + index}>
            <GrantPrincipal name={principal} pending={pending} onOpen={onOpenPrincipal} />
            <div><dt>Exchange</dt><dd><code>{grant.exchange || "(default exchange)"}</code></dd></div>
            <Pattern label="Write" pattern={grant.write} />
            <Pattern label="Read" pattern={grant.read} />
          </dl>
        ))}
      </section>
    </>
  );
}
