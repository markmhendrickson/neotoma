# Next-generation CRM

AI-native CRM systems need consistent current state for contacts, interactions, and deals across agents. Neotoma computes entity state from observations and exposes provenance for current relationship values.

## Entity examples

- `contact`
- `deal`
- `account`
- `engagement`

## Key question

> "Who should I loop in on the Meridian renewal?"

## Data sources

- Email threads and calendar events
- Meeting notes and call transcripts
- LinkedIn and social interactions
- CRM activity logs (Salesforce, HubSpot)
- Slack/Teams messages with prospects
- Contract and proposal documents

## Activation skills

| Skill | Role |
|-------|------|
| `remember-email` | Captures relationship signals from email correspondence |
| `remember-contacts` | Maintains versioned contact profiles and relationship graphs |

## External tools

- Gmail / Outlook MCP for email ingestion
- Google Calendar / Outlook Calendar MCP for meeting context
- LinkedIn API for social engagement signals
- Salesforce / HubSpot APIs for existing CRM sync
