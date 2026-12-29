/** Resolve the exact managed key selected for this deployment and role. */
import { getNodeForRole, toXOnly } from './accounts';
import { ADMIN_SIGNING_ROLES, adminNode } from './admin-keys';
import { ducatError } from './errors';
import { getActiveAccountKeySet } from './key-overrides';
import { getState } from './state';
import type { DeploymentId, DucatAddressRole } from './types';

const ROLE_NAMES: readonly DucatAddressRole[] = ['sats', 'runes', 'vault'];

export async function signingNode(network: DeploymentId, signer: string, requestedRole: unknown) {
  const adminRole = ADMIN_SIGNING_ROLES.find((role) => role === requestedRole);
  const walletRole = ROLE_NAMES.find((role) => role === requestedRole);
  if (requestedRole !== undefined && !adminRole && !walletRole) {
    throw ducatError('INVALID_PARAMS', 'Select a supported governance signing role.');
  }
  if (adminRole) {
    const node = adminNode((await getState()).foundationKeys?.[network]?.[adminRole]);
    return node && toXOnly(node.publicKey).toString('hex') === signer ? node : undefined;
  }
  const keys = await getActiveAccountKeySet(network);
  return (walletRole ? [walletRole] : ROLE_NAMES).map((role) => getNodeForRole(keys, role))
    .find((candidate) => toXOnly(candidate.publicKey).toString('hex') === signer);
}
