/** Reviewed Snap commitments are compiled into the artifact. An RPC caller
 * may supply signed evidence, never a deployment, role, clock or fleet. */
import { Buffer } from 'buffer';
import { crypto } from 'bitcoinjs-lib';
import { z } from 'zod';
import {
  check_policy_origin, named_issuer_manifest, named_issuer_policy, recheck_named_issuer, policy_publication, parse_policy_json, parse_policy_message, policy_authority,
  policy_binding, policy_tagged_hash, policy_window, sorted_role_keys, verify_archived_credential,
  verify_policy_credential, verify_policy_proof, type PolicyTime,
} from '@ducat-unit/core/lib';
import { p2trAccount, type AccountKeySet } from './accounts';
import { artifactPolicy, assertDeploymentAvailable } from './artifact-policy';
import deployments from './benefit-deployments.json';
import { confirmBenefit } from './confirmations';
import { ducatError } from './errors';
import { getActiveAccountKeySet } from './key-overrides';
import { signBip322SimpleMessage } from './message';
import { networkProfile } from './network-profiles';
import { assertSelectedNetwork } from './network-selection';

const networks = { mainnet: 'main', mutinynet: 'mutiny', regtest: 'regtest' } as const;
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const uint = z.number().int().nonnegative();
const signed = z.strictObject({ message: z.string().max(800), proof: z.string() });
const context = z.strictObject({ context: hex });
const collect = z.strictObject({ audience: z.string(), client: z.string() });
const login = z.strictObject({ origin: z.string() });
const archive = context.extend({ credential: signed });
const params = z.strictObject({
  network: z.enum(['mainnet', 'mutinynet', 'regtest']), address: z.string().min(1).max(90),
  message: z.string().min(1).max(800), benefitReview: z.union([login, context, archive, collect]),
});
const config = z.strictObject({
  scope: z.strictObject({ network: z.enum(['regtest', 'mutiny', 'main']), domain: z.string().regex(/^[a-f0-9]{40}$/), contract: hex }),
  guardians: z.array(hex), evidence: policy_publication,
  window: z.strictObject({ start: uint, issue_until: uint, last_expiry: uint, archived_full_waiver: z.boolean().optional() }),
  fees: z.strictObject({ reserve: hex, minimum_sats: uint.positive(), base_rate_bps: uint.positive(), allow_full_waiver: z.boolean() }),
  operator: z.string(), audience: z.string(), clients: z.array(z.string()), clock: z.string(),
  registry: z.string().optional(), participants: z.array(hex).optional(),
});

const namedConfig = config.omit({ scope: true, guardians: true, evidence: true, window: true, fees: true })
  .extend({ release: named_issuer_manifest });

function check(valid: unknown): asserts valid {
  if (!valid) throw ducatError('INVALID_PARAMS', 'The vault benefit request could not be verified.');
}

export function reservedBenefit(message: string) {
  return /^Ducat (?:vault benefit|benefit management|policy |Guardian (?:Admin |key policy|policy |allowance)|admin policy|vault fee (?:policy|allowance))/i.test(message.trimStart());
}

function pinned(network: keyof typeof networks) {
  const artifact = artifactPolicy();
  assertDeploymentAvailable(network);
  const profile = z.union([namedConfig, config]).parse((deployments[artifact.policy] as Record<string, unknown>)[network]);
  const pins = 'release' in profile ? named_issuer_policy(profile.release).pins :
    policy_authority(profile.scope, profile.guardians, profile.evidence, profile.window, profile.fees);
  check(pins.scope.network === networks[network]);
  check_policy_origin(profile.operator);
  check_policy_origin(profile.clock);
  check_policy_origin(profile.audience, network === 'regtest');
  check(!profile.clients.includes(profile.operator) && profile.operator !== profile.audience);
  for (const client of profile.clients) check_policy_origin(client, network === 'regtest');
  return { artifact: artifact.policy, profile, pins };

}

export function isBenefitOperator(origin: string) {
  const profiles = Object.values(deployments[artifactPolicy().policy]) as Array<{ operator?: string }>;
  return profiles.some(profile => profile.operator === origin);
}

function registryText(profile: ReturnType<typeof pinned>['profile'], fleet: string, admins: readonly string[]) {
  check(profile.registry && profile.participants && crypto.sha256(Buffer.from(profile.registry)).toString('hex') === fleet);
  const signers = new Set(sorted_role_keys(profile.participants));
  const labels = new Set<string>();
  const hosts = new Set<string>();
  const entries = profile.registry.split('\n').map(line => {
    const [label, key, host, ...extra] = line.split(' ');
    check(!extra.length && /^[a-z0-9_-]{1,64}$/.test(label) && !labels.has(label) && !hosts.has(host) &&
      signers.delete(key) && !admins.includes(key));
    check_policy_origin(host);
    labels.add(label);
    hosts.add(host);
    return label + ' • ' + host + ' • ' + key;
  });
  check(!signers.size);
  return entries;
}

const date = (value: number) => new Date(value * 1000).toISOString();
const effect = {
  stop: 'Stop future issuance. Every signed benefit remains usable through its own expiry.',
  logout: 'End this policy session. Issued benefits stay valid.',
  compare: 'Send this vault key and the selected signed benefit, if any, to every listed signer for a live fee quote.',
  recover: 'Archive the original signed copy. This does not enroll the owner or extend the benefit.',
};

type Input = z.infer<typeof params>;
function review(origin: string, input: Input, account: AccountKeySet, time: PolicyTime, expected: ReturnType<typeof pinned>) {
  const { network, message, address, benefitReview: evidence } = input;
  const { profile, pins, artifact } = pinned(network);
  check(artifact === expected.artifact && JSON.stringify(profile) === JSON.stringify(expected.profile));
  const parsed = parse_policy_message(message);
  const f = parsed.fields;
  check(artifactPolicy().allowed_origins.includes(origin) && f.network === pins.scope.network &&
    f.domain === pins.scope.domain && f.contract === pins.scope.contract && account.network === network);
  policy_window(time, f.issued_at, f.submit_before);
  for (const { window } of pins.schedules) {
    check(window.archived_full_waiver === undefined || window.archived_full_waiver === pins.fees.allow_full_waiver ||
      time.earliest >= window.last_expiry);
  }
  const role = parsed.purpose === 'retrieval' ? 'vault' : 'runes';
  const derived = p2trAccount(network, role === 'vault' ? account.vaultInternalPubkey : account.runesInternalPubkey);
  const key = account.record[role];
  check(derived.address === address && key.address === address && key.pubkey === derived.pubkey);
  const facts: [string, string][] = [
    ['Origin', origin], ['Network', network], ['Contract', f.contract], ['Domain', f.domain],
    [role === 'vault' ? 'Vault key' : 'Admin key', key.pubkey], ['Signing address', address],
    ['Submit before', date(f.submit_before)],
  ];
  let title: string;
  let warning: string;
  if (parsed.purpose === 'retrieval') {
    const g = parsed.fields;
    const expected = collect.parse(evidence);
    check(profile.clients.includes(origin) && g.client === origin && expected.client === origin &&
      g.audience === profile.audience && expected.audience === g.audience && g.subject === key.pubkey);
    title = 'Download vault benefit';
    warning = 'Authorize this wallet to retrieve one recorded benefit for this vault key.';
    facts.push(['Gateway', g.audience]);
  } else {
    const g = parsed.fields;
    const actor = 'issuer' in g ? g.issuer : g.admin;
    check(origin === profile.operator && actor === key.pubkey && g.publication === pins.active.publication.id &&
      pins.active.publication.admins.includes(actor));
    if (parsed.purpose === 'session') {
      check(login.parse(evidence).origin === origin && parsed.fields.origin === origin);
      title = 'Sign in to policies';
      warning = 'Read inventory and history only. Every change and live comparison needs its own approval.';
      facts.push(['Idle timeout', '30 minutes'], ['Maximum session', '8 hours']);
    } else {
      const edit = parsed.fields;
      const useCopy = edit.op === 'recover' || (edit.op === 'compare' && edit.target !== '-');
      const review = useCopy ? archive.parse(evidence) : context.parse(evidence);
      const nonce = 'issuer' in edit ? edit.serial : edit.nonce;
      check(policy_binding(origin, review.context, nonce) === edit.binding);
      if (edit.op !== 'logout') facts.push(['Vault key', edit.subject]);
      if (edit.revision) facts.push(['Revision', String(edit.revision)], ['Previous edit', edit.previous]);
      if ('issuer' in edit) {
        const window = pins.active.window;
        policy_window(time, window.start, window.issue_until);
        check(edit.issued_at >= window.start && edit.expires_at <= window.last_expiry &&
          (edit.discount_percent < 100 || pins.fees.allow_full_waiver));
        const bps = Math.ceil(pins.fees.base_rate_bps * (100 - edit.discount_percent) / 100);
        title = edit.op === 'create' ? 'Enroll and issue benefit' : 'Issue another benefit';
        warning = 'Signing immediately grants an irrevocable discount through expiry, even if saving fails. Earlier grants remain valid.';
        facts.push(['Actions', 'Open and Borrow'], ['Discount', edit.discount_percent + '%'],
          ['Resulting rate', bps + ' bps'], ['Payment floor', bps === 0 ? 'Waived' : pins.fees.minimum_sats + ' sats'],
          ['Issued', date(edit.issued_at)], ['Expires', date(edit.expires_at)]);
      } else {
        title = { compare: 'Compare quotes', stop: 'Stop enrollment', logout: 'Sign out', recover: 'Recover signed copy' }[edit.op];
        warning = effect[edit.op];
        if (edit.op === 'compare') {
          if (!useCopy) facts.push(['Pricing', 'Standard']);
          for (const peer of registryText(profile, edit.fleet, pins.active.publication.admins)) facts.push(['Recipient', peer]);
        }
        if (useCopy) {
          const { credential } = archive.parse(evidence);
          const grant = edit.op === 'recover' ? verify_archived_credential(pins, edit.subject, credential)
            : verify_policy_credential(pins, edit.subject, credential, time);
          check(grant.id === edit.target && (edit.op !== 'recover' || time.earliest >= grant.fields.submit_before));
          facts.push(['Credential ID', grant.id], ['Original issuer', grant.fields.issuer],
            ['Issued', date(grant.fields.issued_at)], ['Discount', grant.fields.discount_percent + '%'],
            ['Expires', date(grant.fields.expires_at)]);
          if (time.latest >= grant.fields.expires_at) facts.push(['Status', 'Archive only']);
        }
      }
    }
  }
  return { title, warning, facts, message, role, purpose: parsed.purpose } as const;
}

const highWater = new Map<string, number>();
/** The private time service receives no key, origin, proof, subject or action. */
async function clock(origin: string) {
  const start = Date.now();
  const response = await fetch(origin + '/utc', {
    redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(3000),
  });
  const size = response.headers.get('content-length');
  check(response.status === 200 && !response.redirected && !response.headers.has('content-encoding') &&
    response.headers.get('content-type') === 'application/json' && size && /^[1-9][0-9]{0,2}$/.test(size));
  const bytes = new Uint8Array(await response.arrayBuffer());
  check(bytes.length === Number(size));
  const sample = z.strictObject({ earliest: uint, latest: uint }).parse(parse_policy_json(bytes));
  const end = Date.now();
  check(end >= start && end - start <= 3000 && sample.latest >= sample.earliest);
  const time = { earliest: sample.earliest, latest: sample.latest + Math.ceil((end - start) / 1000) };
  check(time.earliest <= Math.ceil(end / 1000) && time.latest >= Math.floor(end / 1000));
  policy_window(time, highWater.get(origin) ?? 0, Number.MAX_SAFE_INTEGER + 1);
  highWater.set(origin, time.earliest);
  return time;
}

export function benefitInput(raw: unknown) {
  check(Buffer.byteLength(JSON.stringify(raw), 'utf8') <= 16384);
  return params.parse(raw);
}

export async function signBenefit(origin: string, raw: unknown) {
  const input = benefitInput(raw);
  const { network, message, address } = input;
  const expected = pinned(network);
  const snapshot = async () => {
    await assertSelectedNetwork(network);
    const account = await getActiveAccountKeySet(network);
    if ('release' in expected.profile) {
      const endpoint = networkProfile(network);
      const get = async (url: string) => {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000), cache: 'no-store', redirect: 'error' });
        check(response.ok && !response.redirected);
        return response;
      };
      await recheck_named_issuer(expected.profile.release,
        async path => (await get(endpoint.validator_base_url + path)).json(),
        async height => (await (await get(endpoint.esplora_base_url + '/block-height/' + height)).text()).trim());
    }
    const sample = await clock(expected.profile.clock);
    const checked = Date.now();
    await assertSelectedNetwork(network);
    const current = await getActiveAccountKeySet(network);
    await assertSelectedNetwork(network);
    const elapsed = Date.now() - checked;
    check(elapsed >= 0 && elapsed <= 3000);
    const reviewed = review(origin, input, current, {
      earliest: sample.earliest, latest: sample.latest + Math.ceil(elapsed / 1000),
    }, expected);
    check(account.id === current.id && account.source === current.source &&
      account.record[reviewed.role].pubkey === current.record[reviewed.role].pubkey);
    return { current, reviewed };
  };
  const before = await snapshot();
  await confirmBenefit(before.reviewed);
  const { current, reviewed } = await snapshot();
  check(current.id === before.current.id && current.source === before.current.source &&
    JSON.stringify(reviewed) === JSON.stringify(before.reviewed));
  const { signature, messageHash } = signBip322SimpleMessage({ keySet: current, role: reviewed.role, message });
  check(messageHash === policy_tagged_hash(message));
  verify_policy_proof(reviewed.purpose, { message, proof: 'smp' + signature });
  return { status: 'success' as const, result: { address, messageHash, signature, protocol: 'BIP322' as const } };
}
