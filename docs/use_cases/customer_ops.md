# Support & CX operations

Support teams need to inspect routing decisions and escalation context. Neotoma stores tickets, handoffs, and rationale as structured entities, with provenance for current values.

## Entity examples

- `ticket`
- `routing_decision`
- `interaction`
- `escalation`

## Key question

> "Why was this ticket routed to billing instead of infrastructure?"

## Data sources

- Help desk ticket systems (Zendesk, Intercom, Freshdesk)
- Chat transcripts and email threads
- Routing rule configurations and model outputs
- Escalation policies and SLA definitions
- Customer satisfaction surveys and feedback
- Agent performance and queue metrics

## Activation skills

| Skill | Role |
|-------|------|
| `ensure-neotoma` | Ordinary storage and retrieval need no skill: covered directly by the live MCP tool instructions |

## External tools

- None specific — uses Neotoma MCP directly for support operations provenance (integrates with Zendesk, Intercom, or Freshdesk APIs)
