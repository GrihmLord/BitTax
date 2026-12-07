# Offline workspace audit

Audit date 2026-12-03. Baseline 6bdb856.

This review followed transaction data from CSV ingestion through lot selection, reporting, renderer state, IPC and the on-disk vault. It also reviewed the local build, dependency boundary and Electron session policy. The baseline passed 184 unit tests and nine smoke scenarios.

| Priority | Finding | Treatment |
| --- | --- | --- |
| High | Delayed saves captured mutable demo state, could outlive clear, and hid failed writes. A failed load left the renderer able to overwrite existing data. | Submit snapshots immediately, show the save outcome, isolate demo state and preserve unreadable vaults pending an explicit clear. |
| High | Vault writes shared a temporary filename and could race with clear. A Linux weak storage backend could be accepted. | Serialise operations, bound file reads, use a private unique temporary file and atomic replacement, and require a supported OS keystore. Keep reading existing version 1 vaults at the same path. |
| High | A CSV replaced the working history before it passed the engine. Imports could also silently discard another asset and hide the skipped-row warnings. | Stage candidate results, retain holdings in unmentioned assets, keep line-level warnings visible, and confirm replacement. |
| High | The selected tax year changed the rate table while the estimate and filing export still included other years' disposals. | Use the selected year for the estimate and Form 8949 export. Match lots against the complete ledger and keep working papers full-history. |
| Medium | Rounding proceeds independently could give one lot negative proceeds on a positive-proceeds sale. Rounded unit basis also distorted HIFO ranking. | Allocate proceeds using cumulative rounding and compare exact basis ratios. |
| Medium | CSV date, currency, quote, precision and ID validation allowed ambiguous or unworkable records to reach the ledger. | Share engine validation, report physical lines, check currency and grouping, and disambiguate ID collisions without moving annotations to unrelated trades. |
| Medium | The aggregate unrealised return could subtract the basis of assets with missing prices. | Show aggregate unrealised gain and ROI when every holding has a mark price. |
| Medium | Syntax checks covered five entry points and dev/test files relied on Node's implicit module detection. | Declare module boundaries, check source syntax across the repo, and run core, renderer and main-process tests through one entry point. |

## Desktop and storage follow-up

| Priority | Finding | Treatment |
| --- | --- | --- |
| High | A structurally valid vault could contain a history the calculation engine could not read. There was no recovery workflow inside the app. | Run ledger validation at the main-process storage boundary. Export the latest committed ciphertext and validate the selected archive before requesting a restore. |
| High | The 8949-style layout put a date placeholder and estimated basis into rows with missing acquisitions. | Keep known proceeds visible and leave unsupported filing fields blank. Flag incomplete basis in the workspace estimate and preserve the review data in working papers. |
| High | The modeled loss limit omitted the separate-filer amount. | Correct the cap and pin the estimate rates and thresholds to the cited sources. [Reporting research](offline-reporting-research.md) |
| Medium | The original control strip exposed every feature at once and wide tables crowded the window. | Put actions in the relevant views, add keyboard-operable navigation, and page disposal and lot rows while preserving the full ledger. [WAI-ARIA tabs guidance](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/) |
| Medium | The development preview and native app had no clearly separated verification path. | Add a test-only loopback preview with no privileged bridge. Keep Electron startup and OS-keystore validation in the isolated desktop smoke test. |

## Remaining product work

- Rate tables cover 2024–2026 and are tied to primary sources. Full worksheet coverage, broker statement reconciliation, and filing-product qualification remain separate work. [Reporting research](offline-reporting-research.md)
- The optional wash-sale model is single-pass. Its handling of pre-sale inventory and partial-lot holding periods needs an independently validated accounting design.
- The CSV ledger models buys and sales. Wallet/account provenance, actual Bitcoin outpoints, transfers, and valuation of fees paid in another asset need a richer local transaction model. Coin-control freezes affect BitTax's lot selection.
- Large ledgers and watch-only derivation run synchronously. Tests exercised current limits. A worker or an indexed ledger needs performance and correctness comparisons on representative histories.
- Vault backups depend on the original OS keystore. Cross-device and cross-account recovery need a portable encrypted format. Electron also plans to remove the synchronous safeStorage API in version 46, so test a version-compatible migration before upgrading to that runtime. [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)
