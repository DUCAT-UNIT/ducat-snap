/** Display only. An EVM read confers no Bitcoin signing authority. */
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { homeEthereumAddress } from './home-ethereum';
import { type Contract, hex, homePin, selector } from './home-release';
import type { DeploymentId } from './types';

// Standalone Ethereum balances outside a Bridge release. No default wUNIT.
const ethereumMainnet = {
  rpc: 'https://ethereum-rpc.publicnode.com', chain: 1,
  usdc: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
};
const sepolia = { rpc: 'https://ethereum-sepolia-rpc.publicnode.com', chain: 11155111, usdc: null };
const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

export type HomeEvmBalances = {
  ethWei: string | null;
  wunit: string | null;
  usdc: string | null;
  wunitConfigured: boolean;
  usdcConfigured: boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const uint = (v: unknown) => typeof v === 'string' && /^0x(0|[1-9a-f][\da-f]{0,63})$/iu.test(v) ? BigInt(v) : null;
const word = (v: unknown) => typeof v === 'string' && /^0x[\da-f]{64}$/iu.test(v) ? BigInt(v) : null;
const codeMatches = (v: unknown, hash: string) => typeof v === 'string' && /^0x(?:[\da-f]{2}){1,24576}$/iu.test(v) &&
  hex(hexToBytes(v.slice(2))) === hash;
const abiSymbol = (v: string) => '0x' + '20'.padStart(64, '0') + v.length.toString(16).padStart(64, '0') +
  bytesToHex(utf8ToBytes(v)).padEnd(64, '0');
const request = (id: string, method: string, ...params: unknown[]) => ({ jsonrpc: '2.0', id, method, params });

async function batch(fetchImpl: typeof fetch, rpc: string, requests: ReturnType<typeof request>[], signal: AbortSignal) {
  const response = await fetchImpl(rpc, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requests), signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
  });
  if (!response.ok || response.redirected) throw Error('Unavailable RPC');
  const body: unknown = await response.json();
  const pending = new Set(requests.map(v => v.id));
  if (!Array.isArray(body) || body.length !== pending.size) throw Error('Incomplete results');
  const results = new Map<string, unknown>();
  for (const item of body) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.jsonrpc !== '2.0' || !pending.delete(item.id) ||
        ('result' in item) === ('error' in item)) throw Error('Ambiguous result');
    results.set(item.id, item.result);
  }
  return (id: string) => results.get(id);
}

async function sameWallet(address: string, chain: number) {
  return typeof ethereum !== 'undefined' && (await homeEthereumAddress())?.toLowerCase() === address.toLowerCase() &&
    uint(await ethereum.request({ method: 'eth_chainId' })) === BigInt(chain);
}

export function emptyHomeEvmBalances(network: DeploymentId): HomeEvmBalances {
  const pin = homePin();
  return {
    ethWei: null, wunit: null, usdc: null, wunitConfigured: pin?.network === network,
    usdcConfigured: network === 'mainnet' || Boolean(pin?.network === network && pin.usdc),
  };
}

export async function homeEvmBalances(network: DeploymentId, address: string | null, fetchImpl: typeof fetch = fetch): Promise<HomeEvmBalances> {
  const selected = homePin();
  const pin = selected?.network === network ? selected : null;
  const profile = pin ?? (network === 'mainnet' ? ethereumMainnet : network === 'mutinynet' ? sepolia : null);
  const empty = emptyHomeEvmBalances(network);
  if (!profile || !address || !/^0x[\da-f]{40}$/iu.test(address)) return empty;
  try {
    if (pin && !await sameWallet(address, pin.chain)) return empty;
    const signal = AbortSignal.timeout(1800);
    const chain = request('chain', 'eth_chainId');
    let tag = 'latest';
    let blockHash: string | null = null;
    if (pin) {
      const head = await batch(fetchImpl, profile.rpc, [chain, request('block', 'eth_getBlockByNumber', tag, false)], signal);
      const block = head('block');
      if (uint(head('chain')) !== BigInt(pin.chain) || !isRecord(block) || typeof block.number !== 'string' ||
          (uint(block.number) ?? -1n) < BigInt(Math.max(pin.token.creation_block, pin.controller.creation_block)) ||
          typeof block.hash !== 'string' || !word(block.hash)) return empty;
      tag = block.number;
      blockHash = block.hash;
    }
    const balance = selector('balanceOf(address)') + address.slice(2).toLowerCase().padStart(64, '0');
    const call = (id: string, to: string, data: string) => request(id, 'eth_call', { to, data }, tag);
    const requests = [chain, request('eth', 'eth_getBalance', address, tag)];
    const token = (id: string, to: string) => requests.push(call(id, to, balance),
      call(id + '-decimals', to, selector('decimals()')), call(id + '-symbol', to, selector('symbol()')));
    if (profile.usdc) token('usdc', profile.usdc.address);
    if (pin) {
      token('wunit', pin.token.address);
      requests.push(request('block', 'eth_getBlockByNumber', tag, false),
        call('controller', pin.token.address, selector('controller()')),
        call('token', pin.controller.address, selector('token()')));
      if (pin.usdc) requests.push(request('usdc-code', 'eth_getCode', pin.usdc.address, tag));
      for (const [id, c] of [['asset', pin.token], ['authority', pin.controller]] as const) {
        requests.push(
          request(id + '-creation', 'eth_getBlockByNumber', '0x' + c.creation_block.toString(16), false),
          request(id + '-proxy', 'eth_getCode', c.address, tag),
          request(id + '-slot', 'eth_getStorageAt', c.address, implementationSlot, tag),
          request(id + '-code', 'eth_getCode', c.implementation, tag),
          call(id + '-chain', c.address, selector('chainId()')),
        );
      }
    }
    const get = await batch(fetchImpl, profile.rpc, requests, signal);
    if (uint(get('chain')) !== BigInt(profile.chain)) return empty;
    const anchored = get('block');
    if (pin && (!isRecord(anchored) || anchored.number !== tag || anchored.hash !== blockHash ||
        !await sameWallet(address, pin.chain) || pin.digest !== homePin()?.digest)) return empty;

    const contract = (id: string, c: Contract) => {
      const creation = get(id + '-creation');
      return isRecord(creation) && uint(creation.number) === BigInt(c.creation_block) && creation.hash === c.creation_hash &&
        codeMatches(get(id + '-proxy'), c.runtime_hash) && word(get(id + '-slot')) === BigInt(c.implementation) &&
        codeMatches(get(id + '-code'), c.implementation_hash) && word(get(id + '-chain')) === BigInt(profile.chain);
    };
    const wunit = pin && contract('asset', pin.token) && contract('authority', pin.controller) &&
      word(get('controller')) === BigInt(pin.controller.address) && word(get('token')) === BigInt(pin.token.address) &&
      word(get('wunit-decimals')) === 2n && get('wunit-symbol') === abiSymbol('wUNIT');
    const usdc = profile.usdc && (!pin || pin.usdc && codeMatches(get('usdc-code'), pin.usdc.runtime_hash)) &&
      word(get('usdc-decimals')) === 6n && get('usdc-symbol') === abiSymbol('USDC');
    return {
      ethWei: uint(get('eth'))?.toString() ?? null,
      wunit: wunit ? word(get('wunit'))?.toString() ?? null : null,
      usdc: usdc ? word(get('usdc'))?.toString() ?? null : null,
      wunitConfigured: Boolean(pin), usdcConfigured: Boolean(profile.usdc),
    };
  } catch { return empty; }
}
