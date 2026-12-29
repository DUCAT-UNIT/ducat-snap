# Ducat Snap

A MetaMask snap for Bitcoin accounts and signing in the [Ducat](https://ducatprotocol.com) protocol.

It derives Bitcoin accounts from the user's MetaMask Secret Recovery Phrase, keeps the keys
inside MetaMask, and exposes a small JSON-RPC API to the Ducat web app for message signing,
complete wallet inventory and PSBT signing. The web app drives everything the user does — borrow,
repay, withdraw, and so on — and the snap handles account discovery and the MetaMask
confirmation prompts.

The production artifact supports exactly `mainnet` and `mutinynet`. The
role-neutral local development artifact adds `regtest`. Mainnet and Mutinynet use
separate production validator endpoints while retaining their existing Bitcoin
address, transaction, genesis, and wallet-derivation rules. Alpha-mainnet is retired;
there is no Alpha compatibility profile or fallback.

## What are snaps?

Snaps let developers extend MetaMask with capabilities it doesn't ship by default — like
support for non-EVM chains. They run in an isolated environment with a limited set of
permissions. See the [MetaMask Snaps docs](https://docs.metamask.io/snaps/) for more.

## Admin reserve review

Require `features.reserveDistributionReview` and `features.adminPublicationReview`
before requesting a reserve fanout. Live deployments require separately
reviewed entries in `src/publications.json`. Each selects a network, domain,
Bitcoin genesis, UNIT mint, deployment, media, exact reveal occurrence and
inscription body digest. Verify the active Admin key and generation against
the current named state. An empty file disables live distribution. The
development Snap obtains the regtest publication from the disposable
harness on loopback port 18086. Only that regression path accepts historical
numeric evidence. The named Treasury destination is a script, independent
of Admin authority.
The Snap uses `ducat_signPsbt`, verifies the selected deployment and confirmed
prevouts, and decodes allocations from the runestone. Compare the UNIT ID,
source, allocations, total, reserve and BTC change, and miner fee before
approval. Cancel on any discrepancy. Install Core `0.25.0-beta.5` from
GitHub Packages with read access and `npm ci`. The lockfile verifies the
exact archive used by the Snap.

## RPC methods

```
ducat_getAccounts({ network })
ducat_getCapabilities()
ducat_getNetwork()
ducat_getWalletInventory({ network })
ducat_signMessage({ network, address, message })
ducat_getAdminPubkeys({ network })
ducat_signNamedGovernanceReveal({ network, media, bodyHex, bodySha256, domain, publication, amendment, signer, role?, fundingPubkey, commitTxid, expectedFeeSats, psbt })
ducat_signNamedRecoveryReveal({ network, media, bodyHex, bodySha256, domain, publication, amendment, signer, role?, fundingPubkey, commitTxid, expectedFeeSats, psbt })
ducat_signNamedRevocation({ network, domain, revHash, authority, fundingPubkey, templatePsbt, expectedFeeSats })
ducat_signPsbt({ network, psbt, signInputs, context, recovery? })
ducat_signBatch({ network, entries, context })
ducat_switchNetwork({ network })
```

The named governance method signs the exact Taproot reveal for a proposal,
ballot or voted successor. It verifies the SHA-256 of the reviewed JSON or
CBOR bytes, the deployment and outgoing credential, and the confirmed target
information reported by the configured Validator. The confirmation shows the
signing seat, sponsor yes or ballot choices, activation rules and fee. Snap
rechecks the authority after approval and signs the leaf with BIP 341
`SIGHASH_SINGLE | SIGHASH_ANYONECANPAY` (`0x83`). A separate BTC wallet
supplies the commit and receives the reveal's remaining postage.

`ducat_signNamedRecoveryReveal` publishes a full contract marked `recovery: true`
without a voting header. Pass its exact parent and retained amendment in
`publication` and `amendment`. Snap verifies the deployment, continuing UNIT
identity, exact carrier and fees, and displays the publication key and the
references. The signer can publish without active outgoing credentials.
Each Validator operator independently verifies and selects the confirmed
candidate to apply it.

`ducat_signNamedRevocation` verifies a standalone revocation template against
the BTC funding wallet, trusted prevouts, exact miner fee and the configured
Validator's active credentials. Enter the 32-byte secret in MetaMask. Snap
checks its HASH160, shows all affected credentials and asks for confirmation.
It rechecks authority and signs the single Bitcoin transaction with the
funding key. The requesting app receives the signed transaction containing
the secret. Broadcast makes the secret public permanently.

The network-specific signing keys in Snap Home are distinct from the BTC
fee wallet. A role label selects a key. Its verified registration and
eligibility at the current head determine which actions it can authorize.

`ducat_getCapabilities()` reports `derivationScheme: "ducat-snap/v1"`.
The Snap requests the three final managed role nodes directly: sats at
`m/84'/<coin>'/0'/0/0`, UNIT at `m/86'/<coin>'/0'/0/0`, and vault at
`m/86'/<coin>'/0'/2/0`, where `<coin>` is `0` on Mainnet and `1` on
Mutinynet and Regtest. Ducat reserves role branch `2` for the vault client key;
standard branch `1` remains available for Bitcoin change addresses. Reinstalling
MetaMask from the same Secret Recovery Phrase recovers the same managed accounts
for this scheme. An imported key selected in Snap Home is an explicit override
and is not derived from this scheme.

The Snap owns one explicit deployment selection. New production installations default to
`mutinynet`. `ducat_getNetwork()` returns that selection; `ducat_switchNetwork()`
changes it only after a MetaMask-owned confirmation showing the requesting origin,
the From and To networks, the effective validator and Esplora origins, and the
signing-context warning. A same-network switch is a confirmation-free no-op.

Every deployment-sensitive method must exactly match the selected deployment. A mismatch
fails before account derivation, endpoint access, notifications, signing prompts, or
state mutation with `NETWORK_MISMATCH` details containing only `selectedNetwork` and
`requestedNetwork`. `features.explicitNetworkSelection` advertises this contract.
Legacy state with `lastNetwork` is migrated once to `selectedNetwork`; recent actions,
keys, endpoint overrides, and origin metadata for supported networks are preserved.
State belonging to removed `alpha-mainnet`, Signet, or Testnet4 Snap networks is
discarded rather than renamed or migrated into Mainnet.

The production artifact allows exactly these Ducat app origins:

```
https://app.ducatprotocol.com
https://dev.app.ducatprotocol.com
https://test.ducatprotocol.com
```

`localhost` and preview deployments are intentionally absent from the published
manifest. The development artifact replaces this list with exactly
`http://localhost:3000`, `http://frontend:3000`,
and `https://dev.app.ducatprotocol.com`; it does not
inherit other production origins. It contains
exactly `regtest`, `mainnet`, and `mutinynet`, defaults to `mutinynet`, and
disables debug and unprompted signing.
The test-only unprompted method refuses every deployment mapped to Bitcoin
mainnet before wallet state, endpoints, entropy, prompts, or signing are
touched. Ordinary signing remains prompted for every admitted deployment.

Infra builds the ignored development candidate under `.snap/dev`, gates it
while no server is running, and serves those frozen bytes only at
`local:http://localhost:8086`. Frontend and Admin are caller workflows of this
one local Snap; neither is an artifact-policy class. Production packaging stays
on the isolated production policy and contains no localhost or removed wallet
network authority. Production and development artifacts use the same separate
production defaults for Mainnet and Mutinynet; Regtest stays local.

From `ducat-infra`, use `make snap-down`, `make snap-install`, and
`make snap-check` before `make snap-serve`. Starting Admin does not build, start,
stop, or log the shared Snap. Snap install/update, key
import, funding, prompting, signing, and broadcast each remain separate
operator approvals. The bundled Mainnet profile requires the production
contract identity; an Alpha-configured validator is not compatible with it.

## Network Profiles and Endpoint Overrides

The Snap ships bundled network profiles in [`src/network-profiles.json`](src/network-profiles.json).
Each profile carries a canonical Snap network, the Bitcoin network used for
address, transaction, transport, and genesis mechanics, and the exact
`chain_network` value expected from its validator:

| Snap network | Validator URL | Required `chain_network` |
| --- | --- | --- |
| Mainnet | `https://validator-mainnet.prod.ducatprotocol.com` | `main` |
| Mutinynet | `https://validator-mutinynet.prod.ducatprotocol.com` | `mutiny` |

`main` is Ducat Core's production chain identity; `mainnet` remains the Snap's
wallet network name. The endpoint update does not change any `0.3.1` account
derivation paths. A failed production request does not fall back to a dev or
alpha validator.

Each validator must report its own network identity. Mainnet rejects Mutinynet
data, and neither profile falls back to the other network when unavailable.

Users can set validator and Esplora endpoint overrides from Snap Home. Overrides are
stored in Snap state and apply to complete wallet inventory and signing verification.
Existing explicit overrides remain selected; clear them in Settings to use
the bundled production defaults.
Dapps pass only
the target network name; they do not pass arbitrary endpoint URLs into signing or
inventory RPC calls. Remote overrides require HTTPS and are verified against the
selected Bitcoin network before they are stored. An override changes only the URL;
it cannot change the profile's expected validator identity. Plain HTTP is limited
to regtest loopback development.

Snap Home uses the same confirmed switch flow as website requests. Endpoint and key
forms re-read the selected network before changing network-scoped state, so a stale
Home screen cannot modify a different network.

## Development

For the local Flask connector, run `npm run preview:flask` and open
`http://localhost:3000` in the browser with MetaMask Flask installed. The
connector installs or updates `local:http://localhost:8086`. After source
changes, stop the preview server and run the command again, then reconnect
to load the rebuilt Snap. The server holds a verified snapshot of the bundle
and manifest, so it never serves mismatched files during a rebuild.

```bash
npm ci
npm run build        # mm-snap build -> dist/bundle.js
npm run manifest     # regenerate the manifest shasum
npm run serve        # serve the snap at http://localhost:8080
```

The `ducat-infra` local stack uses `make snap-check` to generate and validate
`.snap/dev`, then `make snap-serve` to serve the unchanged candidate. Localhost
origins and the development bundle shasum are written only to that ignored
runtime; the tracked manifest remains the production HTTPS policy. Development preparation rejects missing, duplicate,
credential-bearing, path-bearing, query-bearing, fragment-bearing, and malformed
origin entries instead of extending the production list.

Before opening a PR:

```bash
npm run type-check
npm test
npm run verify:harness   # MetaMask simulation harness (accounts, signing, BitVM3)
```

Point the frontend at the local build with `NEXT_PUBLIC_DUCAT_SNAP_ID="local:http://localhost:8080"`,
or at the published package with `NEXT_PUBLIC_DUCAT_SNAP_ID="npm:@ducat-unit/wallet-snap"`.

## Home and confirmation screens

Snap Home displays BTC, UNIT, and the permitted MetaMask ETH account, with
Bitcoin, UNIT, ETH, wUNIT, and USDC balances. Opening Home checks existing ETH
account access without prompting. Choose **Connect ETH** to request missing
access. Home waits up to two seconds for optional display data. Slow balances
remain unavailable until the next refresh. Settings and the Bitcoin key editor
work without ETH access, prices or balance services.

Ethereum balances follow the selected Snap network. Mainnet supports ETH
and USDC only. Without a reviewed release, Sepolia supports ETH only and
regtest performs no EVM reads. For direct V1 the Snap checks the account,
chain, creation blocks, runtime code, proxy implementations, connected
controller and token metadata before displaying balances at a fresh block.
100 raw wUNIT displays as 1.00 wUNIT. When configured, 1000000 raw USDC
displays as 1.00 USDC. Quotes and balances are display-only. Bitcoin
signing has independent checks.

### Optional direct test release

Supply all three build inputs from the approved release record or omit
all three to disable the Bridge. Use an absolute path to the compact
public browser release for `DUCAT_SNAP_BRIDGE_RELEASE_FILE`, its reviewed
lowercase SHA-256 without a prefix for `DUCAT_SNAP_BRIDGE_RELEASE_SHA256`
and a credential-free RPC origin for `DUCAT_SNAP_BRIDGE_RPC`. Only the
development build permits the exact Anvil 1337 loopback endpoint from
the release. Mutinynet requires Sepolia and HTTPS. Never put a private
RPC key, tester token or receive branch in these inputs. Verify the
bundle shasum and compare the installed `ducat_getCapabilities` field
`bridgeRelease` against the browser digest including the `0x` prefix.
A missing or stale match disables direct actions. The build grants no
permission to publish, install, update or operate a deployment.

Settings contains the network selector, Bitcoin key override, and endpoint
editors. Copy fields and editing controls use native Snap components.
Vault confirmations show the action amount, destination, and verified
before/after values. Transaction sections start collapsed; full addresses
remain in Addresses & signing details. Raw UNIT inventory and app metadata
sections are omitted from confirmations. Input ownership, previous-output,
network, fee, and signing checks still run independently of these displays.
Vault comparison metadata remains internal to the Snap; the public wallet
inventory RPC retains its existing response shape for compatible apps.

## Security

Keys, child keys, WIFs, and raw entropy never leave the snap. The manifest grants entropy access
only at the six complete `ducat-snap/v1` role paths. Only derived Ducat accounts are
signed for (with a Snap Home imported-key override taking precedence when present), only the
explicit `signInputs` indexes are signed, and every signing path requires a
MetaMask confirmation in the production artifact. Frontend-supplied context is treated as untrusted display metadata — the
parsed PSBT plus fresh Snap-owned wallet/prevout evidence is the source of truth for what's actually
signed. Websites construct and broadcast transactions. Taproot vault inputs must carry a
Ducat cosign tapleaf whose control block recomputes to the prevout output key.

The third-party security audit (Sayfer) is in [`docs/audit.pdf`](docs/audit.pdf).

## License

See [LICENSE](LICENSE).

## Vault recovery review

`features.vaultRecoveryReview` advertises prompted V3 recovery review. Repair
signing decodes the target, protocol domain, replacement owner, guardians,
encoded debt and collateral. The owner must be this Snap's vault key.
Funding alone does not grant ownership. The ordinary prevout, fee, destination
and input-ownership checks still apply.

For a return, pass `recovery: {action: "return", parentTx: "<exact raw parent>"}`
to `ducat_signPsbt`. The Snap verifies the parent's recovery message and designated
output, actual owner/guardian leaf, exact prevout and the selected BTC-account
destination. After a same-domain replacement require a fresh review under the
selected publication and reconstructed ledger. An earlier approval cannot
authorize a return. No return is permitted through batch or unprompted signing.

The prompt explicitly distinguishes encoded consistency from external ledger
claims. Snap does not attest accepted debt, the winning repair or current return
eligibility; the application and production Guardian must verify those facts.
No new signing method, backend key or metadata-verification bypass is introduced.

### Signed vault benefits

The capability `features.vaultBenefitV1` describes a strict variant of
`ducat_signMessage`. The policy message format is V2 and binds the
selected publication. It requires a single canonical ASCII policy message
and its purpose-specific `benefitReview`. Login, grant and command use
the current UNIT role. One-time collection uses the vault role, including
when both Taproot addresses coincide. The RPC still returns bare BIP-322
Simple base64. The client prefixes it once with `smp` for the policy API.

[Deployment pins](src/benefit-deployments.json) are separate for each
artifact and raw deployment. Both maps are deliberately empty pending
review. Missing pins disable approvals. Pin the public contract, fee
terms, Guardian and Admin contract membership, issuer windows, registry, approved
operator and wallet origins, audience and authenticated clock separately.
Keep the operator on a dedicated HTTPS origin. Approval of these pins
and the artifact allowlist are separate from enabling the Admin service.
The clock must serve fresh bounded UTC seconds at `/utc` over HTTPS.
A mismatch, stale interval or unavailable clock prevents approval.
The Snap rechecks the selected network, account role, artifact and
entire deployment profile after confirmation, including the clock
origin. Generic signing rejects current benefit purposes and retired
management, Guardian key policy and fee allowance messages.
