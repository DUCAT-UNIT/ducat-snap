import { Buffer } from 'buffer';
import { crypto } from 'bitcoinjs-lib';
import { get_anchor_id, get_proto_contract_id, policy_binding, policy_message, verify_policy_proof } from '@ducat-unit/core/lib';
import { accountKeySetFromRoleNodes } from '../accounts';
import { DucatKeyNode } from '../bip32';
import { assertSelectedNetwork } from '../network-selection';
import { reservedBenefit } from '../benefits';
import { handleRpcRequest } from '../rpc';
import { getActiveAccountKeySet } from '../key-overrides';
import deployments from '../benefit-deployments.json';

jest.mock('../benefit-deployments.json', () => ({ development: {}, production: {} }));
jest.mock('../artifact-policy', () => ({
  assertDeploymentAvailable: jest.fn(),
  artifactPolicy: () => ({ policy: 'development', allowed_deployments: ['regtest'],
    allowed_origins: ['https://operator.example.org', 'https://wallet.example.org'] }),
}));
jest.mock('../network-selection', () => ({ assertSelectedNetwork: jest.fn(async () => 'regtest') }));
jest.mock('../key-overrides', () => ({ getActiveAccountKeySet: jest.fn() }));

const node = (n: number) => DucatKeyNode.fromPrivateKey(Buffer.alloc(32, n), Buffer.alloc(32, n + 10));
const owned = { ...accountKeySetFromRoleNodes('regtest', node(1), node(2), node(3)), id: 'owned', source: 'derived' as const };
const alternate = { ...accountKeySetFromRoleNodes('regtest', node(1), node(4), node(4)), id: 'alternate', source: 'imported' as const };
const admin = owned.record.runes.pubkey;
const subject = owned.record.vault.pubkey;
const operator = 'https://operator.example.org';
const wallet = 'https://wallet.example.org';
const audience = 'https://gateway.example.org';
const guardians = [alternate.record.runes.pubkey];
const domain = '01'.repeat(20);
const anchor_txid = '02'.repeat(32);
const body = JSON.stringify({ boot: 1, network: 'regtest', domain, assets: [['5:1', '6a5d']],
  signers: [[21, 0, guardians[0]], [23, 0, admin]], terms: [[63, 243, subject], [63, 247, '5:1']] });
const identity = { chain_network: 'regtest', domain_hash: domain, anchor_txid, anchor_height: 6, anchor_index: 1,
  unit_asset_id: '5:1', body_sha256: crypto.sha256(Buffer.from(body)).toString('hex') };
const scope = { network: 'regtest' as const, domain, contract: get_proto_contract_id({
  anchor_id: get_anchor_id(6, 1, anchor_txid), contract_height: 6, contract_index: 1, contract_txid: anchor_txid,
}) };
const context = '06'.repeat(32);
const serial = '07'.repeat(16);
const binding = policy_binding(operator, context, serial);
const issued_at = 1700000000;
const times = { issued_at, submit_before: issued_at + 300 };
const actor = { ...scope, publication: identity.body_sha256 };
const session = policy_message({ purpose: 'session', fields: {
  ...times, ...actor, nonce: serial, origin: operator, scope: 'policies.read', admin, idle_seconds: 1800, max_seconds: 28800,
} });
const fields = {
  ...actor, ...times, issuer: admin, subject, binding, serial, revision: 1, previous: '-' as const, op: 'create' as const,
  actions: 'open,borrow' as const, permission: 'vault.fee_discount' as const, discount_percent: 90, expires_at: issued_at + 3600,
};
const create = policy_message({ purpose: 'credential', fields });
const collection = (owner: string) => policy_message({ purpose: 'retrieval', fields: {
  ...scope, ...times, nonce: serial, client: wallet, audience, subject: owner,
} });
const registry = 'peer ' + guardians[0] + ' https://signer.example.org';
const fleet = crypto.sha256(Buffer.from(registry)).toString('hex');
const profile = {
  scope, operator, audience, clients: [wallet], clock: 'https://time.example.org', evidence: { identity, body }, guardians,
  registry, participants: guardians, fees: { reserve: subject, minimum_sats: 330, base_rate_bps: 125, allow_full_waiver: true },
  window: { start: issued_at - 1000, issue_until: issued_at + 10000, last_expiry: issued_at + 20000 },
};
const origin = { origin: operator };
const invoke = async (message: string, benefitReview: unknown, user = operator, extras: Record<string, unknown> = {}) => {
  const address = user === operator ? owned.record.runes.address : owned.record.vault.address;
  const r = await handleRpcRequest(user, { method: 'ducat_signMessage', params: {
    network: 'regtest', address, message, benefitReview, ...extras,
  } });
  return { message, proof: 'smp' + (r as { result: { signature: string } }).result.signature };
};
const keySet = jest.mocked(getActiveAccountKeySet);
const dialogs = jest.fn();
const realFetch = global.fetch;
let now = issued_at;
let tick = 0;
beforeEach(() => {
  now = issued_at + (++tick * 10);
  jest.spyOn(Date, 'now').mockImplementation(() => now * 1000);
  Object.assign(deployments.development, { regtest: profile });
  dialogs.mockReset().mockResolvedValue(true);
  Object.assign(globalThis, { snap: { request: dialogs } });
  keySet.mockReset().mockResolvedValue(owned);
  global.fetch = jest.fn(async () => {
    const body = JSON.stringify({ earliest: now, latest: now });
    return new Response(body, { headers: { 'content-length': String(body.length), 'content-type': 'application/json' } });
  });
});
afterEach(() => { global.fetch = realFetch; jest.restoreAllMocks(); });

test('sign-in and two irrevocable grants need exactly three distinct approvals', async () => {
  expect(verify_policy_proof('session', await invoke(session, origin)).fields.admin).toBe(admin);
  const grant = verify_policy_proof('credential', await invoke(create, { context }));
  const next = '08'.repeat(16);
  const issue = policy_message({ purpose: 'credential', fields: {
    ...fields, op: 'issue', revision: 2, previous: grant.id, serial: next,
    binding: policy_binding(operator, context, next), discount_percent: 100,
  } });
  expect(verify_policy_proof('credential', await invoke(issue, { context })).fields.discount_percent).toBe(100);
  expect(dialogs).toHaveBeenCalledTimes(3);
  const rendered = JSON.stringify(dialogs.mock.calls);
  for (const text of ['Read inventory', '30 minutes', '8 hours', operator, 'regtest', scope.domain, scope.contract,
    'irrevocable', 'Earlier grants', '13 bps', '330 sats', 'Waived', 'Open and Borrow', 'Revision', '90%',
    '100%', 'Submit before', new Date(fields.expires_at * 1000).toISOString(), admin, subject]) expect(rendered).toContain(text);
});

test('refuses generic signing, shared login fields, aliases, wrong roles and changed review before prompting', async () => {
  for (const network of ['mutiny', 'main', 'testnet4', 'alpha-mainnet']) {
    await expect(invoke(session, origin, operator, { network })).rejects.toThrow();
  }
  expect(keySet).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
  for (const message of [session, create, collection(subject), 'Ducat policy command v1', 'Ducat Guardian policy v1']) {
    await expect(handleRpcRequest(wallet, { method: 'ducat_signMessage', params: {
      network: 'regtest', message, address: owned.record.runes.address,
    } })).rejects.toThrow();
  }
  for (const extra of [{ context: {} }, { address: owned.record.vault.address }, { context: 'x'.repeat(17000) }]) {
    await expect(invoke(create, { context }, operator, extra)).rejects.toThrow();
  }
  await expect(invoke(create, { context: '00'.repeat(32) })).rejects.toThrow();
  await expect(invoke(create, { context }, wallet, { address: owned.record.runes.address })).rejects.toThrow();
  await expect(invoke(session, { context })).rejects.toThrow();
  await expect(invoke(session, { origin: wallet })).rejects.toThrow();
  await expect(handleRpcRequest(operator, { method: 'ducat_signBatch', params: { network: 'regtest', benefitReview: origin } })).rejects.toThrow();
  expect(dialogs).not.toHaveBeenCalled();
});

test('owner collection selects the vault role even with an imported shared address', async () => {
  const evidence = { client: wallet, audience };
  for (const role of [owned.record.sats, owned.record.runes, alternate.record.vault]) {
    const substitute = role.pubkey.slice(-64);
    expect(substitute).not.toBe(subject);
    await expect(invoke(collection(substitute), evidence, wallet, { address: role.address })).rejects.toThrow();
    await expect(invoke(collection(substitute), evidence, wallet)).rejects.toThrow();
    await expect(invoke(collection(subject), evidence, wallet, { address: role.address })).rejects.toThrow();
  }
  expect(dialogs).not.toHaveBeenCalled();
  await expect(invoke(collection(subject), { ...evidence, client: operator }, wallet)).rejects.toThrow();
  expect(verify_policy_proof('retrieval', await invoke(collection(subject), evidence, wallet)).fields.subject).toBe(subject);
  keySet.mockResolvedValue(alternate);
  const shared = await invoke(collection(alternate.record.vault.pubkey), evidence, wallet, { address: alternate.record.runes.address });
  expect(verify_policy_proof('retrieval', shared).fields.subject).toBe(alternate.record.vault.pubkey);
  expect(JSON.stringify(dialogs.mock.calls[1])).toContain('Vault key');
  expect(dialogs).toHaveBeenCalledTimes(2);
});

test('reserves retired allowance and management purposes from generic signing', async () => {
  for (const message of ['Ducat benefit management v1', 'Ducat Guardian key policy v1', 'Ducat vault fee allowance v1',
    'Ducat Guardian policy v1', 'Ducat Admin policy inspection v1']) {
    expect(reservedBenefit(message)).toBe(true);
    await expect(handleRpcRequest(wallet, { method: 'ducat_signMessage', params: {
      network: 'regtest', address: owned.record.runes.address, message,
    } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  }
  for (const method of ['ducat_signPsbt', 'ducat_signBatch']) {
    await expect(handleRpcRequest(wallet, { method, params: {
      network: 'regtest', address: owned.record.runes.address, message: create, benefitReview: { context },
    } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  }
  expect(dialogs).not.toHaveBeenCalled();
  expect(keySet).not.toHaveBeenCalled();
});

test('an imported shared address uses the role required by the signed purpose', async () => {
  const shared = { ...accountKeySetFromRoleNodes('regtest', node(1), node(2), node(2)), id: 'shared', source: 'imported' as const };
  keySet.mockResolvedValue(shared);
  const address = shared.record.vault.address;
  expect(address).toBe(shared.record.runes.address);
  const signed = await invoke(session, origin, operator, { address });
  expect(verify_policy_proof('session', signed).fields.admin).toBe(admin);
  const proof = await invoke(collection(admin), { client: wallet, audience }, wallet, { address });
  expect(verify_policy_proof('retrieval', proof).fields.subject).toBe(admin);
  expect(JSON.stringify(dialogs.mock.calls[0])).toContain('Admin key');
  expect(JSON.stringify(dialogs.mock.calls[1])).toContain('Vault key');
  expect(dialogs).toHaveBeenCalledTimes(2);
});

test('stop and logout show their distinct effects and reject mismatched evidence', async () => {
  const grant = verify_policy_proof('credential', await invoke(create, { context }));
  const stop = policy_message({ purpose: 'command', fields: {
    ...actor, ...times, admin, subject, op: 'stop', previous: grant.id, revision: 2, target: '-', fleet: '-',
    nonce: '12'.repeat(16), binding: policy_binding(operator, context, '12'.repeat(16)),
  } });
  const logout = policy_message({ purpose: 'command', fields: {
    ...actor, ...times, admin, subject: '-', op: 'logout', previous: '-', revision: 0, target: '-', fleet: '-',
    nonce: '13'.repeat(16), binding: policy_binding(operator, context, '13'.repeat(16)),
  } });
  for (const message of [stop, logout]) {
    await expect(invoke(message, origin)).rejects.toThrow();
    await expect(invoke(message, { context, credential: { message, proof: 'not a grant' } })).rejects.toThrow();
  }
  expect(verify_policy_proof('command', await invoke(stop, { context })).fields.op).toBe('stop');
  expect(verify_policy_proof('command', await invoke(logout, { context })).fields.op).toBe('logout');
  expect(dialogs).toHaveBeenCalledTimes(3);
  const stopped = JSON.stringify(dialogs.mock.calls[1]);
  for (const value of ['Stop enrollment', 'Stop future issuance', 'remains usable', grant.id, subject]) expect(stopped).toContain(value);
  const ended = JSON.stringify(dialogs.mock.calls[2]);
  for (const value of ['Sign out', 'End this policy session', 'Issued benefits stay valid', admin]) expect(ended).toContain(value);
});

test('changing just the vault index invalidates an owner prompt even with unchanged account metadata', async () => {
  const changed = { ...accountKeySetFromRoleNodes('regtest', node(1), node(2), node(8)), id: owned.id, source: owned.source };
  expect(changed.record.sats).toEqual(owned.record.sats);
  expect(changed.record.runes).toEqual(owned.record.runes);
  expect(changed.record.vault).not.toEqual(owned.record.vault);
  dialogs.mockImplementationOnce(async () => { keySet.mockResolvedValue(changed); return true; });
  await expect(invoke(collection(subject), { client: wallet, audience }, wallet)).rejects.toThrow();
  await expect(invoke(collection(subject), { client: wallet, audience }, wallet)).rejects.toThrow();
  expect(dialogs).toHaveBeenCalledTimes(1);
});

test('rejects a changed selection, fee schedule or clock after approval', async () => {
  dialogs.mockImplementationOnce(async () => {
    jest.mocked(assertSelectedNetwork).mockRejectedValueOnce(Error('selection changed'));
    return true;
  });
  await expect(invoke(session, origin)).rejects.toThrow();
  dialogs.mockImplementationOnce(async () => {
    Object.assign(deployments.development, { regtest: { ...profile, fees: { ...profile.fees, minimum_sats: 430 } } });
    return true;
  });
  await expect(invoke(create, { context })).rejects.toThrow();
  Object.assign(deployments.development, { regtest: profile });
  dialogs.mockImplementationOnce(async () => {
    Object.assign(deployments.development, { regtest: { ...profile, clock: 'https://other-clock.example.org' } });
    return true;
  });
  await expect(invoke(session, origin)).rejects.toThrow();
  expect(dialogs).toHaveBeenCalledTimes(3);
});

test('abort on account change or declined approval', async () => {
  dialogs.mockResolvedValueOnce(false);
  await expect(invoke(session, origin)).rejects.toMatchObject({ code: 'USER_REJECTED' });
  dialogs.mockImplementationOnce(async () => { keySet.mockResolvedValue(alternate); return true; });
  await expect(invoke(create, { context })).rejects.toThrow();
  expect(dialogs).toHaveBeenCalledTimes(2);
});

test('targeted commands require the exact grant and expired copies are archive-only', async () => {
  const credential = await invoke(create, { context });
  const target = verify_policy_proof('credential', credential).id;
  const command = (op: 'compare' | 'recover', id = target) => policy_message({ purpose: 'command', fields: {
    ...actor, admin, subject, op, revision: 0, previous: '-', target: id, fleet: op === 'compare' ? fleet : '-',
    nonce: serial, binding, issued_at: now, submit_before: now + 300,
  } });
  await expect(invoke(command('compare'), { context })).rejects.toThrow();
  await expect(invoke(command('compare', '-'), { context, credential })).rejects.toThrow();
  await expect(invoke(command('recover'), { context, credential })).rejects.toThrow();
  await expect(invoke(command('compare'), { context, credential: { ...credential, proof: credential.proof.slice(2) } })).rejects.toThrow();
  expect(verify_policy_proof('command', await invoke(command('compare'), { context, credential })).fields.target).toBe(target);
  now += 4000;
  await expect(invoke(command('compare'), { context, credential })).rejects.toThrow();
  expect(verify_policy_proof('command', await invoke(command('recover'), { context, credential })).fields.target).toBe(target);
  expect(JSON.stringify(dialogs.mock.calls[1])).toContain('https://signer.example.org');
  expect(JSON.stringify(dialogs.mock.calls[2])).toContain('Archive only');
  expect(dialogs).toHaveBeenCalledTimes(3);
});

test('external membership or altered contract evidence cannot enable signing', async () => {
  for (const change of [{ admins: [admin] }, { issuers: [] }, { evidence: { identity, body: body + ' ' } }]) {
    Object.assign(deployments.development, { regtest: { ...profile, ...change } });
    await expect(invoke(session, origin)).rejects.toThrow();
  }
  expect(dialogs).not.toHaveBeenCalled();
});

test('archived waiver permission cannot cross the last expiry or enable a payment', async () => {
  const until = profile.window.last_expiry;
  const clock = 'https://archive-clock.example.org';
  Object.assign(deployments.development, { regtest: { ...profile, clock } });
  const credential = await invoke(policy_message({ purpose: 'credential', fields: { ...fields, discount_percent: 100 } }), { context });
  const target = verify_policy_proof('credential', credential).id;
  const issue = profile;
  const fees = { ...profile.fees, allow_full_waiver: false };
  const archived = { ...issue, window: { ...issue.window, archived_full_waiver: true } };
  Object.assign(deployments.development, { regtest: { ...profile, clock, fees, window: archived.window } });
  const command = (op: 'recover' | 'compare') => policy_message({ purpose: 'command', fields: {
    ...actor, admin, subject, op, revision: 0, previous: '-', target,
    fleet: op === 'compare' ? fleet : '-', nonce: serial, binding, issued_at: now, submit_before: now + 300,
  } });
  now = until - 1;
  await expect(invoke(command('recover'), { context, credential })).rejects.toThrow();
  now++;
  await expect(invoke(command('compare'), { context, credential })).rejects.toThrow();
  Object.assign(deployments.development, { regtest: { ...profile, clock, fees } });
  await expect(invoke(command('recover'), { context, credential })).rejects.toThrow();
  Object.assign(deployments.development, { regtest: { ...profile, clock, fees, window: archived.window } });
  await invoke(command('recover'), { context, credential });
  expect(dialogs).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(dialogs.mock.calls[1])).toContain('Archive only');
});
