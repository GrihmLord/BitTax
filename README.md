# BitTax Audit

BitTax is an offline desktop workspace for reviewing Bitcoin and Ethereum transaction ledgers. Import a CSV, trace acquisitions through disposals, inspect open tax lots, and prepare working papers or a Form 8949-style CSV. The app handles supplied quantities and USD amounts locally and saves the workspace in an encrypted vault.

BitTax is intended for record review and U.S. federal planning. The tax estimate, lot scenarios, and exports are inputs to a filing workflow. The reporting research explains wallet scope, broker reconciliation, and estimate limits. [Reporting research](docs/offline-reporting-research.md)

> [!WARNING]
> Use watch-only material in **Addresses**. Keep seed phrases, extended private keys, and spending keys out of the workspace.

## Run from source

Use Node.js 20.10 or newer. CI runs on Node.js 22. Installing development dependencies supplies Electron and the packaging tools.

```sh
npm ci
npm run electron
```

Open **Try demo** on an empty overview, or **Local data → Open demo workspace** when a ledger is loaded. The demo has separate holdings and settings for the session. **Exit demo** returns you to your workspace.

## Review workflow

| View | What you can do |
| --- | --- |
| **Overview** | See open holdings across assets, remaining basis, and priced allocation. Add a mark price for each asset to calculate aggregate unrealised gain and return. |
| **Disposals** | Review lot-level sale proceeds, basis, holding period, adjustments, and notes. Switch between all years and the report year. |
| **Tax lots** | Inspect the acquisition date and basis of each open lot. Add labels and model a holdback with a freeze. |
| **Addresses** | Derive Bitcoin receive or change addresses locally from an account-level extended public key. |
| **Notices** | Review rejected CSV rows, incomplete inventory, and audit warnings before using a report. |

1. **Import CSV.** Start with one consistent wallet or account ledger per asset. Include acquisitions from earlier years when they support later disposals.
2. **Review Notices.** A replacement updates the assets represented by accepted rows after confirmation. Other asset histories stay in place. Rejected rows are listed by line.
3. **Set the report year.** The estimate and 8949-style CSV use the selected sale year. The working paper covers the selected asset’s full history.
4. **Check the vault.** The vault badge shows whether edits reached disk. Use **Retry save** after a failed write. Use **Local data → Save encrypted backup** to keep a separate copy of the saved snapshot.

### CSV format

Include a header row. The canonical headers are `date,type,asset,amount,price,fee,id`. The importer also recognizes common names such as `timestamp`, `side`, `quantity`, and `unit_price`.

| Column | Required | Meaning |
| --- | --- | --- |
| `date` | Yes | Use an ISO calendar date such as `YYYY-MM-DD`, or a timestamp with an explicit offset. Timestamps are normalized to a UTC calendar date. |
| `type` | Yes | Use `BUY` for an acquisition and `SELL` for a disposal after classifying the source records. |
| `amount` | Yes | Positive quantity in coins. BTC supports 8 decimal places and ETH supports 18. |
| `price` | Yes | Non-negative USD **per coin** at the time of the transaction. |
| `asset` | Optional | `BTC` or `ETH`. Empty cells use the asset selected when opening the import. |
| `fee` | Optional | Transaction fee in USD. An empty field means zero. |
| `id` | Optional | A stable transaction or fill identifier. Include it when reimporting an updated ledger to help retain annotations on the correct rows. |

A CSV can be up to 8 MiB. The workspace accepts up to 10,000 transactions in total and has a separate 4 MiB serialized vault limit. Calculations use integer cents or base units. Buy fees increase basis and sell fees reduce proceeds. Mark prices are manual and affect current valuation only.

Classify transfers before import. The ledger model groups records by asset and has one lot pool per asset. A CSV that combines wallets may assign basis across wallets. BitTax recognizes some source aliases for deposits and withdrawals, so make sure those rows represent actual acquisitions or disposals. [IRS digital asset transaction FAQs](https://www.irs.gov/individuals/international-taxpayers/frequently-asked-questions-on-digital-asset-transactions)

### Report options and boundaries

- **8949-style CSV** includes lot-level disposition fields for the selected asset and sale year. Unmatched rows retain proceeds and leave unsupported fields blank. Reconcile broker statements, reporting categories, and adjustments during filing review. [IRS Form 8949 instructions](https://www.irs.gov/instructions/i8949)
- **Working paper** includes all disposal years for the selected asset, with labels, notes, and audit flags. Both exports are plaintext CSV files at the location you select.
- **Federal planning estimate** uses source-verified 2024–2026 tax-table data for single, married filing jointly, married filing separately, and head of household. It models ordinary income, capital gain netting, preferential long-term brackets, and a simplified NIIT component. Prior-year carryovers, state tax, credits, AMT, and full return calculations are outside this model. [Rate sources and model details](docs/offline-reporting-research.md)
- **Lot scenarios** include FIFO, LIFO, and HIFO. A freeze holds a lot back from modeled selection while other inventory is available. These controls affect the workspace calculation. Filing treatment depends on wallet or account records and applicable specific-identification rules. [IRS digital asset transaction FAQs](https://www.irs.gov/individuals/international-taxpayers/frequently-asked-questions-on-digital-asset-transactions)
- **Wash-sale scenario** is available in **Audit settings** and enabled by default in a fresh workspace. It models a basis and holding-period adjustment. Applicability and partial-lot cases require separate review. [Wash-sale research](docs/offline-reporting-research.md#review-exports)

## Local storage, backup, and recovery

The encrypted version 1 workspace is `vault.enc` in Electron’s user-data directory. It contains imported rows, mark prices, report preferences, other taxable income, lot labels, freezes, and notes. Extended public keys and derived addresses are session data. BitTax writes encrypted snapshots through Electron’s OS-backed keystore and rejects Linux’s weak `basic_text` backend. Windows DPAPI protects this data across OS accounts, with the usual same-account process boundary. [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

| Action | Behavior |
| --- | --- |
| **Save encrypted backup** | Saves the latest committed snapshot as a `.bittax-vault` file through the OS save dialog. Keep access to the original account and keystore for recovery. |
| **Restore from backup** | Decrypts and validates the selected file, asks for confirmation, then replaces the active vault atomically. Restore can recover a workspace whose existing vault is unreadable. |
| **Clear local workspace** | Removes the active vault and its temporary files after confirmation. Backups and CSV exports stay at the locations you chose. |
| **Session only / read-only** | You can review data in memory when encryption is unavailable or the saved vault cannot be opened. An unreadable vault stays in place until an explicit restore or clear. |

The desktop shell uses an `app://` origin, a restrictive Content Security Policy, a sandboxed renderer, and a narrow preload bridge with sender and input validation. The application uses no wallet connection, chain lookup, live prices, account service, or telemetry. [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security)

### Watch-only addresses

Use a Bitcoin account-level extended **public** key. BitTax supports the single-signature legacy, nested SegWit, and native SegWit families on mainnet and testnet. Choose the receive or change chain, a non-hardened start index, and up to 200 addresses per request. Derivation is gated by built-in cryptographic tests. Multisig expansion requires wallet configuration beyond a single public key.

## Develop and verify

```sh
npm run check
npm run verify:desktop
```

`npm run check` runs repository-wide JavaScript syntax validation, the Node test suites, and gains and privacy smoke scenarios. These checks run without installing desktop dependencies. `npm run verify:desktop` uses an isolated Electron profile to test the real preload and OS keystore. Electron and a working desktop session are required for that check.

```sh
node tests/desktop/preview.mjs
```

The development preview serves the renderer on a random loopback port. Open the printed address to review layout and use the demo in a browser. The preview omits the privileged desktop bridge.

### Build targets

```sh
npm run dist
```

The default build targets Windows NSIS and writes to `dist/`. `npm run dist:all` also configures macOS DMG and Linux AppImage targets. The relevant platform toolchains are required to package and qualify those targets. Only use the historical `scripts/finish.sh` when you intend its Git publication steps.

### Repository map

| Path | Responsibility |
| --- | --- |
| `main.js`, `preload.js` | Electron window, offline request policy, custom protocol, and renderer bridge |
| `src/main/` | Vault operations, native dialogs, IPC validation, and Bitcoin address derivation |
| `src/core/` | Transaction input, exact money arithmetic, lot matching, tax estimates, and CSV export |
| `renderer/` | Workspace views, interaction state, history staging, and report presentation |
| `tests/desktop/` | Isolated Electron smoke check and local browser preview |
| `docs/` | Product audit, source research, and design history |

## Roadmap

- [x] Offline desktop shell, watch-only address derivation, and a CSV-to-report workflow
- [x] Encrypted vault with ordered saves, recovery files, and separate demo state
- [x] Keyboard-operable workspace, paginated ledgers, and source-pinned 2024–2026 rate data
- [ ] Account-scoped lots, transfers, and fee assets
- [ ] Broker-source status and more complete federal return worksheet coverage
- [ ] Portable, passphrase-encrypted backups and verified cross-platform recovery
- [ ] Native smoke coverage on each supported desktop platform

[Workspace audit](docs/offline-workspace-audit.md) · [Reporting research](docs/offline-reporting-research.md) · [Changelog](CHANGELOG.md)

The package is marked `UNLICENSED`.
