# Vendor risk & compliance

Vendor risk management requires structured profiles, screening results, questionnaire responses, and assessments. Neotoma computes their current state from observations and exposes field provenance for review.

## Entity examples

- `vendor`
- `assessment`
- `screening`
- `questionnaire`

## Key question

> "What had we recorded about this vendor by the time we approved them?"

## Data sources

- Vendor questionnaire submissions (SAQ, SIG, CAIQ)
- Third-party screening services (sanctions lists, adverse media)
- Internal risk assessment reports
- Contract and SLA documents
- Audit findings and remediation records
- Email correspondence with vendor contacts

## Activation skills

| Skill | Role |
|-------|------|
| `remember-email` | Captures vendor communications and approval chains |

## External tools

- Sanctions/PEP screening APIs (Dow Jones, Refinitiv World-Check)
- GRC platforms (ServiceNow GRC, OneTrust)
- Document management systems for questionnaire intake
