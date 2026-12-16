---
'@stacks/bitcoin-staking': minor
---

Add a `hashPublicKey` option to `buildUnlockScript`, `buildLockAddress` and `buildRegisterMetadata`. With it, the lock script commits to a hash of the staker's public key (P2PKH form), and the key is only revealed when the BTC is spent. `finalizeReclaim` supports both forms.
