---
"@stacks/transactions": patch
---

Fix tuple serialization to sort keys by byte order, matching Clarity. Tuples with e.g. mixed-case keys previously produced transactions that were rejected with `SignatureValidation`.
