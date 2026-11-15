import type { MemoryStatus } from "@strata/contracts";

const STATUS_LABEL: Record<MemoryStatus, string> = {
  active: "Active",
  candidate: "Candidate",
  superseded: "Superseded",
  archived: "Archived",
};

/** How a memory's project scope reads to a person: "*" is every project. */
export function projectLabel(project: string): string {
  return project === "*" ? "all projects" : project;
}

export function StatusChip({ status }: { status: MemoryStatus }) {
  return (
    <span className={`chip status-${status}`}>
      <span className={`dot ${status === "active" ? "" : "dot-hollow"}`} aria-hidden />
      {STATUS_LABEL[status]}
    </span>
  );
}

export function KindChip({ kind }: { kind: string }) {
  return <span className="chip capitalize">{kind}</span>;
}
