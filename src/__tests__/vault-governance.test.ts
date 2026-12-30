import { checkVaultAuthority, readVaultAuthority } from '../vault-governance';
import { vaultDisplayProtocol } from '../vault-evidence';
import type { DeploymentProfile } from '../network-profiles';
import type { DucatVaultReturnData } from '../types';
import { installedView, responseFor } from './helpers/named';

const network = { validator_base_url: 'http://localhost:8083', expected_validator_chain_network: 'regtest' } as DeploymentProfile;
const deployment = () => installedView('88'.repeat(20), 'aa'.repeat(32));
const authority = { binding: 'ab'.repeat(32), mode: 'a' as const, eligible: [1], minimum: '2500' };
function action(flag: DucatVaultReturnData['actionFlag'], ids: number[], debt = 2500): DucatVaultReturnData {
  return { actionFlag: flag, actionType: 'display only', outputIndex: 1, isLocked: false,
    unitBalanceCents: debt, unitBalanceUnit: debt / 10000, unitPrice: 1, unitTimestamp: 1, guardianIndexes: ids };
}

it('checks the selected mint, named terms and live signing binding again after a change', async () => {
  const view = deployment();
  const read = () => readVaultAuthority(network, (async (url: string) => responseFor(new URL(url).pathname, view)) as typeof fetch);
  const { review, current } = await read();
  expect(review).toMatchObject({ mode: 'a', eligible: [0], minimum: '2500' });
  expect(vaultDisplayProtocol(current, '91:1')).toMatchObject({ minimumSats: 1000, unitDivisibility: 4 });
  view.processed.height++;
  expect((await read()).review.binding).toBe(review.binding);
  view.assets[1].mode = 'd';
  expect((await read()).review.binding).not.toBe(review.binding);
  view.status = 'upgrade_required';
  await expect(read()).rejects.toThrow(/upgrade is required/);
  view.status = 'retained';
  await expect(read()).rejects.toThrow(/Cannot verify/);
});

it.each(['d', 'f'] as const)('blocks new debt in mode %s while permitting servicing and repayment', mode => {
  const check = (update: DucatVaultReturnData) => checkVaultAuthority({ ...authority, mode }, [update], [[1]]);
  expect(() => check(action('o', [1]))).toThrow(/New UNIT debt/);
  expect(() => check(action('b', [1]))).toThrow(/New UNIT debt/);
  check(action('r', [1], 0));
  check(action('d', [1], 2499));
  check(action('c', [], 0));
  expect(() => check(action('r', [1], 2499))).toThrow(/minimum/);
});

it('requires an issuing Guardian on the spent vault and never adds a retired key', () => {
  const check = (update: DucatVaultReturnData, prior: number[][]) => checkVaultAuthority(authority, [update], prior);
  check(action('o', [1]), []);
  check(action('b', [0, 1]), [[0, 1]]);
  check(action('d', [0]), [[0]]);
  expect(() => check(action('d', [0]), [[1]])).toThrow(/Guardian/);
  expect(() => check(action('b', [1]), [[0]])).toThrow(/Guardian/);
  expect(() => check(action('o', [0]), [[0]])).toThrow(/Guardian/);
  expect(() => check(action('b', [1]), [[1], [1]])).toThrow(/Guardian/);
});
