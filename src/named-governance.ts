/** Signs a reviewed named governance or recovery Taproot leaf. */
import { named_recovery_cutoff, read_named_signing_view, create_named_governance_script, review_named_governance_publication, review_named_recovery_publication } from '@ducat-unit/core/lib';
import { payments, Transaction } from 'bitcoinjs-lib';
import { tapleafHash } from 'bitcoinjs-lib/src/payments/bip341';
import { Buffer } from 'buffer';

import { signingNode } from './governance-signer';
import { confirmNamedGovernanceReveal } from './confirmations';
import { ducatError } from './errors';
import { getEffectiveNetworkProfile } from './network-profiles';
import { assertSelectedNetwork } from './network-selection';
import { parsePsbt, toSigner } from './psbt';
import type { DeploymentId } from './types';

const LEAF_VERSION = 0xc0;
const REVEAL_SIGHASH = Transaction.SIGHASH_SINGLE | Transaction.SIGHASH_ANYONECANPAY;
const FINAL_SEQUENCE = 0xffffffff;
const BODY_HEX_LIMIT = 8_000_000;
const HASH = /^[0-9a-f]{64}$/u;
const DOMAIN = /^[0-9a-f]{40}$/u;
const FUNDING_KEY = /^(02|03)[0-9a-f]{64}$/u;

function refuse(reason: string): never {
  throw ducatError('INVALID_PARAMS', reason);
}

/** Signing reads go directly to the wallet's configured validator. */
export async function readSigningState(network: DeploymentId, cutoff?: { publication: string; amendment: string | null }) {
  const profile = await getEffectiveNetworkProfile(network);
  const snapshot = await read_named_signing_view(async path => {
    const response = await fetch(profile.validator_base_url + path, {
      signal: AbortSignal.timeout(5_000), cache: 'no-store', redirect: 'error',
    });
    if (!response.ok) refuse('The configured validator could not verify named governance.');
    return response.json();
  }, profile.expected_validator_chain_network, cutoff);
  return { ...snapshot, profile };
}

export async function signNamedGovernanceReveal(origin: string, network: DeploymentId, params: Record<string, unknown>, recovery = false) {
  const { media, bodyHex, bodySha256, domain, publication, amendment, signer, authority,
    role, fundingPubkey, commitTxid, expectedFeeSats, psbt } = params;
  if (typeof authority !== 'string' || !HASH.test(authority) || (media !== 'application/cbor' && media !== 'application/json') || typeof bodyHex !== 'string' ||
      bodyHex.length > BODY_HEX_LIMIT || !/^(?:[0-9a-f]{2})+(?![\s\S])/u.test(bodyHex) ||
      typeof bodySha256 !== 'string' || !HASH.test(bodySha256) || typeof domain !== 'string' || !DOMAIN.test(domain) ||
      typeof publication !== 'string' || !HASH.test(publication) ||
      (amendment !== null && (typeof amendment !== 'string' || !HASH.test(amendment))) ||
      typeof signer !== 'string' || !HASH.test(signer) || typeof fundingPubkey !== 'string' || !FUNDING_KEY.test(fundingPubkey) ||
      typeof commitTxid !== 'string' || !HASH.test(commitTxid) || typeof psbt !== 'string' ||
      typeof expectedFeeSats !== 'number' || !Number.isSafeInteger(expectedFeeSats) || expectedFeeSats < 1) {
    refuse('A reveal requires reviewed publication bytes, the outgoing head, a signer, a funding key and an exact fee.');
  }

  const body = Buffer.from(bodyHex, 'hex');
  const reviewAuthority = async () => {
    try {
      const cutoff = recovery ? named_recovery_cutoff(media, body) : undefined;
      const { view, projection, profile } = await readSigningState(network, cutoff);
      const request = {
        media, body, body_sha256: bodySha256, network: profile.expected_validator_chain_network,
        domain, publication, amendment, signer,
      } as const;
      const review = recovery ? review_named_recovery_publication(request, view, projection) : review_named_governance_publication(request, view);
      if (review.authority !== authority) refuse('The exact review differs from the validator or wallet. Review it again.');
      return review;
    } catch (error) {
      refuse(error instanceof Error && error.name !== 'ZodError'
        ? error.message : 'The publication or named governance view is malformed.');
    }
  };
  const script = Buffer.from(create_named_governance_script(signer, domain, media, body), 'hex');
  const leaf = { output: script, version: LEAF_VERSION };
  const carrier = payments.p2tr({
    internalPubkey: Buffer.from(signer, 'hex'), scriptTree: leaf, redeem: { output: script, redeemVersion: LEAF_VERSION },
  });
  const wallet = payments.p2wpkh({ pubkey: Buffer.from(fundingPubkey, 'hex') });
  const tx = parsePsbt(psbt, network);
  const outpoint = tx.txInputs[0];
  const destination = tx.txOutputs[0];
  const input = tx.data.inputs[0];
  const tapscript = input?.tapLeafScript?.[0];
  if (tx.version !== 2 || tx.locktime !== 0 || tx.inputCount !== 1 || tx.txOutputs.length !== 1 ||
      outpoint.sequence !== FINAL_SEQUENCE || outpoint.index !== 0 ||
      Buffer.from(outpoint.hash).reverse().toString('hex') !== commitTxid ||
      !input.nonWitnessUtxo || !input.witnessUtxo || !input.witnessUtxo.script.equals(carrier.output!) ||
      input.sighashType !== REVEAL_SIGHASH || input.finalScriptSig || input.finalScriptWitness ||
      input.partialSig?.length || input.tapKeySig || input.tapScriptSig?.length ||
      input.tapLeafScript?.length !== 1 || !tapscript || tapscript.leafVersion !== LEAF_VERSION ||
      !tapscript.script.equals(script) || !tapscript.controlBlock.equals(carrier.witness!.at(-1)!) ||
      !destination.script.equals(wallet.output!) || destination.value < 1 ||
      input.witnessUtxo.value - destination.value !== expectedFeeSats) {
    refuse('The reveal PSBT differs from the reviewed carrier, funding return or fee.');
  }

  const commit = Transaction.fromBuffer(input.nonWitnessUtxo);
  if (commit.getId() !== commitTxid || !commit.outs[0]?.script.equals(carrier.output!) ||
      commit.outs[0].value !== input.witnessUtxo.value) {
    refuse('The reveal input does not match its committed previous output.');
  }

  if (!await signingNode(network, signer, role)) {
    throw ducatError('UNMANAGED_ADDRESS', 'The selected role does not manage the named governance reveal key.');
  }
  const reviewed = await reviewAuthority();
  await confirmNamedGovernanceReveal({
    origin, network, media, bodySha256, signer, fundingPubkey, commitTxid,
    fee: expectedFeeSats, returned: destination.value, review: reviewed,
  });
  await assertSelectedNetwork(network);
  if ((await reviewAuthority()).authority !== reviewed.authority) {
    refuse('Named governance changed while you reviewed this reveal.');
  }
  const node = await signingNode(network, signer, role);
  if (!node) throw ducatError('UNMANAGED_ADDRESS', 'The governance signing key changed during approval.');
  tx.signTaprootInput(0, toSigner(node), tapleafHash(leaf), [REVEAL_SIGHASH]);
  return { psbt: tx.toBase64() };
}
