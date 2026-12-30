/** Named vault signing binds to the Snap's validator and decoded outputs.
 * A display context supplied by the caller cannot establish eligibility. */
import { get_vault_rules, read_named_signing_view } from '@ducat-unit/core/lib';
import { ducatError } from './errors';
import type { DeploymentProfile } from './network-profiles';
import type { DucatVaultReturnData, VaultDisplayProtocol } from './types';

type VaultAuthority = NonNullable<VaultDisplayProtocol['authority']>;

export async function readVaultAuthority(profile: DeploymentProfile, request: typeof fetch) {
  try {
    const { authority, profile: current } = await read_named_signing_view(async path => {
      const result = await request(profile.validator_base_url + path, {
        cache: 'no-store', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000),
      });
      if (!result.ok) throw Error('Unavailable validator');
      return result.json();
    }, profile.expected_validator_chain_network);
    const { unit_balance_min } = get_vault_rules(current);
    return {
      current,
      review: {
        binding: authority.binding, mode: authority.unit_mode, minimum: String(unit_balance_min),
        eligible: current.named_economics!.guardian_slots,
      } satisfies VaultAuthority,
    };
  } catch (cause) {
    throw ducatError('WALLET_DATA_UNAVAILABLE', cause instanceof Error && cause.message === 'Unsupported protocol upgrade'
      ? 'A validator upgrade is required. Signing is paused.'
      : 'Cannot verify current vault rules. Refresh your wallet before signing.');
  }
}

export function checkVaultAuthority(
  reviewed: VaultAuthority, updates: DucatVaultReturnData[], historical: number[][],
): void {
  if (updates.length > 1) throw ducatError('WALLET_DATA_MISMATCH', 'Conflicting vault updates.');
  for (const update of updates) {
    const create = update.actionFlag === 'o';
    const borrow = update.actionFlag === 'b';
    if ((create || borrow) && reviewed.mode !== 'a') {
      const mode = reviewed.mode === 'f' ? 'frozen' : 'disabled';
      throw ducatError('WALLET_DATA_MISMATCH', 'New UNIT debt is ' + mode + '. Existing vaults can still be serviced.');
    }
    if (create || borrow || update.actionFlag === 'r' || update.actionFlag === 'l') {
      const debt = update.unitBalanceCents;
      if (!Number.isSafeInteger(debt) || debt < 0 || (debt > 0 && BigInt(debt) < BigInt(reviewed.minimum))) {
        throw ducatError('WALLET_DATA_MISMATCH', 'The resulting UNIT debt falls below the current minimum. Review the amount.');
      }
    }
    if (update.actionFlag === 'c') continue;
    // A retired key may still protect the verified spent output. It cannot
    // be added to another vault or authorize an increase in debt by itself.
    const retained = create || historical.length !== 1 ? [] : historical[0];
    const next = update.guardianIndexes;
    if (!next?.length || next.some(id => !reviewed.eligible.includes(id) && !retained.includes(id)) ||
        (borrow && !retained.some(id => reviewed.eligible.includes(id)))) {
      throw ducatError('WALLET_DATA_MISMATCH', 'This Guardian cannot authorize new debt or new custody. Review the current Guardian list.');
    }
  }
}
