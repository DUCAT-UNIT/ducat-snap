// @ts-check
/** Project a reviewed, hashed browser release into a display-only Snap pin.
 * No branch, API credentials, file path or writer connection enters the bundle. */
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const { verifyPin } = require('../src/bridge-identity');

/** @param {boolean} development @param {NodeJS.ProcessEnv} [env] */
function bridgeRelease(development, env = process.env) {
  const file = env.DUCAT_SNAP_BRIDGE_RELEASE_FILE;
  const digest = env.DUCAT_SNAP_BRIDGE_RELEASE_SHA256;
  const rpc = env.DUCAT_SNAP_BRIDGE_RPC;
  if (env.DUCAT_SNAP_BRIDGE_PIN !== undefined) throw Error('Do not supply an inline Snap pin');
  if (file === undefined && digest === undefined && rpc === undefined) return '';
  if (!file || !isAbsolute(file) || !digest || !rpc) throw Error('Incomplete reviewed Bridge release');
  const raw = readFileSync(file);
  if (raw.length > 16384 || createHash('sha256').update(raw).digest('hex') !== digest) throw Error('Wrong Bridge release');
  const r = JSON.parse(raw.toString('utf8'));
  const c = r.config;
  if (JSON.stringify(r) !== raw.toString('utf8') || r.schema !== 'ducat/direct-browser@1' ||
      c.schema_version !== 1 || c.mode !== 'direct' || c.proxy !== r.token.address ||
      !['local-v1', 'dedicated-v1'].includes(r.writer) ||
      (c.chain_id === 1337 ? r.writer !== 'local-v1' || rpc !== r.anvil_rpc : r.anvil_rpc !== null) ||
      r.usdc !== null && r.usdc.decimals !== 6 || new URL(rpc).origin !== rpc) {
    throw Error('Incompatible Bridge release');
  }
  /** @param {import('../src/home-release').Token} v */
  const token = (v) => ({ address: v.address, runtime_hash: v.runtime_hash });
  /** @param {import('../src/home-release').Contract} v */
  const contract = (v) => ({
    ...token(v), creation_block: v.creation_block, creation_hash: v.creation_hash,
    implementation: v.implementation, implementation_hash: v.implementation_hash,
  });
  return JSON.stringify(verifyPin({
    digest: '0x' + digest, network: c.network_scope, instance: c.instance_selector, revision: c.manifest_revision,
    deployment: c.bridge_deployment_id, chain: c.chain_id, genesis: r.genesis, rune: r.rune, rpc,
    token: contract(r.token), controller: contract(r.controller), usdc: r.usdc === null ? null : token(r.usdc),
  }, development));
}

module.exports = { bridgeRelease };
