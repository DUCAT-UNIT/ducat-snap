/** @fileoverview Handles Home forms for network key overrides without redisplaying imported secret material. */
import { UserInputEventType, type OnUserInputHandler } from '@metamask/snaps-sdk';

import { ADMIN_SIGNING_ROLES, updateAdminSigningKey } from './admin-keys';
import { updateHomeInterface } from './home';
import { homeIconButton, homeSettingTitle, homeVerticalDivider } from './home-controls';
import { homeCopyRow } from './home-copy';
import { importPrivateKeyFromSnapHome, removeKeyOverrideFromSnapHome } from './key-overrides';
import { getSelectedNetwork } from './network-selection';
import { normalizeDeploymentId } from './networks';
import type { DeploymentId, DucatAccount, PrivateKeyOverrideRecord } from './types';
import { invalidateWalletInventory } from './wallet-inventory';
import {
  uiBanner,
  uiBox,
  uiButton,
  uiField,
  uiForm,
  uiHeading,
  uiCopyable,
  uiRow,
  uiInput,
  uiText,
  type SnapElement,
} from './ui';

export type KeyOverrideStatus =
  | { severity: 'success' | 'warning' | 'danger' | 'info'; title: string; message: string }
  | null;

export function renderKeyOverrideContent(params: {
  network: DeploymentId;
  override: PrivateKeyOverrideRecord | null;
  effective: {
    source: 'derived' | 'imported';
    sats: DucatAccount;
    runes: DucatAccount;
  };
  status: KeyOverrideStatus;
  editing?: boolean;
  expandedCopy?: boolean;
}): SnapElement {
  return uiBox([
    ...(params.status ? [uiBanner(params.status.title, params.status.severity, params.status.message)] : []),
    ...(params.editing ? [
      uiForm('import-private-key', [
        homeSettingTitle('Bitcoin private key', 'cancel-edit-key', true),
        uiText('Import a private key to change the account on this network.', { size: 'sm', color: 'alternative' }),
        uiBox([
          uiField('', uiInput('privateKey', 'password', params.override ? 'Replacement WIF or 32-byte hex' : 'WIF or 32-byte hex')),
          homeVerticalDivider(28),
          homeIconButton('import-private-key', 'check', 'submit'),
        ], { direction: 'horizontal', crossAlignment: 'center', alignment: 'space-between' }),
      ]),
      ...(params.override ? [uiForm(`remove-override:${params.override.id}`, [
        uiButton('Restore MetaMask key', { name: `remove-override:${params.override.id}`, type: 'submit' }),
      ])] : []),
    ] : [
      homeCopyRow(homeSettingTitle('Bitcoin public key', 'manage-key'), params.effective.sats.pubkey, 'key', params.expandedCopy),
    ]),
  ]);
}

export function renderAdminSigningKeys(keys: Record<string, string>): SnapElement {
  return uiBox([
    uiHeading('Admin signing keys'),
    uiText('Import governance signing keys independently of your BTC wallet.', { size: 'sm' }),
    ...ADMIN_SIGNING_ROLES.flatMap((role) => [
      ...(keys[role] ? [
        uiRow(`${role} public key`, uiCopyable(keys[role])),
        uiForm(`remove-admin:${role}`, [
          uiButton(`Remove ${role} key`, { name: `remove-admin:${role}`, type: 'submit' }),
        ]),
      ] : []),
      uiForm(`save-admin:${role}`, [
        uiField('', uiInput('adminPrivateKey', 'password', `${role[0].toUpperCase()}${role.slice(1)} private key`)),
        uiButton(`Save ${role} key`, { name: `save-admin:${role}`, type: 'submit' }),
      ]),
    ]),
  ]);
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

async function updateKeyOverrideInterface(id: string, network: DeploymentId, status: KeyOverrideStatus): Promise<void> {
  await updateHomeInterface(id, network, { keyOverride: status, editingKey: status?.severity === 'danger' }, 'settings');
}

export const handleHomeUserInput: OnUserInputHandler = async ({ id, context, event }) => {
  const network = normalizeDeploymentId(typeof context?.network === 'string' ? context.network : 'mutinynet');

  if (event.type !== UserInputEventType.FormSubmitEvent) {
    return;
  }

  const selected = await getSelectedNetwork();
  if (network !== selected.network) {
    await updateHomeInterface(id, selected.network);
    return;
  }

  try {
    const role = ADMIN_SIGNING_ROLES.find((candidate) =>
      event.name === `save-admin:${candidate}` || event.name === `remove-admin:${candidate}`);
    if (role) {
      await updateAdminSigningKey(network, role, event.value.adminPrivateKey, event.name.startsWith('remove-admin:'));
      await updateHomeInterface(id, network, {}, 'settings');
      return;
    }

    if (event.name === 'import-private-key') {
      await importPrivateKeyFromSnapHome({
        network,
        privateKey: stringField(event.value.privateKey),
      });
      invalidateWalletInventory(network);
      await updateKeyOverrideInterface(id, network, {
        severity: 'success',
        title: 'Override saved',
        message: 'The imported key now overrides the MetaMask-derived account for this network.',
      });
      return;
    }

    if (event.name.startsWith('remove-override:')) {
      const accountId = event.name.slice('remove-override:'.length);
      await removeKeyOverrideFromSnapHome({ network, accountId });
      invalidateWalletInventory(network);
      await updateKeyOverrideInterface(id, network, {
        severity: 'success',
        title: 'Override removed',
        message: 'The imported key was removed. The MetaMask-derived account is active again.',
      });
    }
  } catch (error) {
    if (event.name.startsWith('save-admin:') || event.name.startsWith('remove-admin:')) {
      await updateHomeInterface(id, network, {
        keyOverride: { severity: 'danger', title: 'Admin key update failed', message: 'Use a valid private key for the selected network.' },
      }, 'settings');
      return;
    }
    await updateKeyOverrideInterface(id, network, {
      severity: 'danger',
      title: 'Override update failed',
      message: error instanceof Error ? error.message : String(error),
    });
    throw error instanceof Error ? error : new Error(String(error));
  }
};
