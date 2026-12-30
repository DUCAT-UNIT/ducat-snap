import { hexToBytes } from '@noble/hashes/utils';
import { homeEvmBalances as balances } from '../home-evm';
import { hex, type HomePin, verifyPin } from '../home-release';

const address = '0x1234567890123456789012345678901234567890';
const word = (n: bigint) => '0x' + n.toString(16).padStart(64, '0');
const symbol = (v: string) => word(32n) + word(BigInt(v.length)).slice(2) + Buffer.from(v).toString('hex').padEnd(64, '0');
const runtime = hex(hexToBytes('6080'));
const contract = (proxy: string, impl: string, n: number) => ({
  address: '0x' + proxy.repeat(20), implementation: '0x' + impl.repeat(20), runtime_hash: runtime,
  implementation_hash: runtime, creation_hash: word(BigInt(n)), creation_block: n,
});
const pin: HomePin = {
  network: 'regtest', instance: 'local', chain: 1337, revision: 1, digest: word(42n),
  genesis: '0x0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
  deployment: '0x2fa4fe3ea18a1beceddf70ea9df48d21698eb3722e25f5f046b078dde60f4888',
  rune: '100:2', rpc: 'http://127.0.0.1:18545',
  token: contract('51', '61', 12), controller: contract('53', '63', 15),
  usdc: { address: '0x' + '55'.repeat(20), runtime_hash: runtime },
};
const account = jest.fn(async ({ method }: { method: string }): Promise<unknown> => {
  if (method === 'eth_accounts') return [address];
  if (method === 'eth_chainId') return '0x539';
  throw Error('Unexpected prompt');
});
beforeEach(() => {
  account.mockClear();
  Object.assign(globalThis, { ethereum: { request: account } });
  process.env.DUCAT_SNAP_ARTIFACT_POLICY = 'development';
  process.env.DUCAT_SNAP_BRIDGE_PIN = JSON.stringify(pin);
});
afterEach(() => {
  delete process.env.DUCAT_SNAP_BRIDGE_PIN;
  process.env.DUCAT_SNAP_ARTIFACT_POLICY = 'production';
  Reflect.deleteProperty(globalThis, 'ethereum');
});

function rpc(overrides: Record<string, unknown> = {}, errors: string[] = []) {
  const results: Record<string, unknown> = {
    chain: '0x539', eth: '0x28ed1f17b39f000', block: { number: '0x21', hash: word(33n) },
    wunit: word(100n), usdc: word(1000000n),
    'wunit-symbol': symbol('wUNIT'), 'usdc-symbol': symbol('USDC'),
    'wunit-decimals': word(2n), 'usdc-decimals': word(6n), 'usdc-code': '0x6080',
    token: word(BigInt(pin.token.address)), controller: word(BigInt(pin.controller.address)),
    'asset-creation': { number: '0xc', hash: word(12n) }, 'authority-creation': { number: '0xf', hash: word(15n) },
    'asset-slot': word(BigInt(pin.token.implementation)), 'authority-slot': word(BigInt(pin.controller.implementation)),
    'asset-chain': word(1337n), 'authority-chain': word(1337n), 'asset-code': '0x6080',
    'authority-code': '0x6080', 'asset-proxy': '0x6080', 'authority-proxy': '0x6080', ...overrides,
  };
  return jest.fn(async (_url: unknown, init?: RequestInit) => Response.json(
    JSON.parse(String(init?.body)).map((request: { id: string }) => ({
      jsonrpc: '2.0', id: request.id,
      ...(errors.includes(request.id) ? { error: { code: -32000 } } : { result: results[request.id] }),
    })).reverse(),
  ));
}

test('reads both scales from the reviewed network at a fixed tip without wallet prompts', async () => {
  const fetchRpc = rpc();
  expect(await balances('regtest', address, fetchRpc)).toEqual({
    ethWei: BigInt('0x28ed1f17b39f000').toString(), wunit: '100', usdc: '1000000', wunitConfigured: true, usdcConfigured: true,
  });
  expect(account.mock.calls.map(([v]) => v.method)).toEqual(['eth_accounts', 'eth_chainId', 'eth_accounts', 'eth_chainId']);
  expect(fetchRpc.mock.calls[1][0]).toBe(pin.rpc);
  expect(fetchRpc.mock.calls[1][1]).toMatchObject({ cache: 'no-store', redirect: 'error', credentials: 'omit' });
  const requests = JSON.parse(String(fetchRpc.mock.calls[1][1]?.body));
  expect(requests.find((r: any) => r.id === 'eth').params).toEqual([address, '0x21']);
  expect(requests.find((r: any) => r.id === 'wunit').params).toEqual([
    { to: pin.token.address, data: '0x70a08231' + address.slice(2).padStart(64, '0') }, '0x21',
  ]);
  expect(requests.every((r: any) => ['eth_chainId', 'eth_call', 'eth_getBalance', 'eth_getBlockByNumber',
    'eth_getCode', 'eth_getStorageAt'].includes(r.method))).toBe(true);
});

test('does not query without a connected address or on an unconfigured local network', async () => {
  const fetchRpc = rpc();
  await balances('regtest', null, fetchRpc);
  await balances('regtest', 'invalid', fetchRpc);
  delete process.env.DUCAT_SNAP_BRIDGE_PIN;
  await balances('regtest', address, fetchRpc);
  expect(fetchRpc).not.toHaveBeenCalled();
  const eth = rpc({ chain: '0xaa36a7' });
  expect(await balances('mutinynet', address, eth)).toMatchObject({ wunitConfigured: false, wunit: null, usdc: null });
  expect(eth.mock.calls[0][1]?.body).not.toContain('eth_call');
});

test('a locked wallet, wrong chain or changed account withholds reads', async () => {
  const fetchRpc = rpc();
  account.mockResolvedValueOnce([address]).mockResolvedValueOnce('0x1');
  expect((await balances('regtest', address, fetchRpc)).ethWei).toBeNull();
  expect(fetchRpc).not.toHaveBeenCalled();
  account.mockResolvedValueOnce([address]).mockResolvedValueOnce('0x539').mockResolvedValueOnce([]);
  expect((await balances('regtest', address, fetchRpc)).wunit).toBeNull();
  expect((await balances('regtest', address, rpc({ chain: '0x1' }))).ethWei).toBeNull();
});

test.each([
  ['wunit-decimals', word(6n)], ['wunit-symbol', symbol('UNIT')], ['asset-slot', word(20n)], ['asset-code', '0x6000'],
  ['asset-proxy', '0x6081'], ['asset-creation', {}], ['controller', word(1n)], ['token', word(1n)],
  ['authority-code', '0x6100'], ['authority-chain', word(1n)], ['wunit', '0x'],
])('rejects wrong %s while preserving independent USDC', async (key, value) => {
  expect(await balances('regtest', address, rpc({ [String(key)]: value }))).toMatchObject({ wunit: null, usdc: '1000000' });
});

test('never reuses a cached result and distinguishes a zero from an unavailable asset', async () => {
  expect((await balances('regtest', address, rpc())).wunit).toBe('100');
  const value = await balances('regtest', address, rpc({ eth: '0x0', wunit: word(0n), 'usdc-decimals': word(2n) }));
  expect(value).toMatchObject({ ethWei: '0', wunit: '0', usdc: null });
  expect((await balances('regtest', address, rpc({}, ['wunit']))).wunit).toBeNull();
  expect((await balances('regtest', address, rpc({ 'usdc-code': '0x' }))).usdc).toBeNull();
  expect((await balances('regtest', address, async () => { throw Error('offline'); })).ethWei).toBeNull();
});

test('rejects reorgs, duplicate ids and partial replies', async () => {
  const fetchRpc = rpc();
  fetchRpc.mockImplementationOnce(rpc({ block: { number: '0x21', hash: word(44n) } }));
  expect((await balances('regtest', address, fetchRpc)).ethWei).toBeNull();
  const item = { jsonrpc: '2.0', id: 'chain', result: '0x539' };
  for (const rows of [[item], [item, item]]) {
    expect((await balances('regtest', address, async () => Response.json(rows))).wunit).toBeNull();
  }
});

test('uses independent Ethereum mainnet USDC and never configures mainnet wUNIT', async () => {
  const fetchRpc = rpc({ chain: '0x1' });
  expect(await balances('mainnet', address, fetchRpc)).toMatchObject({ wunit: null, usdc: '1000000', wunitConfigured: false, usdcConfigured: true });
  expect(fetchRpc.mock.calls[0][0]).toBe('https://ethereum-rpc.publicnode.com');
  const requests = JSON.parse(String(fetchRpc.mock.calls[0][1]?.body));
  expect(requests.find((r: any) => r.id === 'usdc').params[0].to).toBe('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
  expect(requests.some((r: any) => r.id === 'wunit')).toBe(false);
});

test('denies a dev pin in production and rejects a substituted genesis, rune, proxy or deployment', () => {
  expect(() => verifyPin(pin, false)).toThrow();
  for (const change of [{ genesis: word(42n) }, { rune: '101:2' }, { deployment: word(43n) },
    { token: { ...pin.token, address } }, { rpc: 'http://127.0.0.1:8089' }]) {
    expect(() => verifyPin({ ...pin, ...change }, true)).toThrow();
  }
});
