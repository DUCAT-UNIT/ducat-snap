/** Independent review of an Admin fanout. No app labels enter this decoder. */
import type { Psbt } from 'bitcoinjs-lib';
import { Buffer } from 'buffer';
import { SYMBOLS } from '@ducat-unit/core/const';
import { read_named_distribution_genesis, verify_named_distribution, verify_v1_publication, v1_publication_identity, parse_tx_data, parse_witness_commits, derive_p2tr_script, encode_sequence, get_reserve_pubkey,
  get_anchor_id, get_proto_contract_id, verify_proto_profile } from '@ducat-unit/core/lib';
import { artifactPolicy } from './artifact-policy';
import reviewed from './publications.json';
import { ducatError } from './errors';
import type { DeploymentProfile } from './network-profiles';
import type { PsbtSummary, WalletInventoryResponse } from './types';
import { unitEdicts } from './vault-evidence';

function rejectDistribution(): never {
  throw ducatError('WALLET_DATA_MISMATCH', 'Cannot verify the UNIT reserve distribution. Check the contract, inputs, allocations and change.');
}
function check(condition: unknown): asserts condition {
  if (!condition) rejectDistribution();
}
function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function amount(value: unknown): string {
  check((typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    || (typeof value === 'string' && /^(0|[1-9][0-9]{0,38})$/u.test(value)));
  return String(value);
}
function formatUnits(value: bigint, div: number) {
  const digits = value.toString().padStart(div + 1, '0');
  return div ? digits.slice(0, -div) + '.' + digits.slice(-div) : digits;
}

export async function verifyDistribution(psbt: Psbt, summary: PsbtSummary, inventory: WalletInventoryResponse,
  profile: DeploymentProfile, fetchImpl: typeof fetch): Promise<void> {
  const source = summary.unitInputs.find(row => row.classification !== 'active');
  // Metadata code 102 marks a UNIT input. A missing inventory row must not
  // downgrade a fanout to the generic Bitcoin approval.
  const sequence = encode_sequence({ type: 'metadata', code: SYMBOLS.CODE.ASSET.UNIT, version: 0 });
  const candidate = psbt.txInputs[0]?.sequence === sequence
    && summary.outputs?.some(output => output.scriptHex.startsWith('6a5d'))
    && summary.signedInputs?.some(input => input.role === 'runes' && input.index === 0)
    && !summary.unitInputs.some(row => row.outpoint === summary.inputs?.[0].outpoint && row.classification === 'active');
  if (!source && !candidate) return;
  check(source && summary.unitInputs.length === 1 && source.classification === 'reserved'
    && source.outpoint === summary.inputs?.[0].outpoint && source.coinId === source.outpoint && source.activeAmount === '0'
    && source.assetId === inventory.assetId && psbt.version === 2 && psbt.locktime === 0
    && summary.inputCount >= 2 && summary.signedInputs.length === summary.inputCount && !summary.vaultUpdates.length
    && summary.feeSats !== null && summary.feeSats > 0 && Number.isSafeInteger(summary.feeSats));
  const signal = AbortSignal.timeout(12_000);
  async function read(base: string, path: string, fee = false, text = false): Promise<unknown> {
    const response = await fetchImpl(base + path, { signal, redirect: 'error', cache: 'no-store' });
    if (fee && response.status === 404 && (await response.text()).trim() === 'coin not found') {
      return { assets: [], commits: [], vault: null };
    }
    check(response.ok);
    return text ? (await response.text()).trim() : response.json();
  }
  const validator = profile.validator_base_url;
  const explorer = profile.esplora_base_url;
  async function tip() {
    const [indexed, hash, height] = await Promise.all([
      read(validator, '/api/height'), read(explorer, '/blocks/tip/hash', false, true),
      read(explorer, '/blocks/tip/height', false, true),
    ]);
    const state = object(indexed);
    check(state.synced === true && typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash)
      && state.scanned_hash === hash && state.remote_height === state.scanned_height && amount(state.scanned_height) === height);
    return { hash, height: Number(height) };
  }
  const start = await tip();
  const current = object(await read(validator, '/api/proto/latest'));
  verify_proto_profile(current);
  const unit = current.proto_terms.filter(term => term.key === SYMBOLS.TERM.VAULT.UNIT_ASSET_ID);
  const assets = current.proto_assets.filter(asset => asset.id === source.assetId);
  const admin = inventory.account.runes.pubkey;
  const network = current.chain_network;
  let pin: Record<string, unknown>;
  if (profile.id === 'regtest') {
    // This endpoint is provisioned only by the supervised regtest harness.
    // Never use an endpoint override, website parameter or the validator for this pin.
    if (process.env.DUCAT_SNAP_ARTIFACT_POLICY === 'development') {
      check(network === 'regtest' && artifactPolicy().policy === 'development');
      pin = object(await read('http://localhost:18086', '/publication'));
    } else {
      rejectDistribution();
    }
  } else {
    check(network === 'main' || network === 'mutiny');
    pin = object((reviewed as Record<string, unknown>)[profile.id]);
  }
  check(network === profile.expected_validator_chain_network && current.chain_height === start.height && assets.length === 1);
  let authority: string | undefined;
  let rotation: NonNullable<PsbtSummary['distribution']>['rotation'];
  if (current.named_economics) {
    const body = await read_named_distribution_genesis(pin, async path => {
      const value = await read(explorer, path, false, true);
      check(typeof value === 'string');
      return value;
    });
    const observed = await read(validator, '/api/proto/named-governance');
    const verified = verify_named_distribution(pin, body, current, observed, start);
    check(verified.unit_asset_id === source.assetId);
    if (!verified.admins.includes(admin)) {
      rotation = verified.rotations.find(pair => pair.from === admin);
      check(rotation);
    }
    authority = verified.binding;
  } else if (process.env.DUCAT_SNAP_ARTIFACT_POLICY === 'development') {
    // Legacy evidence is confined to the disposable regression deployment.
    check(profile.id === 'regtest' && artifactPolicy().policy === 'development');
    get_reserve_pubkey(current.proto_terms);
    check(current.contract_id === get_proto_contract_id(current) && current.contract_txid === current.anchor_txid
      && current.contract_index === current.anchor_index && current.contract_height === current.anchor_height);
    const selection = v1_publication_identity.safeParse(pin);
    check(selection.success);
    const identity = selection.data;
    const block = await read(explorer, '/block-height/' + identity.anchor_height, false, true);
    check(typeof block === 'string' && /^[0-9a-f]{64}$/u.test(block));
    const [txid, hex] = await Promise.all([
      read(explorer, '/block/' + block + '/txid/' + identity.anchor_index, false, true),
      read(explorer, '/tx/' + identity.anchor_txid + '/hex', false, true),
    ]);
    check(txid === identity.anchor_txid && typeof hex === 'string');
    const reveal = parse_tx_data(hex);
    const commits = parse_witness_commits(reveal).filter(c => c.seq_code === SYMBOLS.CODE.DATA.ANCHOR);
    const [commit] = commits;
    check(reveal.txid === txid && commits.length === 1 && commit.seq_version === 0 &&
      (commit.commit_ref === null || commit.commit_ref === identity.domain_hash) &&
      commit.mimetype === 'application/json' && commit.content !== null);
    let verified;
    try {
      verified = verify_v1_publication(identity, Buffer.from(commit.content, 'utf8'), current);
    } catch {
      throw ducatError('WALLET_DATA_MISMATCH', 'Cannot verify the selected publication and its Admin keys.');
    }
    check(verified.admins.includes(admin) && verified.unit_asset_id === source.assetId);
    check(current.chain_network === profile.expected_validator_chain_network && current.chain_height === start.height
      && get_anchor_id(current.anchor_height, current.anchor_index, current.anchor_txid) === current.anchor_id
      && unit.length === 1 && unit[0].group === SYMBOLS.STORE.VAULT
      && unit[0].value.length === 1 && unit[0].value[0] === source.assetId && assets.length === 1);
  } else {
    rejectDistribution();
  }
  const div = assets[0].div;
  check(Number.isInteger(div) && div >= 0 && div <= 8);
  const script = derive_p2tr_script(admin);
  const outputs = summary.outputs;
  const edicts = unitEdicts(outputs, source.assetId, true);
  check(edicts?.length && outputs[0].scriptHex === script && outputs[0].valueSats > 0);
  const stone = edicts.length + 1;
  const change = outputs[stone + 1];
  check(outputs.length === stone + 1 + Number(Boolean(change)) && outputs[stone]?.scriptHex.startsWith('6a5d')
    && outputs[stone].valueSats === 0 && (!change || (change.valueSats > 0 && change.address === inventory.account.sats.address)));
  let total = 0n;
  const allocations = edicts.map(({ outputIndex, amount: units }, index) => {
    const output = outputs[outputIndex];
    check(outputIndex === index + 1 && units > 0n && units === edicts[0].amount
      && output.address === outputs[1].address && /^5120[0-9a-f]{64}$/u.test(output.scriptHex)
      && (rotation ? output.valueSats > 0 && output.scriptHex === derive_p2tr_script(rotation.to)
        : output.valueSats === outputs[0].valueSats));
    total += units;
    return { address: output.address, output: outputIndex, units: formatUnits(units, div) };
  });
  const balance = BigInt(amount(source.reservedAmount));
  if (rotation) {
    check(edicts.length === 1 && total === balance && outputs[0].valueSats === psbt.data.inputs[0].witnessUtxo?.value);
  } else check(total < balance);

  // Address inventories do not rule out a vault, commit or second asset.
  // Recheck every exact coin, including BTC funding, at one indexed tip.
  for (const [index, input] of psbt.txInputs.entries()) {
    const txid = Buffer.from(input.hash).reverse().toString('hex');
    const outpoint = txid + ':' + input.index;
    const signed = summary.signedInputs.find(row => row.index === index);
    const witness = psbt.data.inputs[index].witnessUtxo;
    const fee = index > 0;
    check(witness && signed?.verification === 'matched-account-output' && signed.role === (fee ? 'sats' : 'runes')
      && input.sequence === (fee ? 0xffffffff : sequence)
      && (fee ? inventory.btcUtxos.some(row => row.txid === txid && row.vout === input.index)
        : witness.script.toString('hex') === script));
    const [transaction, spend, coin] = await Promise.all([
      read(explorer, '/tx/' + txid), read(explorer, '/tx/' + txid + '/outspend/' + input.index),
      read(validator, '/api/coin/' + encodeURIComponent(outpoint), fee),
    ]);
    const tx = object(transaction);
    const status = object(tx.status);
    check(tx.txid === txid && Array.isArray(tx.vout) && status.confirmed === true
      && Number(amount(status.block_height)) <= start.height && typeof status.block_hash === 'string'
      && /^[0-9a-f]{64}$/u.test(status.block_hash)
      && status.block_hash === await read(explorer, '/block-height/' + status.block_height, false, true)
      && object(spend).spent === false);
    const output = object(tx.vout[input.index]);
    check(output.value === witness.value && output.scriptpubkey === witness.script.toString('hex'));
    const info = object(coin);
    check(info.vault === null && Array.isArray(info.commits) && info.commits.length === 0
      && Array.isArray(info.assets) && info.assets.length === Number(!fee));
    if (!fee) {
      const row = object(info.assets[0]);
      check(row.coin_id === outpoint && row.coin_script === script && amount(row.coin_value) === String(witness.value)
        && row.asset_id === source.assetId && amount(row.asset_balance) === '0' && amount(row.asset_reserve) === balance.toString());
    }
  }
  const end = await tip();
  check(start.hash === end.hash && start.height === end.height);
  summary.distribution = {
    ...(authority && { authority }), ...(rotation && { rotation }),
    assetId: source.assetId, source: source.outpoint, allocations, distributed: formatUnits(total, div),
    reserveChange: formatUnits(balance - total, div), btcChangeSats: change?.valueSats ?? 0,
  };
}
