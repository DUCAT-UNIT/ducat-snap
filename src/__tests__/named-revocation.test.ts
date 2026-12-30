import { installedView, responseFor, signedMember } from './helpers/named';
import { named_registration_digest } from '@ducat-unit/core/lib';
import * as ecc from '@bitcoin-js/tiny-secp256k1-asmjs';
import { named_governance_revocation_script, review_named_governance_revocation } from '@ducat-unit/core/lib';
import { crypto, payments, Psbt, script, Transaction } from 'bitcoinjs-lib';
import { Buffer } from 'buffer';

import { DucatKeyNode } from '../bip32';
import { getActiveAccountKeySet } from '../key-overrides';
import { signNamedRevocation, getNamedRevocation } from '../named-revocation';
import { bitcoinNetwork } from '../networks';
import { createPsbtVerificationContext } from '../psbt-verification';
import { deriveAccountSetFromBaseNodes } from './helpers/accounts';

jest.mock('../key-overrides', () => ({ getActiveAccountKeySet: jest.fn() }));
jest.mock('../network-selection', () => ({ assertSelectedNetwork: jest.fn(async () => 'regtest') }));
jest.mock('../network-profiles', () => ({
  getEffectiveNetworkProfile: jest.fn(async () => ({ validator_base_url: 'http://validator-ts:8083', esplora_base_url: 'http://bitcoin-test', expected_validator_chain_network: 'regtest' })),
}));
jest.mock('../psbt-verification', () => ({
  createPsbtVerificationContext: jest.fn(async () => ({ verify: jest.fn(async () => undefined) })),
}));
jest.mock('../wallet-inventory', () => ({ invalidateWalletInventory: jest.fn() }));

const origin = 'http://frontend:3000';
const domain = '2d'.repeat(20);
const reference = 'd0c7bd0b-184a-4059-98a3-96f6d45f4f44';
const secret = Buffer.alloc(32, 111);
const revHash = crypto.hash160(secret).toString('hex');
const base = DucatKeyNode.fromPrivateKey(Buffer.alloc(32, 36), Buffer.alloc(32, 12));
const wallet = { ...deriveAccountSetFromBaseNodes('regtest', base, base), id: 'fixture', source: 'derived' as const };
const fetchView = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
const dialog = jest.fn<Promise<unknown>, [{ method: string, params: { type: string, content: unknown } }]>();

function observation() {
  const o = installedView(domain, '40'.repeat(32));
  const prior = o.members[1];
  o.historical.push({ ...prior, active: false });
  o.members[1] = signedMember(domain, 1, 80, 'admin', revHash, named_registration_digest(domain, prior), 2);
  return o;
}

function review() {
  const tx = new Psbt({ network: bitcoinNetwork('regtest') }).setVersion(2);
  tx.addInput({ hash: '41'.repeat(32), index: 1, sequence: 0xffffffff, witnessUtxo: { script: wallet.satsOutputScript, value: 2000 } });
  tx.addOutput({ script: Buffer.from(named_governance_revocation_script(domain, new Uint8Array(32)), 'hex'), value: 0 });
  tx.addOutput({ script: wallet.satsOutputScript, value: 1800 });
  const { authority } = review_named_governance_revocation({ network: 'regtest', domain, rev_hash: revHash }, observation());
  return { reference, domain, revHash, authority, fundingPubkey: wallet.record.sats.pubkey, expectedFeeSats: 200, templatePsbt: tx.toBase64() };
}

describe('standalone named revocation', () => {
  const originalFetch = global.fetch;
  let releases: Transaction[], saved: Record<string, unknown>, visible: boolean;
  let snapshot: ReturnType<typeof observation>;
  const host = async (request: Parameters<typeof dialog>[0]) => {
    if (request.method === 'snap_manageState') return structuredClone(saved);
    if (request.method === 'snap_setState') {
      const { key, value } = request.params as unknown as { key: string; value: unknown };
      saved[key] = structuredClone(value);
      return undefined;
    }
    return dialog(request);
  };
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchView;
    saved = { selectedNetwork: 'regtest', recentActions: [] };
    snapshot = observation();
    releases = [];
    visible = true;
    Object.assign(global, { snap: { request: host } });
    fetchView.mockImplementation(async (url, init) => {
      const { pathname } = new URL(String(url));
      if (init?.method === 'POST') {
        if (String(url) !== 'http://bitcoin-test/tx' || init.redirect !== 'error') throw Error('Unexpected endpoint');
        releases.push(Transaction.fromHex(String(init.body)));
        throw Error('Lost release response');
      }
      if (pathname.endsWith('/status')) return visible ? Response.json({ confirmed: false }) : new Response(null, { status: 404 });
      return responseFor(pathname, snapshot) ?? new Response(null, { status: 404 });
    });
    dialog.mockImplementation(async ({ params }) => params.type === 'prompt' ? secret.toString('hex') : true);
    jest.mocked(getActiveAccountKeySet).mockResolvedValue(wallet);
  });
  afterAll(() => { global.fetch = originalFetch; });

  it('obtains the secret inside Snap and binds the mark, all outputs and the reviewed fee to the funding signature', async () => {
    const request = review();
    const status = await signNamedRevocation(origin, 'regtest', request);
    expect(releases.length).toBe(1);
    const [tx] = releases;
    expect(status).toEqual({ reference, state: 'seen', txid: tx.getId(), wtxid: Buffer.from(tx.getHash(true)).reverse().toString('hex') });
    expect(JSON.stringify([status, saved]).includes(secret.toString('hex'))).toBe(false);
    expect(await getNamedRevocation(origin, 'regtest', reference)).toEqual(status);
    expect(await signNamedRevocation(origin, 'regtest', request)).toEqual(status);
    expect(await signNamedRevocation(origin, 'regtest', request, true)).toEqual(status);
    expect(releases.length).toBe(1);
    expect(tx.outs).toEqual([{ script: Buffer.from(named_governance_revocation_script(domain, secret), 'hex'), value: 0 },
      { script: wallet.satsOutputScript, value: 1800 }]);
    const [signed, key] = tx.ins[0].witness;
    const { signature, hashType } = script.signature.decode(signed);
    expect(hashType).toBe(Transaction.SIGHASH_ALL);
    const scriptCode = payments.p2pkh({ pubkey: key }).output!;
    expect(ecc.verify(tx.hashForWitnessV0(0, scriptCode, 2000, hashType), key, signature)).toBe(true);
    expect(createPsbtVerificationContext).toHaveBeenCalledTimes(3);
    expect(createPsbtVerificationContext).toHaveBeenCalledWith('regtest');
    expect(dialog.mock.calls.map(([{ params }]) => params.type)).toEqual(['prompt', 'confirmation', 'confirmation']);
    const screens = JSON.stringify(dialog.mock.calls);
    expect(screens).toContain('Broadcast makes it public permanently');
    expect(screens).not.toContain('oracle 4 · credential 1');
    expect(screens).toContain('admin 1 · credential 2');
    expect(screens).not.toContain(secret.toString('hex'));
  });

  it('rejects different funding, fees and an unreviewed secret', async () => {
    const request = review();
    await expect(signNamedRevocation(origin, 'regtest', { ...request, fundingPubkey: '02' + '22'.repeat(32) }))
      .rejects.toMatchObject({ code: 'UNMANAGED_ADDRESS' });
    await expect(signNamedRevocation(origin, 'regtest', { ...request, expectedFeeSats: request.expectedFeeSats + 1 }))
      .rejects.toThrow('miner fee differs');
    expect(dialog).not.toHaveBeenCalled();
    dialog.mockResolvedValueOnce('88'.repeat(32));
    await expect(signNamedRevocation(origin, 'regtest', request)).rejects.toThrow('does not match the reviewed');
    expect(dialog.mock.calls.map(([{ params }]) => params.type)).toEqual(['prompt']);
  });

  it('cancels before signing when the operator cancels or a matching credential changes', async () => {
    const request = review();
    dialog.mockResolvedValueOnce(null);
    await expect(signNamedRevocation(origin, 'regtest', request)).rejects.toMatchObject({ code: 'USER_REJECTED' });
    dialog.mockResolvedValueOnce(secret.toString('hex')).mockResolvedValueOnce(false);
    await expect(signNamedRevocation(origin, 'regtest', request)).rejects.toMatchObject({ code: 'USER_REJECTED' });
    dialog.mockImplementationOnce(async () => { snapshot.revision = '2.0'; return secret.toString('hex'); });
    await expect(signNamedRevocation(origin, 'regtest', request)).rejects.toThrow('changed after review');
    expect(releases.length).toBe(0);
  });

  it('discards on release cancellation, interruption or stale funding with no external disclosures', async () => {
    for (const cause of ['cancel', 'interrupted', 'suspended', 'funding']) {
      snapshot = observation();
      dialog.mockResolvedValueOnce(secret.toString('hex')).mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        if (cause === 'interrupted') throw Error('interrupted');
        if (cause === 'suspended') snapshot.members[1].active = false;
        if (cause === 'funding') jest.mocked(createPsbtVerificationContext).mockRejectedValueOnce(Error('already spent'));
        return cause !== 'cancel';
      });
      await expect(signNamedRevocation(origin, 'regtest', review())).rejects.toThrow();
      expect(releases.length).toBe(0);
      expect(await getNamedRevocation(origin, 'regtest', reference)).toEqual({ reference, state: 'no_release' });
      expect(saved).not.toHaveProperty('revocationReleases');
      expect(JSON.stringify(fetchView.mock.calls).includes(secret.toString('hex'))).toBe(false);
    }
  });

  it('after a lost response only permits a reconciled, separately approved identical retry', async () => {
    const request = review();
    visible = false;
    const status = await signNamedRevocation(origin, 'regtest', request);
    expect(status.state).toBe('missing');
    saved = JSON.parse(JSON.stringify(saved));
    expect(await getNamedRevocation(origin, 'regtest', reference)).toEqual(status);
    expect(await signNamedRevocation(origin, 'regtest', request)).toEqual(status);
    await expect(signNamedRevocation(origin, 'regtest', { ...request, expectedFeeSats: 201 }, true)).rejects.toThrow('different transaction');
    expect(releases.length).toBe(1);
    expect(await signNamedRevocation(origin, 'regtest', request, true)).toEqual(status);
    expect(releases.length).toBe(2);
    expect(releases[0].toHex() === releases[1].toHex()).toBe(true);
    expect(dialog).toHaveBeenCalledTimes(6);
    expect(await getNamedRevocation('https://other.invalid', 'regtest', reference)).toEqual({ reference, state: 'no_release' });
  });

  it('serializes competing release requests by origin, network and operation', async () => {
    const request = review();
    const results = await Promise.allSettled([signNamedRevocation(origin, 'regtest', request), signNamedRevocation(origin, 'regtest', request)]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(releases.length).toBe(1);
  });
});
