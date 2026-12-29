import { createHash } from 'node:crypto';
import { create_proto_profile, create_proto_template } from '@ducat-unit/core/lib';
type AnchorContract = Parameters<typeof create_proto_template>[1];
import * as ecc from '@bitcoin-js/tiny-secp256k1-asmjs';
import { named_registration_digest } from '@ducat-unit/core/lib';
import { Buffer } from 'buffer';

export function signedMember(domain: string, id: number, seed: number, role: 'admin'|'oracle'|'guardian'|'bridge' = 'admin',
  hash = Buffer.alloc(20, seed).toString('hex'), revision = '00'.repeat(32), generation = 1) {
  const privateKey = Buffer.alloc(32, seed);
  const key = Buffer.from(ecc.pointFromScalar(privateKey)!).subarray(1).toString('hex');
  const member = { id, key, role, rev_hash: hash, revision, generation, active: true, slot: role === 'oracle' || role === 'guardian' ? 0 : null };
  const digest = named_registration_digest(domain, member);
  const proof = Buffer.from(ecc.signSchnorr(Buffer.from(digest, 'hex'), privateKey)).toString('hex');
  return { ...member, proof };
}

export const governanceTerms = {
  vaults: [[12, 'vault_ratio_min_bps', 16000], [13, 'vault_value_min_sats', '1000'], [17, 'unit_balance_min_base_units', '2500']],
  liquidations: [[14, 'reserve_script', '5120' + Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 59))!).subarray(1).toString('hex')],
    [20, 'reserve_value_min_sats', '1000'], [21, 'liquidation_tax_bps', 1500], [22, 'liquidation_threshold_bps', 13500],
    [23, 'subsidy_increment_bps', 60], [24, 'subsidy_threshold_bps', 12500]],
  governance: [[16, 'min_notice_blocks', 6], [18, 'max_voting_blocks', 8], [19, 'min_voting_blocks', 2]],
};

// TEST rune with a four-place, 1,000 base unit premine.
const testEtching = '6a5d0d020104d5d8150104052406e807';

export function installedView(domain: string, publication: string) {
  const members = { 1: signedMember(domain, 1, 37), 2: signedMember(domain, 2, 38), 3: signedMember(domain, 3, 39),
    4: signedMember(domain, 4, 40, 'oracle'), 5: signedMember(domain, 5, 41, 'guardian'), 6: signedMember(domain, 6, 42, 'bridge') };
  return {
    status: 'installed', processed: { height: 101, hash: 'aa'.repeat(32) },
    identity: { network: 'regtest', domain, version: 1, boot: 90, unit: { etching: '91:1', mint_commitment: testEtching } },
    publication, amendment: null, revision: '1',
    lineage: [{ publication, version: 1, amendments: [] as string[] }], configured_seats: 3,
    members, historical: [] as ReturnType<typeof signedMember>[],
    assets: { 1: { etching: '91:1', mint_commitment: testEtching, mode: 'a' } },
    terms: Object.fromEntries(Object.entries(governanceTerms).flatMap(([group, terms]) =>
      terms.map(([id, name, value]) => [id, { group, name, definition: name, value: String(value) }]))),
    revisions: {}, targets: {},
    voting_bounds: { min_voting: 2, max_voting: 8, min_notice: 6 },
  };
}

export function successor(domain: string, parent: string) {
  const { members } = installedView(domain, parent);
  const row = ({ id, key, rev_hash, proof }: ReturnType<typeof signedMember>) => [id, key, rev_hash, proof];
  return {
    version: 2, prev_contract: parent, prev_amendment: null, network: 'regtest', boot: 90, domain,
    unit_asset_id: '91:1', assets: [[1, '91:1', testEtching, 'a']], terms: governanceTerms,
    members: { admins: [21, 22, 23].map(id => row(signedMember(domain, id, 30 + id))),
      oracles: [row(members[4])], guardians: [row(members[5])], bridges: [row(members[6])] },
  };
}

// Construct independent validator responses from disposable public registrations.
export function responseFor(path: string, view: ReturnType<typeof installedView>, retained?: ReturnType<typeof installedView>) {
  const { domain, boot, unit } = view.identity
  const { height, hash } = view.processed
  if (path === '/api/height') return Response.json({ scanned_height: height, scanned_hash: hash, synced: true })
  const selection = { atxid: view.lineage[0].publication, height: 92, domain }
  const project = (v: typeof view) => {
    const members = Object.values(v.members)
    const digest = (rows: unknown[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
    const rules_digest = digest(['ducat/named/rules/1',
      Object.entries(v.assets).map(([id, a]) => [id, a.etching, a.mint_commitment, a.mode]),
      Object.entries(v.terms).map(([id, t]) => [id, t.group, t.definition, t.value]),
      Object.entries(v.revisions).sort(),
    ])
    const credentials_digest = digest(['ducat/named/credentials/1', 1,
      ...[...members, ...v.historical].sort((a,b) => a.id - b.id || a.generation - b.generation)
        .map(m => [m.id, m.generation, m.role, m.slot, m.key, m.rev_hash, m.revision, m.proof, m.active, members.includes(m)])])
    return { ...v, selection, electorate: 1, version: v.identity.version, rules_digest, credentials_digest,
      blocking_upgrade: null, pending_selection: null }
  }
  const current = project(view)
  const { publication, amendment, rules_digest, credentials_digest } = current
  const source = { publication, amendment, rules_digest, credentials_digest }
  const prefix = '/api/proto/named-governance'
  if (path === prefix) return Response.json(current)
  const basis = retained ?? view
  if (path === prefix + '/retained/' + basis.publication + '/' + basis.amendment) {
    return Response.json({ ...project(basis), status: 'retained', targets: {}, lineage: view.lineage, source })
  }
  if (path !== '/api/proto/latest') return null
  const txid = '9a'.repeat(32)
  const members = Object.values(view.members)
  const contract: AnchorContract = { domain, boot, network: 'regtest', assets: [[unit.etching, unit.mint_commitment]],
    signers: [...members, ...view.historical].flatMap<AnchorContract['signers'][number]>(m => m.slot === null ? [] :
      [[m.role === 'guardian' ? 21 : 22, m.slot, m.key]]),
    terms: [[63,241,0.15],[63,242,1.35],[63,243,view.terms[14].value.slice(4)],[63,244,'1000'],
      [63,245,0.006],[63,246,1.25],[63,247,unit.etching],[63,248,'2500'],[63,249,1.6],[63,250,'1000']] }
  const assets = [{ id: unit.etching, label: 'TEST', symbol: '$', supply: '1000', div: 4 }]
  const profile = create_proto_profile({ anchor_id: selection.atxid, anchor_height: 92, anchor_index: 1, anchor_txid: txid,
    boot_height: boot, chain_network: 'regtest', domain_hash: domain }, create_proto_template(assets, contract, 92, 1, txid, height))
  return Response.json({ ...profile, named_economics: {
    chain_genesis: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
    mint_txid: 'ab'.repeat(32), unit_asset_id: unit.etching, reserve_script: view.terms[14].value,
    occurrence: { ...source, version: current.version, height, index: 0, phase: 'deadline' }, outpoint: null,
    guardian_slots: members.filter(m => m.active && m.role === 'guardian').map(m => m.slot),
    oracle_slots: members.filter(m => m.active && m.role === 'oracle').map(m => m.slot), unit_mode: view.assets[1].mode,
  } })
}
