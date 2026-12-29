/** @fileoverview Keeps separately imported governance signers out of the Bitcoin wallet keyset. */
import { Buffer } from 'buffer';

import { toXOnly } from './accounts';
import { assertPrivateKey, importedNode, privateKeyFromInput } from './key-overrides';
import { getState, updateStateField } from './state';
import type { DeploymentId, AdminSigningRole } from './types';

export const ADMIN_SIGNING_ROLES = ['operational', 'recovery', 'replacement'] as const;

export function adminNode(key: string | undefined) {
  if (!key) return undefined;
  try {
    const secret = Buffer.from(key, 'hex');
    assertPrivateKey(secret);
    return importedNode(secret);
  } catch {
    return undefined;
  }
}

export async function getAdminPubkeys(network: DeploymentId) {
  const keys = (await getState()).foundationKeys?.[network];
  return Object.fromEntries(ADMIN_SIGNING_ROLES.flatMap((role) => {
    const node = adminNode(keys?.[role]);
    return node ? [[role, toXOnly(node.publicKey).toString('hex')]] : [];
  }));
}

export async function updateAdminSigningKey(network: DeploymentId, role: AdminSigningRole, input: unknown, remove = false) {
  const secret = remove ? null : privateKeyFromInput(input, network);
  if (secret) assertPrivateKey(secret);
  await updateStateField('foundationKeys', (state) => {
    const keys = { ...state.foundationKeys };
    const roles = { ...keys[network] };
    if (secret) roles[role] = secret.toString('hex');
    else delete roles[role];
    keys[network] = roles;
    return keys;
  });
}
