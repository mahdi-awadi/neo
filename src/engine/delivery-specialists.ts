import type { PortfolioKind } from "./workspace-portfolio-types";

const specialties = {
  product: ["investigate", "feature"],
  architecture: ["investigate", "feature", "contract"],
  frontend: ["ui", "feature", "bug"],
  backend: ["feature", "bug", "chore", "contract"],
  database: ["feature", "bug", "chore", "migration"],
  integrations: ["feature", "bug", "chore", "contract"],
  qa: ["investigate"],
  review: ["investigate"],
  documentation: ["docs"],
} as const satisfies Record<string, readonly PortfolioKind[]>;
export type DeliverySpecialist = keyof typeof specialties;
export const DELIVERY_SPECIALISTS = Object.keys(specialties) as DeliverySpecialist[];

const automatic: Record<PortfolioKind, DeliverySpecialist> = {
  feature: "backend", bug: "backend", chore: "backend", docs: "documentation",
  ui: "frontend", migration: "database", contract: "integrations", investigate: "product",
};

export function deliverySpecialistFor(kind: PortfolioKind): DeliverySpecialist {
  return automatic[kind];
}

export function deliverySpecialistsFor(kind: PortfolioKind): DeliverySpecialist[] {
  return DELIVERY_SPECIALISTS.filter(role => (specialties[role] as readonly PortfolioKind[]).includes(kind));
}
