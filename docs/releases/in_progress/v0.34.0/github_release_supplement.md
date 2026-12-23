Neotoma 0.34.0

This release collects the changes made since 0.33.0. Most make Neotoma clearer about what it holds and stricter about what it refuses. The larger new piece, read-only sign-in limited to chosen record types, is in the code but switched off, so nothing changes for anyone until a later release turns it on.

New, switched off by default
- Read-only sign-in limited to chosen record types: the design, the stored grants, operator issue and revoke of a grant, and the first read paths (records, observations, search, schemas, identity). Disabled unless an operator turns it on, and not yet usable end to end.

Clearer about what Neotoma holds
- Agents and the Inspector now see whether the database is a local file, a remote database or in memory, instead of always seeing "local file". Local callers still see the file path; remote callers do not.
- Every Inspector page shows which server it is talking to. Private instances ask search engines not to index them, and signed-out visitors get guidance.
- The health check now fails when the store cannot write, not only when it cannot answer.
- Guides and API descriptions state history and correction behaviour by the way a record was written, and drop promises the code does not keep.

Safer stores and fewer silent failures
- A refused store leaves no half-created record behind. Two new records in one batch that would collide are refused, and the dry run says so.
- When a store refuses some or all of its relationships, the answer now says so instead of reporting plain success.
- Storing the same file bytes again restores a stored file whose bytes went missing. The command line resends the bytes when the server refuses a file path.
- A merge of two records can now be undone: the inverse is recorded and can be applied.
- People and contacts keep title-like parts of web addresses when matching identities.
- Schema patterns accept repeated groups that begin with a separator.
- Signed requests are checked more tightly, including timestamp, nonce, method and path with replay checks, and sign-in return addresses must match the documented callback paths.

Setup, publishing and docs
- Setup guides show starter prompts after connecting, with a test that keeps them in step.
- Publishing to npm now tries trusted publishing first and keeps the token as a fallback.
- Install guidance pins the published version; site builds use the npm latest version; instruction files point at files that exist; hosted instance configs are checked for a restart-policy drift.
- Documentation was reconciled on business-data scope and on the history and compliance pages.

## Security hardening

Security review: see security_review.md in this release folder.
