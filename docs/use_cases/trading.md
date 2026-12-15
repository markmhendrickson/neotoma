# Autonomous trading agents

Multi-agent trading systems produce decisions, recommendations, risk evaluations, and portfolio snapshots. Neotoma stores these as structured entities with provenance, allowing operators to inspect current recorded context and its sources.

## Entity examples

- `trade_decision`
- `pass_decision`
- `strategy`
- `analysis`
- `risk_state`
- `portfolio_snapshot`

## Key question

> "Why did the agent pass on this trade, and what did each analyst recommend when it did?"

## Data sources

- Agent decision logs and reasoning traces
- Market data feeds as recorded by decision time
- Strategy configuration and parameter snapshots
- Risk model outputs and limit evaluations
- Analyst agent recommendations and confidence scores
- Portfolio position snapshots and P&L state

## Activation skills

| Skill | Role |
|-------|------|
| `ensure-neotoma` | Ordinary storage and retrieval need no skill: covered directly by the live MCP tool instructions |

## External tools

- None specific — uses Neotoma MCP directly for trading decision provenance (integrates with market data and execution management systems)
