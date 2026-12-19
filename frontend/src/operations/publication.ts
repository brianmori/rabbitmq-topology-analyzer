import type { PublicationQueueStatus, PublicationResource, StructuralDestination } from "../types/publication";
import { routingResourceLabel } from "./routing";

export function publicationResourceLabel({ kind, name, vhost }: PublicationResource) {
  return routingResourceLabel({ kind, name: name ?? "(name withheld)", vhost: vhost ?? "(name withheld)" });
}

export const publicationStatus: Record<PublicationQueueStatus, string> = {
  reachable: "Reachable", unreachable: "Unreachable", undetermined: "Undetermined",
};

const structuralLabels = { established: "Established route", conditional: "Conditional route" };

export function structuralLabel(structural: StructuralDestination | null) {
  return structural ? structuralLabels[structural] : "No structural destination reported";
}
