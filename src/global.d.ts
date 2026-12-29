/** @fileoverview Declares the MetaMask Snap global and narrow core-library API surface consumed by this package. */
declare const snap: {
  request: <Result = unknown>(args: { method: string; params?: unknown }) => Promise<Result>;
};

declare const ethereum: {
  request: (args: { method: 'eth_chainId' | 'eth_accounts' | 'eth_requestAccounts' }) => Promise<unknown>;
};

declare module '@ducat-unit/core/const' {
  export const SYMBOLS: {
    CODE: { ASSET: { UNIT: number }; DATA: { ANCHOR: number } };
    STORE: { VAULT: number };
    TERM: { VAULT: { UNIT_ASSET_ID: number } };
  };
}

declare module '@ducat-unit/core/lib' {
  export interface RecoveryMessage {
    target_coin_id: string; domain_hash: string; client_pubkey: string; output_index: number; vault_return_script: string;
  }
  export function decode_vault_recovery_message(script: string): RecoveryMessage;
  export function decode_vault_return_script(proto: unknown, script: string): { unit_balance: number };
  export function verify_proto_profile(proto: unknown): asserts proto is Parameters<PolicyApi['verify_named_distribution']>[2];
  export function derive_p2tr_script(key: string): string;
  export function encode_sequence(data: { type: 'metadata'; code: number; version: number }): number;
  export function get_reserve_pubkey(terms: unknown[]): string;
  export function get_proto_contract_id(profile: unknown): string;
  export const read_named_signing_view: PolicyApi['read_named_signing_view'];
  export const named_recovery_cutoff: PolicyApi['named_recovery_cutoff'];
  export const create_proto_template: PolicyApi['create_proto_template'];
  export const create_proto_profile: PolicyApi['create_proto_profile'];
  export const named_registration_digest: PolicyApi['named_registration_digest'];
  export const create_named_governance_script: PolicyApi['create_named_governance_script'];
  export const named_governance_revocation_script: PolicyApi['named_governance_revocation_script'];
  export const review_named_governance_publication: PolicyApi['review_named_governance_publication'];
  export const review_named_recovery_publication: PolicyApi['review_named_recovery_publication'];
  export const review_named_governance_revocation: PolicyApi['review_named_governance_revocation'];
  type PolicyApi = typeof import('@ducat-unit/core/dist/lib/index');
  export type PolicyTime = import('@ducat-unit/core/dist/lib/index').PolicyTime;
  export const check_policy_origin: PolicyApi['check_policy_origin'];
  export const read_named_distribution_genesis: PolicyApi['read_named_distribution_genesis'];
  export const verify_named_distribution: PolicyApi['verify_named_distribution'];
  export const verify_v1_publication: PolicyApi['verify_v1_publication'];
  export const v1_publication_identity: PolicyApi['v1_publication_identity'];
  export const parse_tx_data: PolicyApi['parse_tx_data'];
  export const parse_witness_commits: PolicyApi['parse_witness_commits'];
  export const policy_publication: PolicyApi['policy_publication'];
  export const parse_policy_json: PolicyApi['parse_policy_json'];
  export const parse_policy_message: PolicyApi['parse_policy_message'];
  export const named_issuer_manifest: PolicyApi['named_issuer_manifest'];
  export const named_issuer_policy: PolicyApi['named_issuer_policy'];
  export const recheck_named_issuer: PolicyApi['recheck_named_issuer'];
  export const policy_authority: PolicyApi['policy_authority'];
  export const policy_message: PolicyApi['policy_message'];
  export const policy_binding: PolicyApi['policy_binding'];
  export const policy_tagged_hash: PolicyApi['policy_tagged_hash'];
  export const policy_window: PolicyApi['policy_window'];
  export const sorted_role_keys: PolicyApi['sorted_role_keys'];
  export const verify_archived_credential: PolicyApi['verify_archived_credential'];
  export const verify_policy_credential: PolicyApi['verify_policy_credential'];
  export const verify_policy_proof: PolicyApi['verify_policy_proof'];
  export function get_anchor_id(height: number, index: number, txid: string): string;
  export function create_recovery_profile(proto: unknown, message: RecoveryMessage,
    output: {txid: string; vout: number; value: number; script_pk: string}, ledger: {root_txid: string; accepted_unit_debt: number}): {guard_members: string[]};
  export function extract_vault_price_contracts(proto: unknown, returned: unknown): unknown[];
  export function is_oracle_event_fresh(contract: unknown, age: number, stamp: number): boolean;
  export function create_asset_transfer_script(config: { asset_id: string; amount: bigint; output: number }[]): { hex: string };
  export const get_vault_rules: PolicyApi['get_vault_rules'];
  export function get_vault_terms(termEntries: unknown[]): { unit_asset_id: string; vault_value_min: number };
}

// snaps-cli bundles `.svg` imports as their UTF-8 source (`asset/source`); jest mirrors this via
// scripts/jest-svg-transform.cjs.
declare module '*.svg' {
  const content: string;
  export default content;
}
