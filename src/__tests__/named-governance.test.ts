import { installedView, successor, responseFor } from './helpers/named';
import * as ecc from '@bitcoin-js/tiny-secp256k1-asmjs';
import { create_named_governance_script, review_named_governance_publication, review_named_recovery_publication } from '@ducat-unit/core/lib';
import { createHash } from 'node:crypto';
import { payments, Psbt, Transaction } from 'bitcoinjs-lib';
import { tapleafHash } from 'bitcoinjs-lib/src/payments/bip341';
import { Buffer } from 'buffer';

import { toXOnly } from '../accounts';
import { signingNode } from '../governance-signer';
import { DucatKeyNode } from '../bip32';
import { confirmNamedGovernanceReveal } from '../confirmations';
import { signNamedGovernanceReveal } from '../named-governance';

jest.mock('../governance-signer', () => ({ signingNode: jest.fn() }));
jest.mock('../confirmations', () => ({ confirmNamedGovernanceReveal: jest.fn(async () => undefined) }));
jest.mock('../network-selection', () => ({ assertSelectedNetwork: jest.fn(async () => 'regtest') }));
jest.mock('../network-profiles', () => ({
  getEffectiveNetworkProfile: jest.fn(async () => ({
    validator_base_url: 'http://localhost:8083', expected_validator_chain_network: 'regtest',
  })),
}));

const origin = 'http://frontend:3000';
const actor = DucatKeyNode.fromPrivateKey(Buffer.alloc(32, 37), Buffer.alloc(32));
const funding = DucatKeyNode.fromPrivateKey(Buffer.alloc(32, 47), Buffer.alloc(32));
const signer = toXOnly(actor.publicKey).toString('hex');
const domain = '20'.repeat(20);
const publication = '31'.repeat(32);
const target = '32'.repeat(32);
const fee = 220;
const hash = (body: Buffer) => createHash('sha256').update(body).digest('hex');

function view() {
  return {
    ...installedView(domain, publication),
    targets: {
      [target]: { atxid: target, deadline: 104, notice: 6, at: [101, 1], voting: 4,
        media: 'application/json', body_hex: proposal.toString('hex'), immediate: false, threshold: 2,
        configured_seats: 3, kind: 'proposal', state: 'open', votes: [] },
    },
  };
}

function fixture(media: 'application/json' | 'application/cbor', body: Buffer, sighashType = 0x83) {
  const script = Buffer.from(create_named_governance_script(signer, domain, media, body), 'hex');
  const leaf = { output: script, version: 0xc0 };
  const carrier = payments.p2tr({ internalPubkey: toXOnly(actor.publicKey),
    scriptTree: leaf, redeem: { output: script, redeemVersion: 0xc0 } });
  const wallet = payments.p2wpkh({ pubkey: funding.publicKey });
  const commit = new Transaction();
  commit.version = 2;
  commit.addInput(Buffer.alloc(32, 41), 1);
  commit.addOutput(carrier.output!, 1000);
  const psbt = new Psbt().setVersion(2);
  psbt.addInput({ hash: commit.getId(), index: 0, sequence: 0xffffffff, nonWitnessUtxo: commit.toBuffer(),
    witnessUtxo: { script: carrier.output!, value: 1000 }, sighashType,
    tapLeafScript: [{ leafVersion: 0xc0, script, controlBlock: carrier.witness!.at(-1)! }] });
  psbt.addOutput({ script: wallet.output!, value: 1000 - fee });
  const request = { media, bodyHex: body.toString('hex'), bodySha256: hash(body),
    domain, publication, amendment: null, signer, role: 'operational', fundingPubkey: funding.publicKey.toString('hex'),
    commitTxid: commit.getId(), psbt: psbt.toBase64(), expectedFeeSats: fee };
  let authority = '00'.repeat(32);
  try {
    authority = review_named_governance_publication({ ...request, network: 'regtest', media, body, body_sha256: hash(body) }, view()).authority;
  } catch { /* Refusal and recovery cases specify a separate review. */ }
  return { request: { ...request, authority }, script, leaf, carrier, wallet };
}

const proposal = Buffer.from(JSON.stringify({ c: publication, t: [[17, '18446744073709551615']] }));
const ballot = Buffer.from('a2616281825820' + target + '6179617301', 'hex');

describe('named governance reveal', () => {
  const originalFetch = global.fetch;
  const fetchView = jest.fn<Promise<Response>, Parameters<typeof fetch>>();

  function serve(...snapshots: ReturnType<typeof view>[]) {
    let heightReads = 0;
    fetchView.mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      const at = snapshots[Math.min(Math.floor(heightReads / 2), snapshots.length - 1)];
      if (path === '/api/height') heightReads++;
      return responseFor(path, at) ?? new Response(null, { status: 404 });
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchView;
    serve(view());
    jest.mocked(signingNode).mockResolvedValue(actor);
  });
  afterAll(() => { global.fetch = originalFetch; });

  it('signs the reviewed JSON proposal with the eligible key and returns postage to the separate funder', async () => {
    const { request, script, leaf, carrier, wallet } = fixture('application/json', proposal);
    const { psbt } = await signNamedGovernanceReveal(origin, 'regtest', request);
    const revealed = Psbt.fromBase64(psbt).finalizeAllInputs().extractTransaction();
    const [signature, witnessedScript, control] = revealed.ins[0].witness;
    expect(signature.length).toBe(65);
    expect(signature[64]).toBe(0x83);
    expect(witnessedScript).toEqual(script);
    expect(control).toEqual(carrier.witness!.at(-1)!);
    expect(revealed.outs[0].script).toEqual(wallet.output);
    const digest = revealed.hashForWitnessV1(0, [carrier.output!], [1000], 0x83, tapleafHash(leaf));
    expect(ecc.verifySchnorr(digest, toXOnly(actor.publicKey), signature.subarray(0, 64))).toBe(true);
    expect(ecc.verifySchnorr(digest, toXOnly(funding.publicKey), signature.subarray(0, 64))).toBe(false);
    expect(confirmNamedGovernanceReveal).toHaveBeenCalledWith(expect.objectContaining({
      media: 'application/json', fee, fundingPubkey: funding.publicKey.toString('hex'),
      review: expect.objectContaining({
        kind: 'proposal', seat: 1, rows: expect.arrayContaining([
          { label: 'unit_balance_min_base_units · 17', value: '2500 → 18446744073709551615' },
          { label: 'Sponsor choice', value: 'Yes (sequence 0)' },
          { label: 'Activation rule', value: expect.stringContaining('6 full blocks of notice') },
        ]),
      }),
    }));
    expect(fetchView).toHaveBeenCalledTimes(8);
  });

  it('reviews the anchored target, sequence and activation rule of a CBOR ballot', async () => {
    await signNamedGovernanceReveal(origin, 'regtest', fixture('application/cbor', ballot).request);
    expect(confirmNamedGovernanceReveal).toHaveBeenCalledWith(expect.objectContaining({
      media: 'application/cbor',
      review: expect.objectContaining({ kind: 'ballot', rows: expect.arrayContaining([
        { label: 'Ballot sequence', value: '1' }, { label: 'Yes · target', value: target },
        { label: 'Activation rule', value: expect.stringContaining('2 yes votes') },
      ]) }),
    }));
  });

  it('signs a voted successor under the outgoing credential and requires the configured-seat threshold', async () => {
    const publicKey = (value: number) => toXOnly(DucatKeyNode.fromPrivateKey(Buffer.alloc(32, value), Buffer.alloc(32)).publicKey)
      .toString('hex');
    const contract = successor(domain, publication);
    const { request } = fixture('application/json', Buffer.from(JSON.stringify(contract)));
    await expect(signNamedGovernanceReveal(origin, 'regtest', request)).resolves.toMatchObject({ psbt: expect.any(String) });
    expect(confirmNamedGovernanceReveal).toHaveBeenCalledWith(expect.objectContaining({
      review: expect.objectContaining({ kind: 'voted-successor', seat: 1, rows: expect.arrayContaining([
        { label: 'Parent publication', value: publication },
        { label: 'Incoming Admin 21 key', value: publicKey(51) },
        { label: 'Activation rule', value: expect.stringMatching(/^All 3 configured seats/) },
      ]) }),
    }));
  });

  it('refuses edited bytes, the wrong sighash and a changed funding return before prompting', async () => {
    const { request } = fixture('application/json', proposal);
    await expect(signNamedGovernanceReveal(origin, 'regtest', { ...request, bodySha256: 'aa'.repeat(32) }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(signNamedGovernanceReveal(origin, 'regtest', fixture('application/json', proposal, 1).request))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(signNamedGovernanceReveal(origin, 'regtest', { ...request, fundingPubkey: actor.publicKey.toString('hex') }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(confirmNamedGovernanceReveal).not.toHaveBeenCalled();
  });

  it('refuses a revoked credential, a closed target and a target changed during approval', async () => {
    const { request } = fixture('application/cbor', ballot);
    const revoked = view();
    revoked.members[1].active = false;
    serve(revoked);
    await expect(signNamedGovernanceReveal(origin, 'regtest', request)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    const closed = view();
    closed.targets[target].state = 'ratified';
    serve(closed);
    await expect(signNamedGovernanceReveal(origin, 'regtest', request)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(confirmNamedGovernanceReveal).not.toHaveBeenCalled();
    serve(view(), closed);
    await expect(signNamedGovernanceReveal(origin, 'regtest', request)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(confirmNamedGovernanceReveal).toHaveBeenCalledTimes(1);
  });

  it('withholds the reveal when the validator has stopped at an unsupported activation', async () => {
    const stopped = { ...view(), status: 'upgrade_required' };
    serve(stopped);
    await expect(signNamedGovernanceReveal(origin, 'regtest', fixture('application/json', proposal).request))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(confirmNamedGovernanceReveal).not.toHaveBeenCalled();
  });

  it('rechecks the outgoing head and accepts a later tip with the same review', async () => {
    const { request } = fixture('application/cbor', ballot);
    const changed = view();
    changed.processed = { height: 102, hash: '4b'.repeat(32) };
    serve(view(), changed);
    await expect(signNamedGovernanceReveal(origin, 'regtest', request)).resolves.toMatchObject({ psbt: expect.any(String) });
    await expect(signNamedGovernanceReveal(origin, 'regtest', { ...request, publication: target }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(confirmNamedGovernanceReveal).toHaveBeenCalledTimes(1);
  });

  it('signs an explicit recovery for a previous cutoff without a live outgoing quorum', async () => {
    const installed = view();
    for (const member of Object.values(installed.members)) member.active = false;
    installed.publication = target;
    installed.lineage = [installed.lineage[0], { publication: target, version: 1, amendments: [] }];
    serve(installed);
    const contract = { ...successor(domain, target), version: 1 };
    const recovery = fixture('application/json', Buffer.from(JSON.stringify({ ...contract, recovery: true })));
    const body = Buffer.from(recovery.request.bodyHex, 'hex');
    const authority = review_named_recovery_publication({ domain, media: 'application/json', body, signer,
      body_sha256: hash(body), network: 'regtest', publication: target, amendment: null },
      await responseFor('/api/proto/named-governance', installed)!.json(),
      await responseFor('/api/proto/named-governance/retained/' + target + '/null', installed)!.json()).authority;
    const request = { ...recovery.request, publication: target, authority };
    await expect(signNamedGovernanceReveal(origin, 'regtest', request)).rejects.toThrow('not eligible');
    await expect(signNamedGovernanceReveal(origin, 'regtest', { ...request, amendment: publication }, true))
      .rejects.toThrow('Wrong reconstructed cutoff');
    await expect(signNamedGovernanceReveal(origin, 'regtest', { ...fixture('application/json', Buffer.from(JSON.stringify(contract))).request,
      publication: target }, true)).rejects.toThrow('Expected a recovery successor');
    expect(confirmNamedGovernanceReveal).not.toHaveBeenCalled();
    const { psbt } = await signNamedGovernanceReveal(origin, 'regtest', request, true);
    const witnessed = Psbt.fromBase64(psbt).finalizeAllInputs().extractTransaction();
    expect(witnessed.ins[0].witness[1]).toEqual(recovery.script);
    expect(witnessed.ins[0].witness[0].at(-1)).toBe(0x83);
    expect(confirmNamedGovernanceReveal).toHaveBeenCalledWith(expect.objectContaining({
      signer, review: expect.objectContaining({ kind: 'recovery-successor', publication: target, amendment: null,
        rows: expect.arrayContaining([{ label: 'Route', value: 'Explicit Validator selection' }]) }) }));
    expect(jest.mocked(confirmNamedGovernanceReveal).mock.calls[0][0].review).not.toHaveProperty('seat');
  });
});
