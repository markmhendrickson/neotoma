# Contract lifecycle management

Contracts evolve through negotiations, amendments, and renewals. Neotoma stores clauses, obligations, and amendments as structured entities and computes current state from observations with provenance to source documents.

## Entity examples

- `contract`
- `clause`
- `amendment`
- `obligation`

## Key question

> "What terms had been recorded by signing? What changed in amendment 3?"

## Data sources

- Executed contract PDFs and Word documents
- Amendment and addendum documents
- Negotiation correspondence (email, redlines)
- Obligation tracking spreadsheets
- Renewal notices and termination letters
- Signature platform audit trails (DocuSign, Adobe Sign)

## Activation skills

| Skill | Role |
|-------|------|
| `ensure-neotoma` | Ordinary storage and retrieval need no skill: covered directly by the live MCP tool instructions |

## External tools

- DocuSign / Adobe Sign APIs for signature and audit trail data
- Document parsing services for clause extraction
- Gmail / Outlook MCP for negotiation correspondence
