/** The public identity is checked both when building and when reading. */
import { verifyPin } from './bridge-identity';
export { verifyPin, hex, selector } from './bridge-identity';

export type Token = { address: string; runtime_hash: string };
export type Contract = Token & { implementation: string; implementation_hash: string; creation_block: number; creation_hash: string };
export type HomePin = {
  digest: string;
  network: 'regtest' | 'mutinynet';
  instance: 'local' | 'mutiny-sepolia';
  revision: number;
  deployment: string;
  chain: number;
  genesis: string;
  rune: string;
  rpc: string;
  token: Contract;
  controller: Contract;
  usdc: Token | null;
};

export function homePin(): HomePin | null {
  const pin = process.env.DUCAT_SNAP_BRIDGE_PIN;
  return pin ? verifyPin(JSON.parse(pin), process.env.DUCAT_SNAP_ARTIFACT_POLICY === 'development') : null;
}
