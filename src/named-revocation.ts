/** Reviews and signs one standalone named credential revocation. */
import { named_governance_revocation_script, review_named_governance_revocation } from '@ducat-unit/core/lib';
import { crypto, Psbt, Transaction } from 'bitcoinjs-lib';
import { Buffer } from 'buffer';

import { readSigningState } from './named-governance';
import { getState, updateStateField } from './state';
import { confirmNamedRelease, confirmNamedRevocation, promptNamedRevocationSecret } from './confirmations';
import { ducatError } from './errors';
import { getActiveAccountKeySet } from './key-overrides';
import { getEffectiveNetworkProfile } from './network-profiles';
import { assertSelectedNetwork } from './network-selection';
import { bitcoinNetwork, bitcoinNetworkForDeployment } from './networks';
import { parsePsbt, preparePsbtForSigning, signPreparedPsbt } from './psbt';
import { createPsbtVerificationContext } from './psbt-verification';
import type { DeploymentId } from './types';
import { invalidateWalletInventory } from './wallet-inventory';

const commitment = /^[0-9a-f]{40}(?![\s\S])/u;
const digest = /^[0-9a-f]{64}(?![\s\S])/u;
const compressed = /^(02|03)[0-9a-f]{64}(?![\s\S])/u;

function refuse(message: string): never {
  throw ducatError('INVALID_PARAMS', message);
}

const operationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;
const active = new Set<string>();
const hash = (value: unknown) => crypto.sha256(Buffer.from(JSON.stringify(value))).toString('hex');

function referenceKey(origin: string, network: DeploymentId, reference: unknown) {
  if (typeof reference !== 'string' || !operationPattern.test(reference)) refuse('A saved revocation reference is required.');
  return hash(['ducat/revocation/1', origin, network, reference]);
}

async function lookup(network: DeploymentId, txid: string) {
  const profile = await getEffectiveNetworkProfile(network);
  try {
    const response = await fetch(profile.esplora_base_url + '/tx/' + txid + '/status',
      { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (response.status === 404) return 'missing';
    if (response.ok && typeof (await response.json())?.confirmed === 'boolean') return 'seen';
  } catch { /* Absence requires an explicit not-found response. */ }
  return 'unknown';
}

/** The signer durably remembers only the reviewed intent and transaction IDs.
 * A lost response, disconnect or reorg never turns into automatic resubmission. */
export async function getNamedRevocation(origin: string, network: DeploymentId, reference: unknown): Promise<
  { reference: string; state: string } | { reference: string; state: string; txid: string; wtxid: string }
> {
  if (typeof reference !== 'string') refuse('A saved revocation reference is required.');
  const key = referenceKey(origin, network, reference);
  const entry = (await getState()).revocationReleases?.[key];
  if (!entry) return { reference, state: active.has(key) ? 'pending' : 'no_release' };
  const { txid, wtxid } = entry;
  return { reference, state: await lookup(network, txid), txid, wtxid };
}

export async function signNamedRevocation(origin: string, network: DeploymentId, params: Record<string, unknown>, retry = false) {
  const key = referenceKey(origin, network, params.reference);
  if (active.has(key)) refuse('This revocation is already in progress.');
  active.add(key);
  try {
    return await signAndRelease(origin, network, params, key, retry);
  } finally {
    active.delete(key);
  }
}

async function signAndRelease(origin: string, network: DeploymentId, params: Record<string, unknown>, key: string, retry: boolean) {
  const { domain, revHash, authority, fundingPubkey, templatePsbt, expectedFeeSats } = params;
  if (typeof domain !== 'string' || !commitment.test(domain) || typeof revHash !== 'string' || !commitment.test(revHash) ||
      typeof authority !== 'string' || !digest.test(authority) || typeof fundingPubkey !== 'string' || !compressed.test(fundingPubkey) ||
      typeof templatePsbt !== 'string' || typeof expectedFeeSats !== 'number' || !Number.isSafeInteger(expectedFeeSats) || expectedFeeSats < 1) {
    refuse('A revocation requires a reviewed commitment, deployment, BTC funding key and exact fee.');
  }

  const reference = params.reference as string;
  const saved = (await getState()).revocationReleases?.[key];
  const initial = await getEffectiveNetworkProfile(network);
  const intent = hash([key, domain, revHash, authority, fundingPubkey, templatePsbt, expectedFeeSats,
    initial.esplora_base_url, initial.validator_base_url]);
  if (saved) {
    if (saved.intent !== intent) refuse('The saved revocation is bound to a different transaction.');
    const result = await getNamedRevocation(origin, network, reference);
    if (!retry || result.state !== 'missing') return result;
  } else if (retry) refuse('No released transaction exists for this reference.');

  const reviewAuthority = async () => {
    let review: ReturnType<typeof review_named_governance_revocation>;
    try {
      const { profile, view } = await readSigningState(network);
      if (profile.validator_base_url !== initial.validator_base_url || profile.esplora_base_url !== initial.esplora_base_url) {
        refuse('The selected validator or release destination changed.');
      }
      review = review_named_governance_revocation({ network: profile.expected_validator_chain_network, domain, rev_hash: revHash }, view);
    } catch {
      refuse('The affected credentials could not be verified.');
    }
    if (review.authority !== authority) refuse('The affected credentials changed after review.');
    return review;
  };

  const keySet = await getActiveAccountKeySet(network);
  if (keySet.record.sats.pubkey !== fundingPubkey) {
    throw ducatError('UNMANAGED_ADDRESS', 'Connect the reviewed BTC funding wallet.');
  }
  const template = parsePsbt(templatePsbt, network);
  const [mark, change] = template.txOutputs;
  const placeholder = Buffer.from(named_governance_revocation_script(domain, new Uint8Array(32)), 'hex');
  if (template.version !== 2 || template.locktime !== 0 || template.inputCount < 1 || template.inputCount > 80 ||
      !mark || mark.value !== 0 || !mark.script.equals(placeholder) || template.txOutputs.length > 2 ||
      (change && (!change.script.equals(keySet.satsOutputScript) || change.value < 294))) {
    refuse('The revocation PSBT differs from the reviewed data output or BTC return.');
  }

  let inputValue = 0;
  for (const [index, outpoint] of template.txInputs.entries()) {
    const input = template.data.inputs[index];
    const prevout = input.witnessUtxo;
    if (outpoint.sequence !== 0xffffffff || !prevout || !prevout.script.equals(keySet.satsOutputScript) ||
        !Number.isSafeInteger(prevout.value) || prevout.value <= 0 || input.nonWitnessUtxo || input.finalScriptSig ||
        input.finalScriptWitness || input.partialSig?.length ||
        (input.sighashType !== undefined && input.sighashType !== Transaction.SIGHASH_ALL)) {
      refuse('The standalone revocation requires unsigned BTC funding inputs from the reviewed wallet.');
    }
    inputValue += prevout.value;
  }
  if (!Number.isSafeInteger(inputValue) || inputValue - (change?.value ?? 0) !== expectedFeeSats) {
    refuse('The miner fee differs from the reviewed revocation.');
  }
  const signInputs = { [keySet.record.sats.address]: template.txInputs.map((_, index) => index) };
  const prepared = preparePsbtForSigning(templatePsbt, network, keySet, signInputs);
  const [review, verification] = await Promise.all([reviewAuthority(), createPsbtVerificationContext(network)]);
  await verification.verify(prepared.psbt, prepared.summary);

  const bytes = Buffer.from(await promptNamedRevocationSecret(revHash), 'hex');
  if (crypto.hash160(bytes).toString('hex') !== revHash) refuse('The entered secret does not match the reviewed revocation commitment.');
  const tx = new Psbt({ network: bitcoinNetwork(bitcoinNetworkForDeployment(network)) });
  for (const [index, outpoint] of template.txInputs.entries()) {
    tx.addInput({ ...outpoint, witnessUtxo: template.data.inputs[index].witnessUtxo! });
  }
  tx.addOutput({ script: Buffer.from(named_governance_revocation_script(domain, bytes), 'hex'), value: 0 });
  bytes.fill(0);
  if (change) tx.addOutput({ script: change.script, value: change.value });

  const approval = { origin, network, domain, review, revHash, fundingPubkey, fee: expectedFeeSats, change: change?.value ?? 0 };
  await confirmNamedRevocation(approval);
  const checkFunding = async () => {
    await assertSelectedNetwork(network);
    const current = await getActiveAccountKeySet(network);
    if (current.record.sats.pubkey !== fundingPubkey) throw ducatError('UNMANAGED_ADDRESS', 'The BTC funding wallet changed during approval.');
    const check = preparePsbtForSigning(templatePsbt, network, current, signInputs);
    await (await createPsbtVerificationContext(network)).verify(check.psbt, check.summary);
    await reviewAuthority();
    return current;
  };
  const current = await checkFunding();
  let signed: Transaction;
  try {
    signed = Psbt.fromBase64(signPreparedPsbt(tx, current, signInputs)).finalizeAllInputs().extractTransaction();
  } catch {
    refuse('Could not privately finalize the revocation.');
  }
  const txid = signed.getId();
  const wtxid = Buffer.from(signed.getHash(true)).reverse().toString('hex');
  function verifyRelease() {
    if (signed.version !== 2 || signed.locktime !== 0 || signed.ins.length !== template.inputCount ||
        signed.ins.some((input, i) => !input.hash.equals(template.txInputs[i].hash) ||
          input.index !== template.txInputs[i].index || input.sequence !== 0xffffffff ||
          input.script.length !== 0 || input.witness.length !== 2 || input.witness[0].at(-1) !== Transaction.SIGHASH_ALL ||
          input.witness[1].toString('hex') !== fundingPubkey) ||
        signed.outs.length !== template.txOutputs.length || signed.outs[0].value !== 0 ||
        !signed.outs[0].script.equals(tx.txOutputs[0].script) ||
        (change && (signed.outs[1].value !== change.value || !signed.outs[1].script.equals(change.script))) ||
        inputValue - signed.outs.reduce((sum, output) => sum + output.value, 0) !== expectedFeeSats ||
        (saved && (saved.txid !== txid || saved.wtxid !== wtxid))) {
      refuse('The signed revocation differs from its approved transaction.');
    }
  }
  verifyRelease();
  await confirmNamedRelease({ ...approval, reference, txid, retry, destination: initial.esplora_base_url });
  if (saved && await lookup(network, saved.txid) !== 'missing') return getNamedRevocation(origin, network, reference);
  await checkFunding();
  verifyRelease();

  // Record a possible disclosure before sending. No secret, PSBT or transaction
  // enters Snap storage. Retries require the backup again and both identical IDs.
  await updateStateField('revocationReleases', state => {
    const prior = state.revocationReleases?.[key];
    if (prior?.intent !== saved?.intent || prior?.wtxid !== saved?.wtxid) refuse('Reconcile the saved revocation first.');
    return { ...state.revocationReleases, [key]: { intent, txid, wtxid } };
  });
  invalidateWalletInventory(network);
  try {
    await fetch(initial.esplora_base_url + '/tx', {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: signed.toHex(),
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
  } catch { /* The release may have succeeded. Do not return server errors or bytes. */ }
  return { reference, txid, wtxid, state: await lookup(network, txid) };
}
