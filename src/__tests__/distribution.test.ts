import { assertJSXElement } from '@metamask/snaps-sdk/jsx';
import { Buffer } from 'buffer';
import { accountPublicSetFromRecord, p2trAccount, p2wpkhAccount } from '../accounts';
import * as policy from '../artifact-policy';
import { confirmPsbt } from '../confirmations';
import { preparePsbtForSigning } from '../psbt';
import { PsbtVerificationContext } from '../psbt-verification';
import type { WalletInventoryResponse } from '../types';
// Unsigned ReserveService.create_issue PSBTs from disposable regtest cases
// with 1,000 base units, 400 per output and a separate 5,000-sat fee input.
import vectors from './fixtures/admin-distribution.json';

const source = 'ab'.repeat(32);
const fee = 'cd'.repeat(32);
const block = '45'.repeat(32);
const profile = {
  id: 'regtest' as const, label: 'Regtest', bitcoin_network: 'regtest' as const,
  expected_validator_chain_network: 'regtest', validator_base_url: 'http://validator.invalid', esplora_base_url: 'http://esplora.invalid',
};

const previousPolicy = process.env.DUCAT_SNAP_ARTIFACT_POLICY;
beforeEach(() => {
  process.env.DUCAT_SNAP_ARTIFACT_POLICY = 'development';
  const production = policy.artifactPolicy();
  jest.spyOn(policy, 'artifactPolicy').mockReturnValue({ ...production, policy: 'development' });
});
afterEach(() => {
  if (previousPolicy === undefined) delete process.env.DUCAT_SNAP_ARTIFACT_POLICY;
  else process.env.DUCAT_SNAP_ARTIFACT_POLICY = previousPolicy;
  jest.restoreAllMocks();
});

function prepare(index = 0, edit?: (psbt: string) => string) {
  const vector = vectors[index];
  const sats = p2wpkhAccount('regtest', Buffer.from(vector.funding, 'hex'));
  const runes = p2trAccount('regtest', Buffer.from(vector.admin, 'hex'));
  const vault = p2trAccount('regtest', Buffer.from(vectors[1 - index].admin, 'hex'));
  const account = { sats, runes, vault, authCandidates: [] };
  const keys = accountPublicSetFromRecord('regtest', account);
  const { psbt, summary } = preparePsbtForSigning(edit ? edit(vector.psbt) : vector.psbt, 'regtest', keys,
    { [runes.address]: [0], [sats.address]: [1] });
  expect(vector.signInputs).toEqual({ [runes.address]: [0], [sats.address]: [1] });
  const inventory: WalletInventoryResponse = {
    network: 'regtest', observedAt: Date.now(), expiresAt: Date.now() + 30_000, account, assetId: '5:1',
    balances: { btcSats: '5000', btcUtxos: 1, unitActive: '0', unitReserved: '1000', unitMixedActive: '0', unitMixedReserved: '0' },
    btcUtxos: [{ txid: fee, vout: 0, valueSats: 5000, scriptPubKey: sats.output.toString('hex') }],
    unitUtxos: [{
      txid: source, vout: 0, coinId: source + ':0', coinValueSats: 546, scriptPubKey: runes.output.toString('hex'),
      assetId: '5:1', activeAmount: '0', reservedAmount: '1000', classification: 'reserved',
    }],
  };
  const pin = vector.publication;
  const paths: Record<string, unknown> = {
    '/publication': { ...pin },
    ['/block-height/' + pin.anchor_height]: block,
    ['/block/' + block + '/txid/' + pin.anchor_index]: pin.anchor_txid,
    ['/tx/' + pin.anchor_txid + '/hex']: vector.transaction,
    '/api/height': { scanned_height: 10, scanned_hash: block, synced: true, remote_height: 10 },
    '/blocks/tip/height': '10', '/blocks/tip/hash': block, '/block-height/8': block,
    '/api/proto/latest': { ...vector.profile, proto_terms: vector.profile.proto_terms.map(term =>
      term.key === 243 ? { ...term, value: ['79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'] } : term) },
  };
  const asset = { asset_id: '5:1', coin_id: source + ':0', coin_script: runes.output.toString('hex'),
    coin_value: 546, asset_balance: 0, asset_reserve: 1000 };
  for (const [id, output, value] of [[fee, sats, 5000], [source, runes, 546]] as const) {
    paths['/tx/' + id] = { txid: id, status: { confirmed: true, block_height: 8, block_hash: block },
      vout: [{ scriptpubkey: output.output.toString('hex'), value }] };
    paths['/tx/' + id + '/outspend/0'] = { spent: false };
    paths['/api/coin/' + id + ':0'] = { assets: id === fee ? [] : [asset], commits: [], vault: null };
  }
  const fetchImpl: typeof fetch = async url => {
    if (new URL(String(url)).pathname === '/publication') expect(String(url)).toBe('http://localhost:18086/publication');
    const data = paths[decodeURIComponent(new URL(String(url)).pathname)];
    if (data === undefined) return new Response('unexpected', { status: 500 });
    return typeof data === 'string' ? new Response(data) : Response.json(data);
  };
  const verify = () => new PsbtVerificationContext('regtest', { inventory, profile, fetchImpl }).verify(psbt, summary);
  return { summary, verify, paths, inventory, asset, vector };
}

it.each([0, 1])('shows all Admin-built allocations and exact change from fixture %i', async index => {
  const { verify, vector, summary } = prepare(index);
  await verify();
  expect(summary.distribution).toEqual({
    assetId: '5:1', source: source + ':0', distributed: index ? '8.00' : '4.00',
    allocations: Array.from({ length: index + 1 }, (_, i) => ({ output: i + 1, address: vector.destination, units: '4.00' })),
    reserveChange: index ? '2.00' : '6.00', btcChangeSats: index ? 3547 : 4136,
  });
  const request = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  (globalThis as unknown as { snap: unknown }).snap = { request };
  const review = { origin: 'http://localhost:3000', summary, context: { actionType: 'forged transfer' } };
  await confirmPsbt(review);
  const tree = request.mock.calls[0][0].params.content;
  assertJSXElement(tree);
  const text = JSON.stringify(tree);
  expect(text).not.toContain('forged transfer');
  for (const field of ['Distribute UNIT reserve', '5:1', source + ':0', vector.destination, '4.00 UNIT',
    index ? '8.00 UNIT' : '4.00 UNIT', index ? '2.00 UNIT' : '6.00 UNIT', index ? '3,547' : '4,136',
    index ? '361' : '318', 'Allocation to output #' + (index + 1)]) expect(text.includes(field)).toBe(true);
  await expect(confirmPsbt(review)).rejects.toMatchObject({ code: 'USER_REJECTED' });
});

it.each(['160100', '160001', '160080', '170000'])('rejects changed pointer or malformed edicts %s', async prefix => {
  const { verify } = prepare(0, base64 => Buffer.from(Buffer.from(base64, 'base64').toString('hex')
    .replace('6a5d08160000', '6a5d08' + prefix), 'hex').toString('base64'));
  await expect(verify()).rejects.toMatchObject({ code: 'WALLET_DATA_MISMATCH' });
});

it.each(['0000900301', '0000900303', '0000910302', '0100900302', '0000900300'])('rejects a modified second edict %s', async edit => {
  const { verify } = prepare(1, base64 => Buffer.from(Buffer.from(base64, 'base64').toString('hex')
    .replace('9003010000900302', '900301' + edit), 'hex').toString('base64'));
  await expect(verify()).rejects.toMatchObject({ code: 'WALLET_DATA_MISMATCH' });
});

it.each(['spent', 'missing', 'assets', 'units', 'tip', 'unknown', 'wrong network', 'vault', 'fee'])('rejects %s evidence', async kind => {
  const { verify, inventory, paths, asset, vector } = prepare();
  if (kind === 'spent') paths['/tx/' + source + '/outspend/0'] = { spent: true };
  if (kind === 'missing') delete paths['/api/coin/' + fee + ':0'];
  if (kind === 'assets') paths['/api/coin/' + fee + ':0'] = { assets: [asset], commits: [], vault: null };
  if (kind === 'units') asset.asset_reserve = 1100;
  if (kind === 'tip') paths['/blocks/tip/height'] = '11';
  if (kind === 'unknown') inventory.unitUtxos = [];
  if (kind === 'wrong network') paths['/api/proto/latest'] = { ...vector.profile, chain_network: 'mutiny' };
  if (kind === 'vault') paths['/api/coin/' + source + ':0'] = { assets: [asset], commits: [], vault: {} };
  if (kind === 'fee') inventory.btcUtxos = [];
  await expect(verify()).rejects.toMatchObject({ code: 'WALLET_DATA_MISMATCH' });
});


it.each(['missing', 'unlisted', 'stale', 'network', 'contract', 'digest', 'production', 'production-env'])(
  'denies the reserve owner on %s publication evidence', async kind => {
    const { paths, verify, vector } = prepare();
    const pin = paths['/publication'] as Record<string, unknown>;
    if (kind === 'missing') delete paths['/publication'];
    if (kind === 'stale') pin.anchor_index = 2;
    if (kind === 'network') pin.chain_network = 'mutiny';
    if (kind === 'contract') pin.anchor_txid = 'f'.repeat(64);
    if (kind === 'digest') pin.body_sha256 = '0'.repeat(64);
    if (kind === 'production') jest.restoreAllMocks();
    if (kind === 'production-env') process.env.DUCAT_SNAP_ARTIFACT_POLICY = 'production';
    if (kind === 'unlisted') {
      paths['/api/proto/latest'] = { ...vector.profile, proto_members: vector.profile.proto_members.filter(m => m.group !== 23) };
    }
    await expect(verify()).rejects.toMatchObject({ code: 'WALLET_DATA_MISMATCH' });
  });
