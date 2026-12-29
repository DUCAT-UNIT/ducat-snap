import { Buffer } from 'buffer';

import { DucatKeyNode } from '../bip32';
import type { SelectedAccountKeySet } from '../key-overrides';
import { WalletInventoryService } from '../wallet-inventory';
import { deriveAccountSetFromBaseNodes } from './helpers/accounts';

const UNIT_ASSET_ID = '123:45';

function node(byte: number) {
  return DucatKeyNode.fromPrivateKey(Buffer.alloc(32, byte), Buffer.alloc(32, byte + 10));
}

function account(): SelectedAccountKeySet {
  return {
    ...deriveAccountSetFromBaseNodes('mutinynet', node(1), node(2)),
    id: 'derived:signet:0',
    source: 'derived',
    network: 'mutinynet',
  };
}

function protoLatest() {
  const term = (key: number, value: unknown) => ({ group: 63, key, value: [value] });
  return {
    proto_terms: [
      term(241, 0.1), term(242, 1.5), term(243, '11'.repeat(32)), term(244, 546),
      term(245, 0.01), term(246, 1.1), term(247, UNIT_ASSET_ID), term(248, 1),
      term(249, 1.5), term(250, 10_000),
    ],
  };
}

function response(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function fixture(now: () => number, page?: (url: URL, script: string) => Response) {
  const active = account();
  const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/proto/latest')) return response(protoLatest());
    if (url.includes('/address/') && url.endsWith('/utxo')) {
      return response([{ txid: 'a'.repeat(64), vout: 1, value: 25_000 }]);
    }
    if (url.includes('/api/address/')) {
      if (page) return page(new URL(url), active.runesOutputScript.toString('hex'));
      return response({ data: [
        {
          asset_id: UNIT_ASSET_ID,
          asset_balance: '900719925474099312345',
          asset_reserve: '0',
          coin_id: `${'b'.repeat(64)}:0`,
          coin_script: active.runesOutputScript.toString('hex'),
          coin_value: 546,
        },
        {
          asset_id: UNIT_ASSET_ID,
          asset_balance: '7',
          asset_reserve: '8',
          coin_id: `${'c'.repeat(64)}:2`,
          coin_script: active.runesOutputScript.toString('hex'),
          coin_value: 546,
        },
      ] });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as jest.MockedFunction<typeof fetch>;
  const service = new WalletInventoryService({
    fetchImpl,
    now,
    resolveAccount: async () => active,
    resolveProfile: async () => ({
      id: 'mutinynet',
      label: 'Signet',
      bitcoin_network: 'signet',
      expected_validator_chain_network: 'mutiny',
      validator_base_url: 'https://validator.example',
      esplora_base_url: 'https://esplora.example',
    }),
    verifyEndpoint: async () => undefined,
  });
  return { active, fetchImpl, service };
}

describe('WalletInventoryService', () => {
  const unitRow = (script: string, txid: string, balance: number, reserve: number) => ({
    coin_id: `${txid.repeat(64)}:0`, coin_script: script, coin_value: 546,
    asset_id: UNIT_ASSET_ID, asset_balance: balance, asset_reserve: reserve,
  });

  it('finds the pure reserve on a short second page and preserves the exact active and reserved totals', async () => {
    const cursor = 'opaque+value/=?&x=2';
    const urls: URL[] = [];
    const { service } = fixture(() => 1_000, (url, script) => {
      urls.push(url);
      return url.searchParams.has('cursor')
        ? response({ data: [unitRow(script, 'c', 1236, 0), unitRow(script, 'd', 0, 99_982_247_500_000)], has_more: false, next_cursor: null })
        : response({ data: [unitRow(script, 'b', 19935, 0)], has_more: true, next_cursor: cursor });
    });
    const inventory = await service.get('mutinynet');
    expect(urls.map(url => url.searchParams.get('cursor'))).toEqual([null, cursor]);
    expect(urls.every(url => url.searchParams.get('page_size') === '100' && !url.searchParams.has('x'))).toBe(true);
    expect(inventory.balances).toMatchObject({ unitActive: '21171', unitReserved: '99982247500000' });
    expect(inventory.unitUtxos[2]).toMatchObject({ coinId: 'd'.repeat(64) + ':0', classification: 'reserved', activeAmount: '0', reservedAmount: '99982247500000' });
  });

  it.each([
    { has_more: true, next_cursor: null },
    { has_more: true, next_cursor: 'again' },
    { has_more: false, next_cursor: 'unexpected' },
    { has_more: 'false', next_cursor: null },
    {},
  ])('rejects missing, inconsistent or looping pagination without caching a partial snapshot (%j)', async next => {
    let starts = 0;
    const { service } = fixture(() => 1_000, url => {
      if (url.searchParams.has('cursor')) return response({ data: [], ...next });
      starts += 1;
      return response({ data: [], has_more: true, next_cursor: 'again' });
    });
    await expect(service.get('mutinynet')).rejects.toMatchObject({ code: 'WALLET_DATA_MISMATCH' });
    await expect(service.get('mutinynet')).rejects.toMatchObject({ code: 'WALLET_DATA_MISMATCH' });
    expect(starts).toBe(2);
  });

  it('rejects duplicate outpoints across pages', async () => {
    const { service } = fixture(() => 1_000, (url, script) => {
      const more = !url.searchParams.has('cursor');
      return response({ data: [unitRow(script, 'b', 0, 100)], has_more: more, next_cursor: more ? 'page2' : null });
    });
    await expect(service.get('mutinynet')).rejects.toThrow(/duplicate output/u);
  });

  it('discards partial inventory if a subsequent page fails', async () => {
    const { service } = fixture(() => 1_000, (url, script) => url.searchParams.has('cursor')
      ? new Response('', { status: 503 })
      : response({ data: [unitRow(script, 'b', 0, 100)], has_more: true, next_cursor: 'page2' }));
    await expect(service.get('mutinynet')).rejects.toMatchObject({ code: 'WALLET_DATA_UNAVAILABLE' });
  });

  it('bounds empty pages even with distinct continuation cursors', async () => {
    let page = 0;
    const { service } = fixture(() => 1_000, () => response({ data: [], has_more: true, next_cursor: String(++page) }));
    await expect(service.get('mutinynet')).rejects.toThrow(/page limit/u);
    expect(page).toBe(100);
  });

  it('bounds inventory rows cumulatively', async () => {
    const { service } = fixture(() => 1_000, () => response({ data: Array(5001).fill({}), has_more: true, next_cursor: 'next' }));
    await expect(service.get('mutinynet')).rejects.toThrow(/row limit/u);
  });

  it('returns the exact singular wallet snapshot and preserves decimal UNIT totals', async () => {
    const { active, service } = fixture(() => 1_000);
    const inventory = await service.get('mutinynet');
    expect(inventory).toEqual({
      network: 'mutinynet',
      observedAt: 1_000,
      expiresAt: 31_000,
      assetId: UNIT_ASSET_ID,
      account: active.record,
      balances: {
        btcSats: '25000',
        btcUtxos: 1,
        unitActive: '900719925474099312345',
        unitReserved: '0',
        unitMixedActive: '7',
        unitMixedReserved: '8',
      },
      btcUtxos: [{
        txid: 'a'.repeat(64), vout: 1, valueSats: 25_000,
        scriptPubKey: active.satsOutputScript.toString('hex'),
      }],
      unitUtxos: expect.arrayContaining([
        expect.objectContaining({ classification: 'active', activeAmount: '900719925474099312345' }),
        expect.objectContaining({ classification: 'mixed', activeAmount: '7', reservedAmount: '8' }),
      ]),
    });
    expect(JSON.stringify(inventory)).not.toMatch(/accountId|source|endpoint|private/iu);
  });

  it('deduplicates concurrent refreshes, caches for 30 seconds, and never serves expired data', async () => {
    let time = 1_000;
    const { fetchImpl, service } = fixture(() => time);
    const [first, parallel] = await Promise.all([service.get('mutinynet'), service.get('mutinynet')]);
    expect(first).toBe(parallel);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    time = 30_999;
    expect(await service.get('mutinynet')).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    time = 31_000;
    expect(await service.get('mutinynet')).not.toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('invalidates a network snapshot explicitly', async () => {
    const { fetchImpl, service } = fixture(() => 1_000);
    await service.get('mutinynet');
    service.invalidate('mutinynet');
    await service.get('mutinynet');
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('sanitizes endpoint failures', async () => {
    const active = account();
    const service = new WalletInventoryService({
      fetchImpl: jest.fn(async () => { throw new Error('secret https://bad.example/token'); }) as unknown as typeof fetch,
      resolveAccount: async () => active,
      resolveProfile: async () => ({
        id: 'mutinynet', label: 'Signet', bitcoin_network: 'signet', expected_validator_chain_network: 'mutiny', validator_base_url: 'https://bad.example', esplora_base_url: 'https://bad.example',
      }),
      verifyEndpoint: async () => { throw new Error('secret https://bad.example/token'); },
    });
    await expect(service.get('mutinynet')).rejects.toMatchObject({
      code: 'WALLET_DATA_UNAVAILABLE',
      message: 'Wallet data is temporarily unavailable.',
    });
    await expect(service.get('mutinynet')).rejects.not.toThrow(/bad\.example|secret|token/iu);
  });
});
