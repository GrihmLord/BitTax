import test from 'node:test';
import assert from 'node:assert/strict';

import { estimateTax, ordinaryIncomeTax, calculateTax, formatRateBp, CAPITAL_LOSS_DEDUCTION_LIMIT_CENTS } from '../tax.js';
import { DEFAULT_TAX_YEAR, FILING_STATUS, NIIT_RATE_BP, SUPPORTED_TAX_YEARS, getTaxYear } from '../taxTables.js';

const usd = (dollars) => BigInt(Math.round(dollars * 100));

test('ordinary brackets are applied marginally', () => {
    // 2024 single: 10% to 11,600, then 12%.
    assert.equal(ordinaryIncomeTax(usd(10000), FILING_STATUS.SINGLE, 2024).taxCents, usd(1000));
    // 11,600 x 10% = 1,160, then 8,400 x 12% = 1,008.
    assert.equal(ordinaryIncomeTax(usd(20000), FILING_STATUS.SINGLE, 2024).taxCents, usd(2168));
    assert.equal(ordinaryIncomeTax(0n, FILING_STATUS.SINGLE, 2024).taxCents, 0n);
    assert.equal(ordinaryIncomeTax(usd(-500), FILING_STATUS.SINGLE, 2024).taxCents, 0n);
});

test('filing status changes the result', () => {
    const single = ordinaryIncomeTax(usd(50000), FILING_STATUS.SINGLE, 2024).taxCents;
    const joint = ordinaryIncomeTax(usd(50000), FILING_STATUS.MARRIED_JOINT, 2024).taxCents;
    const head = ordinaryIncomeTax(usd(50000), FILING_STATUS.HEAD_OF_HOUSEHOLD, 2024).taxCents;

    assert.ok(joint < single, 'married filing jointly pays less at this income');
    assert.ok(head < single, 'head of household pays less at this income');
});

const PUBLISHED_LIMITS = {
    2024: {
        single: [[11600, 47150, 100525, 191950, 243725, 609350], [47025, 518900]],
        married_joint: [[23200, 94300, 201050, 383900, 487450, 731200], [94050, 583750]],
        married_separate: [[11600, 47150, 100525, 191950, 243725, 365600], [47025, 291850]],
        head_of_household: [[16550, 63100, 100500, 191950, 243700, 609350], [63000, 551350]],
    },
    2025: {
        single: [[11925, 48475, 103350, 197300, 250525, 626350], [48350, 533400]],
        married_joint: [[23850, 96950, 206700, 394600, 501050, 751600], [96700, 600050]],
        married_separate: [[11925, 48475, 103350, 197300, 250525, 375800], [48350, 300000]],
        head_of_household: [[17000, 64850, 103350, 197300, 250500, 626350], [64750, 566700]],
    },
    2026: {
        single: [[12400, 50400, 105700, 201775, 256225, 640600], [49450, 545500]],
        married_joint: [[24800, 100800, 211400, 403550, 512450, 768700], [98900, 613700]],
        married_separate: [[12400, 50400, 105700, 201775, 256225, 384350], [49450, 306850]],
        head_of_household: [[17700, 67450, 105700, 201750, 256200, 640600], [66200, 579600]],
    },
};

const PUBLISHED_NIIT_THRESHOLDS = {
    single: 200000,
    married_joint: 250000,
    married_separate: 125000,
    head_of_household: 200000,
};

test('rate coverage includes 2026 and preserves the default year', () => {
    assert.deepEqual(SUPPORTED_TAX_YEARS, [2024, 2025, 2026]);
    assert.equal(DEFAULT_TAX_YEAR, 2024);
});

for (const [year, limits] of Object.entries(PUBLISHED_LIMITS)) {
    test(`${year} brackets and NIIT thresholds match the IRS references`, () => {
        const table = getTaxYear(Number(year));
        for (const status of Object.values(FILING_STATUS)) {
            const [ordinary, longTerm] = limits[status];
            assert.deepEqual(table.ordinary[status].map((bracket) => bracket.upToDollars), [...ordinary, null], status);
            assert.deepEqual(table.longTerm[status].map((bracket) => bracket.upToDollars), [...longTerm, null], status);
            assert.deepEqual(table.ordinary[status].map((bracket) => bracket.rateBp), [1000, 1200, 2200, 2400, 3200, 3500, 3700], status);
            assert.deepEqual(table.longTerm[status].map((bracket) => bracket.rateBp), [0, 1500, 2000], status);
        }
        assert.deepEqual(table.niitThresholdDollars, PUBLISHED_NIIT_THRESHOLDS);
        assert.equal(NIIT_RATE_BP, 380);
        assert.equal(table.verified, true);
    });
}

/** The old UI multiplied every gain by a flat 22%, short or long, rich or poor. */
test('long term gains inside the zero rate band are not taxed', () => {
    const result = estimateTax({
        longTermGainCents: usd(40000),
        filingStatus: FILING_STATUS.SINGLE,
        year: 2024,
    });

    assert.equal(result.longTermTaxCents, 0n);
    assert.equal(result.totalTaxCents, 0n);
});

test('long term gains stack on top of ordinary income', () => {
    const result = estimateTax({
        ordinaryIncomeCents: usd(100000),
        longTermGainCents: usd(20000),
        filingStatus: FILING_STATUS.SINGLE,
        year: 2024,
    });

    // Ordinary income has already filled the 0% band, so the gain is taxed at 15%.
    assert.equal(result.longTermTaxCents, usd(3000));
    assert.equal(result.ordinaryTaxCents, usd(17053));
    assert.equal(result.totalTaxCents, usd(20053));
    assert.equal(result.marginalLongTermRateBp, 1500);
});

test('short term gains are taxed as ordinary income', () => {
    const asShortTerm = estimateTax({ ordinaryIncomeCents: usd(50000), shortTermGainCents: usd(10000), year: 2024 });
    const asOrdinary = estimateTax({ ordinaryIncomeCents: usd(60000), year: 2024 });

    assert.equal(asShortTerm.totalTaxCents, asOrdinary.totalTaxCents);
});

test('a loss in one class offsets a gain in the other', () => {
    const result = estimateTax({
        shortTermGainCents: usd(-5000),
        longTermGainCents: usd(15000),
        year: 2024,
    });

    assert.equal(result.netLongTermGainCents, usd(10000));
    assert.equal(result.netShortTermGainCents, 0n);
});

test('a net capital loss is capped at the annual deduction and carried forward', () => {
    const result = estimateTax({
        ordinaryIncomeCents: usd(50000),
        shortTermGainCents: usd(-10000),
        year: 2024,
    });

    assert.equal(result.deductibleLossCents, CAPITAL_LOSS_DEDUCTION_LIMIT_CENTS);
    assert.equal(result.deductibleLossCents, usd(3000));
    assert.equal(result.carryforwardCents, usd(7000));
    assert.equal(result.ordinaryBaseCents, usd(47000));
});

test('married filing separately uses the lower capital loss limit', () => {
    const input = { ordinaryIncomeCents: usd(50000), filingStatus: FILING_STATUS.MARRIED_SEPARATE, year: 2026 };
    const capped = estimateTax({ ...input, shortTermGainCents: usd(-10000) });
    assert.equal(capped.deductibleLossCents, usd(1500));
    assert.equal(capped.carryforwardCents, usd(8500));
    assert.equal(capped.ordinaryBaseCents, usd(48500));

    const belowLimit = estimateTax({ ...input, shortTermGainCents: usd(-800) });
    assert.equal(belowLimit.deductibleLossCents, usd(800));
    assert.equal(belowLimit.carryforwardCents, 0n);
});

test('the net investment income surtax applies above its threshold', () => {
    const result = estimateTax({
        ordinaryIncomeCents: usd(250000),
        longTermGainCents: usd(50000),
        filingStatus: FILING_STATUS.SINGLE,
        year: 2024,
    });

    // 3.8% of the 50,000 of investment income, all of it above the 200,000 threshold.
    assert.equal(result.niitCents, usd(1900));
});

test('the surtax does not apply below the threshold', () => {
    const result = estimateTax({ ordinaryIncomeCents: usd(50000), longTermGainCents: usd(10000), year: 2024 });
    assert.equal(result.niitCents, 0n);
});

test('the estimate reports its own provenance', () => {
    const result = estimateTax({ ordinaryIncomeCents: usd(50000), year: 2024 });

    assert.equal(result.year, 2024);
    assert.match(result.source, /Rev\. Proc\./);
    assert.equal(result.verified, true, 'verification applies to the rate table');
});

test('an unknown year is refused rather than silently substituted', () => {
    assert.throws(() => estimateTax({ year: 1999 }), /No tax table for 1999/);
    assert.throws(() => ordinaryIncomeTax(usd(1000), 'martian'), /Unknown filing status/);
});

test('the legacy dollar wrapper still works', () => {
    assert.equal(calculateTax(10000, 'single', 2024), 1000);
    assert.equal(calculateTax(20000, 'single', 2024), 2168);
    assert.ok(calculateTax(50000, 'married_joint', 2024) < calculateTax(50000, 'single', 2024));
});

test('rates render readably', () => {
    assert.equal(formatRateBp(2200), '22%');
    assert.equal(formatRateBp(0), '0%');
    assert.equal(formatRateBp(380), '3.8%');
});
