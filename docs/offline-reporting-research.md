# Offline reporting research

Research reviewed December 3, 2026. This note follows BitTax’s CSV records through lot selection, export, and the federal planning estimate. The references document the underlying rules and support static test data. BitTax runs this workflow locally.

## Ledger and basis

BitTax accepts BTC and ETH purchase and sale records with USD values. Each asset has one lot pool. For a review, use a consistent wallet or account ledger with enough earlier acquisitions to support the sales. Combining wallets can let BitTax match a sale against basis from a different wallet. Federal digital asset identification rules generally apply separately to the wallet or account beginning in 2025. [IRS digital asset FAQ 82–89](https://www.irs.gov/individuals/international-taxpayers/frequently-asked-questions-on-digital-asset-transactions)

FIFO is the default identification order within the wallet or account when applicable specific identification requirements are unmet. BitTax’s FIFO, LIFO, HIFO, and freeze settings let a user model lot selections. Adequate specific identification depends on contemporaneous records and the applicable custody arrangement. Notice 2026-20 extends temporary alternative identification methods for broker-custodied units through December 31, 2026. [IRS digital asset FAQ 82–89](https://www.irs.gov/individuals/international-taxpayers/frequently-asked-questions-on-digital-asset-transactions) · [IRS Notice 2026-20](https://www.irs.gov/pub/irs-drop/n-26-20.pdf)

The CSV parser recognizes some deposit and withdrawal labels as purchase and sale aliases. Classify the rows before import because a transfer between accounts owned by the same person generally leaves the assets’ basis and holding period in place. Digital assets spent on the transfer fee have separate treatment. Evidence in `src/core/importCsv.js:104` and `src/core/transactions.js`. [IRS digital asset FAQ 53 and 81](https://www.irs.gov/individuals/international-taxpayers/frequently-asked-questions-on-digital-asset-transactions)

## Review exports

The Form 8949-style CSV includes the selected asset and sale year. It provides short- and long-term labels and columns corresponding to the form’s disposition fields. The 2025 form separates digital asset rows into boxes G–I and J–L based on the reporting category. Assigning those boxes, tracking broker-reported basis status, accounting for adjustments, and reconciling Form 1099-DA proceeds and basis belong to the manual filing workflow. Evidence in `src/core/csv.js:93` and `renderer/workspaceAudit.js`. [IRS 2025 Form 8949 instructions](https://www.irs.gov/instructions/i8949) · [IRS 2026 Form 1099-DA instructions](https://www.irs.gov/instructions/i1099da)

Review unmatched lots before relying on any export. The engine flags a sale that exceeds available inventory and uses zero as a calculation placeholder for missing basis. The Form 8949-style CSV retains the sale date and proceeds while leaving term, acquired date, basis and gain blank. The full-history working paper identifies unmatched lots explicitly. Evidence in `src/core/gains.js:82` and `src/core/csv.js:119`. [IRS 2025 Form 8949 instructions](https://www.irs.gov/instructions/i8949)

BitTax can model a wash-sale adjustment as a scenario. The statute addresses stock or securities. When the scenario is active, the export uses code W and reports the positive adjustment in column (g). The optional model uses one pass through matched replacement lots. Verify applicability and replacement-lot allocation before using the scenario figures. [26 U.S.C. §1091](https://uscode.house.gov/us/usc/119-120/t26/s1091/) · [IRS 2025 Form 8949 instructions](https://www.irs.gov/instructions/i8949)

## Federal planning estimate

The 2024–2026 rate data is pinned to the ordinary marginal bands and long-term capital gain cutoffs in the published revenue procedures. Tests cover all 96 finite cutoffs, the ordinary and long-term marginal rates, and the NIIT values for the four supported filing statuses. The default year stays at 2024. The verification flag refers to the data. [2024 Rev. Proc. 2023-34](https://www.irs.gov/irb/2023-48_IRB) · [2025 Rev. Proc. 2024-40](https://www.irs.gov/irb/2024-45_IRB) · [2026 Rev. Proc. 2025-32](https://www.irs.gov/irb/2025-45_IRB) · [IRS Topic 409](https://www.irs.gov/taxtopics/tc409) · [IRS Topic 559](https://www.irs.gov/taxtopics/tc559)

The modeled net capital loss limit is $1,500 for married filing separately and $3,000 for the other supported statuses. The estimate carries any modeled excess separately. The IRS carryover worksheet uses broader return information, including the taxable income calculation. [IRS Schedule D instructions and carryover worksheet](https://www.irs.gov/instructions/i1040sd)

The estimate stacks long-term gains over ordinary taxable income. It omits the worksheets’ comparison to the regular tax on all taxable income. Its NIIT component uses the modeled capital gains and a taxable-income proxy. Form 8960 instead uses net investment income and modified adjusted gross income. These model boundaries matter even with source-verified rate tables. [IRS Form 1040 capital gain worksheet](https://www.irs.gov/pub/irs-pdf/i1040gi.pdf#page=38) · [IRS Form 8960 instructions](https://www.irs.gov/instructions/i8960)

## Implementation priorities

| Priority | Work | Evidence to add |
| --- | --- | --- |
| High | Add local account identifiers, transfers, crypto-denominated fees, and initial basis imports. | A two-wallet fixture with a transfer preserves basis and prevents cross-wallet lot selection. |
| High | Track data completeness and broker-source information alongside export rows. | An unmatched disposal remains visible for review. Broker statement status and adjustments survive from input to export. |
| Medium | Extend the planning model with the lower-regular-tax comparison and explicit NIIT inputs. | Compare the outputs against the relevant worksheet boundary cases and separate MAGI from taxable income. |
| Medium | Review wash-sale handling for applicable assets and partial replacement lots. | Validate window boundaries, pre-sale replacements, fractional matches, and chained adjustments independently. |
