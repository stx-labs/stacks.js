import * as btc from '@scure/btc-signer';
import { hash160 } from '@scure/btc-signer/utils.js';
import { bytesToHex, hexToBytes } from '@stacks/common';

// Assumptions this package makes about `@scure/btc-signer`.

const PUBKEY = hexToBytes('0316e35d38b52d4886e40065e4952a49535ce914e02294be58e252d1998f129b19');
const BY_HAND = btc.Script.encode(['DUP', 'HASH160', hash160(PUBKEY), 'EQUALVERIFY', 'CHECKSIG']);

describe('@scure/btc-signer P2PKH', () => {
  it('p2pkh and OutScript pkh both give the hand-written opcodes', () => {
    expect(bytesToHex(btc.p2pkh(PUBKEY).script)).toBe(bytesToHex(BY_HAND));
    expect(bytesToHex(btc.OutScript.encode({ type: 'pkh', hash: hash160(PUBKEY) }))).toBe(
      bytesToHex(BY_HAND)
    );
  });

  it('p2pkh script does not depend on the network', () => {
    expect(bytesToHex(btc.p2pkh(PUBKEY, btc.TEST_NETWORK).script)).toBe(bytesToHex(BY_HAND));
  });

  it('p2pkh rejects a key that is not a secp256k1 point', () => {
    expect(() => btc.p2pkh(hexToBytes(`02${'ff'.repeat(32)}`))).toThrow();
  });

  it('OutScript.decode reads only the exact P2PKH form as pkh', () => {
    expect(btc.OutScript.decode(BY_HAND)).toEqual({ type: 'pkh', hash: hash160(PUBKEY) });
    expect(btc.OutScript.decode(btc.Script.encode([PUBKEY, 'CHECKSIG'])).type).toBe('pk');
    const extraOp = btc.Script.encode([...btc.Script.decode(BY_HAND), 'DROP']);
    expect(btc.OutScript.decode(extraOp).type).toBe('unknown');
  });

  it('OutScript.decode throws on a P2PKH shape with a hash that is not 20 bytes', () => {
    const shortHash = btc.Script.encode([
      'DUP',
      'HASH160',
      new Uint8Array(19),
      'EQUALVERIFY',
      'CHECKSIG',
    ]);
    expect(() => btc.OutScript.decode(shortHash)).toThrow('wrong hash');
  });

  it('OutScript.decode throws on some scripts that are not a known template', () => {
    const custom = btc.Script.encode([PUBKEY, 'CHECKSIG', 1, 'NUMEQUAL']);
    expect(() => btc.OutScript.decode(custom)).toThrow('tr_ms');
  });
});
