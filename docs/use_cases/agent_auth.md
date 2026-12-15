# Agent authorization & governance

Agent authorization requires provenance for policies, grants, and decisions. Neotoma stores these as structured entities and computes current state from observations, with field provenance available for review.

## Entity examples

- `auth_decision`
- `consent_grant`
- `delegation_chain`
- `policy_evaluation`
- `governance_vote`

## Key question

> "Was this agent authorized for this action at this time, and under which policy or governance decision?"

## Data sources

- Policy definition documents and version histories
- Consent grant records and revocation events
- Delegation chain configurations
- DAO governance proposals and vote results
- Agent action audit logs
- Identity and access management system events

## Activation skills

| Skill | Role |
|-------|------|
| `ensure-neotoma` | Ordinary storage and retrieval need no skill: covered directly by the live MCP tool instructions |

## External tools

- None specific — uses Neotoma MCP directly for policy state versioning and authorization provenance
