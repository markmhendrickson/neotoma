# Logistics & supply chain

Supply chains track changing constraints, routes, and inventory positions. Neotoma computes current structured state from observations, with provenance to the inputs used for operational review.

## Entity examples

- `shipment`
- `route_decision`
- `inventory_snapshot`
- `carrier_commitment`

## Key question

> "What constraints did the routing agent evaluate when it chose this carrier?"

## Data sources

- Transportation management system (TMS) records
- Carrier rate tables and commitment contracts
- Inventory management system snapshots
- Order management and fulfillment data
- Constraint configuration (delivery windows, weight limits, hazmat rules)
- Real-time tracking and exception events

## Activation skills

| Skill | Role |
|-------|------|
| `ensure-neotoma` | Ordinary storage and retrieval need no skill: covered directly by the live MCP tool instructions |

## External tools

- None specific — uses Neotoma MCP directly for logistics state versioning (integrates with TMS and WMS systems)
