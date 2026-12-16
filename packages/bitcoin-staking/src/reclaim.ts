import * as btc from '@scure/btc-signer';
// `signECDSA` is only exported from the `utils` subpath, not the package root.
import { hash160, signECDSA } from '@scure/btc-signer/utils.js';
import { concatBytes, equals, hexToBytes, intToBigInt, privateKeyToBytes } from '@stacks/common';
import type { IntegerType, PrivateKey } from '@stacks/common';
import type { StacksNetwork, StacksNetworkName } from '@stacks/network';
import { btcNetworkFrom } from './network';
import { computeRegisterPreimage, scriptToWshOutput } from './script';
import type { Utxo } from './types';

/**
 * Spend a P2WSH bond lockup back out.
 *
 * Two paths through the lockup script (mirror of `pox-5.construct-lockup-script`):
 * - `'locktime'`   — the normal CLTV exit (`OP_IF` branch), single-sig (staker),
 *   spendable once burn height >= the lock's unlock height.
 * - `'early-exit'` — the cosigned early exit (`OP_ELSE` branch), a 2-of-2 between
 *   the staker and the bond's early-exit cosigner.
 */
export type ReclaimPath = 'locktime' | 'early-exit';

const SIGHASH_ALL = 1;
/** Conservative dust limit (the 546-sat P2PKH bound covers all output types). */
const DUST_LIMIT_SATS = 546n;
/** Empty witness item — selects the `OP_ELSE` (early-exit) branch. */
const ELSE_SELECTOR = new Uint8Array(0);
/** Truthy witness item — selects the `OP_IF` (CLTV) branch. */
const IF_SELECTOR = new Uint8Array([0x01]);
/** The reclaim tx is a custom-script spend; let btc-signer carry it unvalidated. */
const TX_OPTS = {
  allowUnknownOutputs: true,
  disableScriptCheck: true,
  allowUnknownInputs: true,
} as const;

/** @internal Accept a buffer as raw bytes or hex (the package's inline convention). */
function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string' ? hexToBytes(value) : value;
}

/** Ops in the fixed `buildLockScript` scaffold before the early-unlock subscript. */
const SCAFFOLD_PREFIX_LEN = 10;

/**
 * @internal Decode a lockup `witnessScript` by its scaffold rather than by
 * scanning for pushes, so each subscript's keys are attributed to the right party.
 *
 * Splits on the fixed `buildLockScript` layout: a 10-op prefix
 * (`OP_IF <height> OP_CLTV OP_ELSE OP_SIZE <32> OP_EQUALVERIFY OP_SHA256 <H>
 * OP_EQUALVERIFY`), then the early-unlock subscript, then `OP_ENDIF OP_VERIFY`,
 * then the staker's unlock subscript. Keys are read *within* each subscript —
 * cosigner keys from the early-unlock part, staker keys from the tail — so a
 * multi-key subscript is reported as such instead of shifting the assignment.
 * A P2PKH-form staker subscript carries no key; its 20-byte hash is returned as
 * `stakerPubHash`.
 *
 * Returns every key found per role; callers decide how many they support.
 *
 * @throws if the script is not a pox-5 lockup script.
 */
function decodeLockScript(script: Uint8Array): {
  stakerPubs: Uint8Array[];
  stakerPubHash?: Uint8Array;
  cosignerPubs: Uint8Array[];
  unlockHeight?: number;
} {
  const ops = btc.Script.decode(script);

  // Locate the scaffold's `OP_ENDIF OP_VERIFY` from the END: a subscript spliced
  // in with the shape heuristic disabled may contain conditionals of its own.
  const endifIdx = ops.reduce<number>(
    (found, op, i) => (op === 'ENDIF' && ops[i + 1] === 'VERIFY' ? i : found),
    -1
  );

  const shapeOk =
    endifIdx >= SCAFFOLD_PREFIX_LEN &&
    ops[0] === 'IF' &&
    ops[2] === 'CHECKLOCKTIMEVERIFY' &&
    ops[3] === 'ELSE' &&
    ops[4] === 'SIZE' &&
    ops[6] === 'EQUALVERIFY' &&
    ops[7] === 'SHA256' &&
    ops[8] instanceof Uint8Array &&
    (ops[8] as Uint8Array).length === 32 &&
    ops[9] === 'EQUALVERIFY';
  if (!shapeOk) {
    throw new Error(
      'reclaim: lockScript is not a pox-5 lockup script (expected the OP_IF/OP_ELSE … OP_ENDIF OP_VERIFY scaffold)'
    );
  }

  const keysIn = (slice: btc.ScriptType) =>
    slice.filter((op): op is Uint8Array => op instanceof Uint8Array && op.length === 33);

  const heightOp = ops[1];
  const unlockHeight =
    typeof heightOp === 'number'
      ? heightOp
      : heightOp instanceof Uint8Array
        ? Number(btc.ScriptNum().decode(heightOp))
        : undefined;

  const tail = ops.slice(endifIdx + 2);
  // The hashed staker subscript has the same shape as a P2PKH output script.
  const staker = tail.length === 5 ? btc.OutScript.decode(btc.Script.encode(tail)) : undefined;

  return {
    cosignerPubs: keysIn(ops.slice(SCAFFOLD_PREFIX_LEN, endifIdx)),
    stakerPubs: keysIn(tail),
    stakerPubHash: staker?.type === 'pkh' ? staker.hash : undefined,
    unlockHeight,
  };
}

/** Inputs to {@link buildReclaim}. */
export interface BuildReclaimOpts {
  /** Which spend path / witness shape to build. */
  path: ReclaimPath;
  /** The lockup UTXO to spend (esplora / mempool-shaped). */
  utxo: Utxo;
  network: StacksNetworkName | StacksNetwork;
  /**
   * The sweep output: where the reclaimed funds go and the fee to leave for
   * miners (`value - feeSats` is swept to `address`). The caller may still
   * mutate the returned tx's outputs before signing.
   */
  output: { address: string; feeSats: IntegerType };
  /**
   * The lockup `witnessScript` — the staker reuses `RegisterMetadata.lockScript`
   * verbatim; the CLTV unlock height is decoded from it. Rebuild it from its
   * pieces when the bytes aren't at hand:
   * ```ts
   * const lockScript = buildLockScript({
   *   stxAddress,
   *   unlockHeight,
   *   unlockBytes: buildUnlockScript(stakerBtcPublicKey),
   *   earlyUnlockBytes, // from fetchBond(...)
   * });
   * ```
   */
  lockScript: Uint8Array | string;
}

/**
 * Build the unsigned reclaim transaction (a `@scure/btc-signer` `Transaction`).
 *
 * Attaches one P2WSH input — with its `witnessUtxo` + `witnessScript` set, so the
 * tx is a complete PSBT that `toPSBT()` / `fromPSBT()` round-trip and that
 * {@link computeReclaimSighash} can read — and the sweep output from
 * `opts.output`. The caller may still adjust outputs / fee on the returned tx
 * **before signing** (the `SIGHASH_ALL` signature commits to them).
 *
 * - `path: 'early-exit'` -> `OP_ELSE` branch: `sequence = 0xffffffff`, `lockTime = 0`.
 * - `path: 'locktime'`   -> `OP_IF`/CLTV branch: `sequence = 0xfffffffe`,
 *   `lockTime = unlockHeight` (decoded from the `lockScript`).
 *
 * Sign with btc-signer (`tx.signIdx(privateKey, 0)`), or attach a detached
 * signature from an external signer via `tx.updateInput(0, { partialSig })`,
 * then {@link finalizeReclaim}.
 */
export function buildReclaim(opts: BuildReclaimOpts): btc.Transaction {
  const network = btcNetworkFrom(opts.network);
  const lockScript = toBytes(opts.lockScript);
  const { unlockHeight: scriptHeight } = decodeLockScript(lockScript);

  const amount = intToBigInt(opts.utxo.value);
  const { address } = opts.output;
  const feeSats = intToBigInt(opts.output.feeSats);

  if (feeSats < 0n) {
    throw new Error(`buildReclaim: feeSats (${feeSats}) must be non-negative`);
  }

  const outputScript = scriptToWshOutput(lockScript);
  if (opts.utxo.scriptPubKey && !equals(opts.utxo.scriptPubKey, outputScript)) {
    throw new Error(
      'buildReclaim: utxo.scriptPubKey does not match the lockScript — the signature would commit to the wrong output and every reclaim attempt would fail at relay'
    );
  }

  const sweepSats = amount - feeSats;
  if (sweepSats <= 0n) {
    throw new Error(`buildReclaim: fee (${feeSats}) >= utxo value (${amount})`);
  }
  if (sweepSats < DUST_LIMIT_SATS) {
    throw new Error(
      `buildReclaim: sweep of ${sweepSats} sats is below the ${DUST_LIMIT_SATS}-sat dust limit — nodes would not relay the tx`
    );
  }

  const earlyExit = opts.path === 'early-exit';
  if (!earlyExit && scriptHeight == null) {
    throw new Error(
      'buildReclaim: the locktime path needs a lockScript that encodes a CLTV unlock height'
    );
  }
  const lockTime = earlyExit ? 0 : scriptHeight;

  const tx = new btc.Transaction({ ...TX_OPTS, lockTime });
  tx.addInput({
    txid: opts.utxo.txid,
    index: opts.utxo.vout,
    sequence: earlyExit ? 0xffffffff : 0xfffffffe,
    witnessUtxo: { script: outputScript, amount },
    witnessScript: lockScript,
  });
  tx.addOutputAddress(address, sweepSats, network);
  return tx;
}

/**
 * Compute the input-0 BIP-143 sighash for a reclaim tx.
 *
 * For an in-process key, prefer `tx.signIdx(privateKey, 0)` — btc-signer derives
 * this digest itself. This helper is for signers that sign a bare digest (an HSM
 * or KMS cosigner, an MPC service) and for passing the early-exit sighash between
 * the two parties out-of-band. Hardware and browser wallets do NOT sign a bare
 * digest: give them `tx.toPSBT()`, which {@link buildReclaim} makes complete.
 *
 * Reads the `witnessScript` + input amount off the tx (set by {@link buildReclaim}
 * and preserved through PSBT round-trips); pass `opts` to re-supply them for a tx
 * parsed from raw hex, which carries neither. Recompute after any output/fee
 * change — the signature commits to the outputs.
 */
export function computeReclaimSighash(
  tx: btc.Transaction,
  opts?: { witnessScript?: Uint8Array | string; amountSats?: IntegerType }
): Uint8Array {
  const input = tx.getInput(0);
  const witnessScript =
    opts?.witnessScript != null ? toBytes(opts.witnessScript) : input.witnessScript;
  const amount =
    opts?.amountSats != null ? intToBigInt(opts.amountSats) : input.witnessUtxo?.amount;
  if (!witnessScript || amount == null) {
    throw new Error(
      'computeReclaimSighash: need witnessScript + amount (pass `opts` for a raw-hex tx)'
    );
  }
  return tx.preimageWitnessV0(0, witnessScript, SIGHASH_ALL, amount);
}

/**
 * @internal
 * Sign a reclaim sighash with a software key: DER signature + trailing
 * `SIGHASH_ALL` byte, for a PSBT `partialSig`.
 *
 * Not needed in application code — `tx.signIdx(privateKey, 0)` does the same job
 * and produces byte-identical bytes (`lowR` defaults to `false` here to match
 * btc-signer's own default). Kept as the software stand-in for a detached signer
 * in tests.
 */
export function signReclaim(
  sighash: Uint8Array,
  privateKey: PrivateKey,
  opts?: { lowR?: boolean }
): Uint8Array {
  const priv = privateKeyToBytes(privateKey).slice(0, 32);
  return concatBytes(signECDSA(sighash, priv, opts?.lowR ?? false), new Uint8Array([SIGHASH_ALL]));
}

/** Arguments to {@link finalizeReclaim}, discriminated on the spend path. */
export type FinalizeReclaimOpts =
  | {
      path: 'early-exit';
      tx: btc.Transaction;
      /** Staker principal — rebuilds the 32-byte preimage the `OP_ELSE` branch reveals. */
      stxAddress: string;
    }
  | { path: 'locktime'; tx: btc.Transaction };

/**
 * Assemble the custom IF/ELSE witness from the signatures already on the tx and
 * return the broadcastable transaction.
 *
 * Reads the `partialSig`(s) off input 0 (left there by `tx.signIdx` or a manual
 * `updateInput({ partialSig })`), matching public keys against the lockup script
 * to tell the staker from the cosigner. btc-signer's own finalizer can't build
 * this script (it doesn't know the branch, preimage, or selector), so we splice
 * the witness directly. Broadcasting is left to the caller.
 *
 * - `early-exit`: `[ stakerSig, cosignerSig, preimage, <empty>, witnessScript ]`
 * - `locktime`:   `[ stakerSig, 0x01, witnessScript ]`
 *
 * For a P2PKH-form staker subscript (`buildUnlockScript` with `hashPublicKey`)
 * the staker's public key follows its signature:
 * `[ stakerSig, stakerPub, … ]`.
 */
export function finalizeReclaim(opts: FinalizeReclaimOpts): { txHex: string; txid: string } {
  const { tx } = opts;
  const witnessScript = tx.getInput(0).witnessScript;
  if (!witnessScript) throw new Error('finalizeReclaim: input 0 has no witnessScript');

  tx.updateInput(0, { finalScriptWitness: reclaimWitness(opts, witnessScript) }, true);
  if (!tx.isFinal) throw new Error('finalizeReclaim: witness injection failed (tx not final)');
  return { txHex: tx.hex, txid: tx.id };
}

/**
 * @internal Assemble the branch-specific witness stack (bottom->top) from the
 * `partialSig`(s) on input 0, matching pubkeys against the lockup script to tell
 * the staker from the cosigner.
 */
function reclaimWitness(opts: FinalizeReclaimOpts, witnessScript: Uint8Array): Uint8Array[] {
  const sigs = opts.tx.getInput(0).partialSig ?? [];
  const { stakerPubs, stakerPubHash, cosignerPubs } = decodeLockScript(witnessScript);

  // Multi-key subscripts are legal bond templates (pox-5 treats these bytes as
  // opaque) that this witness assembly does not cover.
  if (!stakerPubHash && stakerPubs.length !== 1) {
    throw new Error(
      `finalizeReclaim: expected exactly one staker public key in the lockup script, found ${stakerPubs.length} — multi-key subscripts are not supported`
    );
  }
  const sigFor = (pub: Uint8Array) => sigs.find(([p]) => equals(p, pub))?.[1];

  const stakerEntry = stakerPubHash
    ? sigs.find(([pub]) => equals(hash160(pub), stakerPubHash))
    : sigs.find(([pub]) => equals(pub, stakerPubs[0]));
  if (!stakerEntry) throw new Error('finalizeReclaim: missing staker signature (partialSig)');

  const [stakerPub, stakerSig] = stakerEntry;
  const stakerItems = stakerPubHash ? [stakerSig, stakerPub] : [stakerSig];

  // CLTV branch: [ stakerSig, 0x01 (-> OP_IF), witnessScript ]
  if (opts.path === 'locktime') return [...stakerItems, IF_SELECTOR, witnessScript];

  // Early-exit branch: [ stakerSig, cosignerSig, preimage, <empty> (-> OP_ELSE), witnessScript ]
  if (cosignerPubs.length !== 1) {
    throw new Error(
      `finalizeReclaim: expected exactly one cosigner public key in the lockup script, found ${cosignerPubs.length} — multi-key subscripts are not supported`
    );
  }
  const cosignerSig = sigFor(cosignerPubs[0]);
  if (!cosignerSig) throw new Error('finalizeReclaim: missing cosigner signature (partialSig)');
  const preimage = computeRegisterPreimage(opts.stxAddress);
  return [...stakerItems, cosignerSig, preimage, ELSE_SELECTOR, witnessScript];
}
