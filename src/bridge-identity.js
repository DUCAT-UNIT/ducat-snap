// @ts-check
// Shared with the standalone mm-snap build loader, which only transpiles the entry config.
const { keccak_256 } = require('@noble/hashes/sha3');
const { bytesToHex, hexToBytes, utf8ToBytes } = require('@noble/hashes/utils');

/** @param {Uint8Array} input */
const hex = (input) => '0x' + bytesToHex(keccak_256(input));
/** @param {string} name */
const selector = (name) => hex(utf8ToBytes(name)).slice(0, 10);
/** @param {unknown} v @param {number} size */
const valid = (v, size) => typeof v === 'string' &&
  v.length === size + 2 && /^0x[a-f0-9]+$/u.test(v) && BigInt(v) > 0n;
/** @param {unknown} condition */
function validate(condition) {
  if (!condition) throw Error('Invalid public Bridge identity');
}

/** @param {import('./home-release').HomePin} input @param {boolean} development */
function verifyPin(input, development) {
  const local = input.network === 'regtest';
  validate(local ? development && input.instance === 'local' && input.chain === 1337 :
    input.network === 'mutinynet' && input.instance === 'mutiny-sepolia' && input.chain === 11155111);
  validate(Number.isSafeInteger(input.revision) && input.revision > 0 && valid(input.digest, 64));
  const genesis = local ? '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206'
    : '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6';
  validate(input.genesis === '0x' + genesis && /^[1-9][0-9]{0,19}:(0|[1-9][0-9]{0,9})$/u.test(input.rune));
  const [height, index] = input.rune.split(':').map(BigInt);
  validate(height < 2n ** 64n && index < 2n ** 32n);
  const endpoints = local ? /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u :
    /^https:\/\/[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}(?::[1-9][0-9]{0,4})?$/u;
  validate(endpoints.test(input.rpc) && !input.rpc.endsWith(':8089'));
  const addresses = new Set();
  /** @param {string} address @param {string} hash */
  function register(address, hash) {
    validate(valid(address, 40) && valid(hash, 64) && !addresses.has(address));
    addresses.add(address);
  }
  for (const contract of [input.token, input.controller]) {
    validate(Number.isSafeInteger(contract.creation_block) && contract.creation_block > 0 && valid(contract.creation_hash, 64));
    register(contract.address, contract.runtime_hash);
    register(contract.implementation, contract.implementation_hash);
  }
  if (input.usdc !== null) register(input.usdc.address, input.usdc.runtime_hash);
  // DUCAT/Deployment/1 uses fixed-width ABI words, including the raw
  // display-order Bitcoin genesis, never a chain-name-only identifier.
  /** @param {bigint} v */
  const pad = (v) => v.toString(16).padStart(64, '0');
  const bytes = hex(utf8ToBytes('DUCAT/Deployment/1')).slice(2) + pad(BigInt(input.chain)) +
    pad(BigInt(input.token.address)) + genesis + pad(height) + pad(index);
  validate(input.deployment === hex(hexToBytes(bytes)));
  return input;
}

module.exports = { verifyPin, hex, selector };
