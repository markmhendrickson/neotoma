# Financial operations & reconciliation

Financial operations require traceable records of transactions, reconciliations, and invoices. Neotoma computes current entity state from observations and exposes provenance to source documents for current values.

## Entity examples

- `transaction`
- `reconciliation`
- `ledger`
- `invoice`

## Key question

> "Had this liability been recorded in our books by the audit date?"

## Data sources

- Bank statements and transaction feeds (OFX, MT940, ISO 20022)
- Invoice and billing system records
- ERP general ledger exports
- Payment processor reports (Stripe, Wise, PayPal)
- Reconciliation logs and exception reports
- Audit working papers

## Activation skills

| Skill | Role |
|-------|------|
| `remember-finances` | Captures and versions financial transactions and reconciliation state |

## External tools

- Banking APIs (Plaid, Tink, Open Banking)
- Payment processor APIs (Stripe, Wise)
- ERP system APIs (NetSuite, QuickBooks, Xero)
- Accounting platform integrations
