import type { DogfoodScenario } from "../types.ts";

/**
 * Larger synthetic multi-module repository (~36 files across 9 domain packages)
 * designed to evaluate where single-agent context saturates and pi-troop's
 * parallel wave fan-out provides clear speedup and modularity advantages.
 */

const PACKAGE_JSON = `{
  "name": "modular-commerce",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const README_MD = `# Modular Commerce Engine

Multi-module TypeScript commerce backend with isolated domain subsystems:
- \`src/shared/\` — integer-cent money math, result types, IDs, clock, validation
- \`src/catalog/\` — SKU catalog, repository, search
- \`src/inventory/\` — warehouse stock ledger & reservations
- \`src/pricing/\` — volume tiers & bundles
- \`src/discounts/\` — coupon engine & promotional rules
- \`src/tax/\` — regional tax jurisdictions & calculator
- \`src/shipping/\` — carriers & zone rate tables
- \`src/checkout/\` — checkout quote orchestrator
- \`src/reporting/\` — audit logs & revenue summaries
`;

// --- src/shared/* (5 files) ---
const SHARED_MONEY_TS = `export type Cents = number;

export function assertCents(value: number, label = "amount"): Cents {
  if (!Number.isInteger(value)) {
    throw new RangeError(\`\${label} must be an integer number of cents, got \${value}\`);
  }
  return value;
}

export function percentOfCents(amountCents: Cents, basisPoints: number): Cents {
  assertCents(amountCents, "amountCents");
  return Math.round((amountCents * basisPoints) / 10_000);
}

export function clampNonNegative(cents: Cents): Cents {
  return cents < 0 ? 0 : cents;
}
`;

const SHARED_RESULT_TS = `export type Result<T, E = string> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}
`;

const SHARED_IDS_TS = `export function normalizeSku(sku: string): string {
  return sku.trim().toUpperCase();
}

export function makeHoldId(orderId: string, sku: string): string {
  return \`hold:\${orderId}:\${normalizeSku(sku)}\`;
}
`;

const SHARED_CLOCK_TS = `export interface Clock {
  nowIso(): string;
}

export const SYSTEM_CLOCK: Clock = {
  nowIso: () => new Date().toISOString(),
};
`;

const SHARED_VALIDATION_TS = `export function requirePositiveInt(value: number, field: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(\`\${field} must be a positive integer\`);
  }
  return value;
}

export function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RangeError(\`\${field} must be non-empty\`);
  }
  return trimmed;
}
`;

// --- src/catalog/* (4 files) ---
const CATALOG_TYPES_TS = `import type { Cents } from "../shared/money.ts";

export interface Product {
  sku: string;
  name: string;
  unitPriceCents: Cents;
  weightGrams: number;
  taxExempt?: boolean;
  category: string;
}
`;

const CATALOG_REPO_TS = `import { normalizeSku } from "../shared/ids.ts";
import type { Product } from "./types.ts";

export class CatalogRepository {
  private readonly products = new Map<string, Product>();

  constructor(initial: readonly Product[] = []) {
    for (const p of initial) {
      this.upsert(p);
    }
  }

  upsert(product: Product): void {
    const sku = normalizeSku(product.sku);
    this.products.set(sku, { ...product, sku });
  }

  get(sku: string): Product | undefined {
    return this.products.get(normalizeSku(sku));
  }

  list(): Product[] {
    return [...this.products.values()];
  }
}
`;

const CATALOG_SEARCH_TS = `import type { Product } from "./types.ts";

export function filterByCategory(
  products: readonly Product[],
  category: string,
): Product[] {
  const target = category.trim().toLowerCase();
  return products.filter((p) => p.category.toLowerCase() === target);
}
`;

const CATALOG_INDEX_TS = `export type { Product } from "./types.ts";
export { CatalogRepository } from "./repository.ts";
export { filterByCategory } from "./search.ts";
`;

// --- src/inventory/* (4 files) ---
const INVENTORY_TYPES_TS = `export interface StockRecord {
  sku: string;
  available: number;
  reserved: number;
}
`;

const INVENTORY_LEDGER_TS = `import { normalizeSku } from "../shared/ids.ts";
import type { StockRecord } from "./types.ts";

export class StockLedger {
  private readonly stock = new Map<string, StockRecord>();

  constructor(initial: readonly StockRecord[] = []) {
    for (const rec of initial) {
      const sku = normalizeSku(rec.sku);
      this.stock.set(sku, { ...rec, sku });
    }
  }

  getAvailable(sku: string): number {
    const rec = this.stock.get(normalizeSku(sku));
    return rec ? Math.max(0, rec.available - rec.reserved) : 0;
  }

  getRecord(sku: string): StockRecord | undefined {
    const rec = this.stock.get(normalizeSku(sku));
    return rec ? { ...rec } : undefined;
  }

  reserve(sku: string, qty: number): boolean {
    const rec = this.stock.get(normalizeSku(sku));
    if (!rec || rec.available - rec.reserved < qty) return false;
    rec.reserved += qty;
    return true;
  }
}
`;

const INVENTORY_RESERVATION_TS = `import type { StockLedger } from "./stock-ledger.ts";

export function canFulfillSingle(
  ledger: StockLedger,
  sku: string,
  qty: number,
): boolean {
  return ledger.getAvailable(sku) >= qty;
}
`;

const INVENTORY_INDEX_TS = `export type { StockRecord } from "./types.ts";
export { StockLedger } from "./stock-ledger.ts";
export { canFulfillSingle } from "./reservation.ts";
`;

// --- src/pricing/* (4 files) ---
const PRICING_TYPES_TS = `import type { Cents } from "../shared/money.ts";

export interface VolumeTier {
  minQty: number;
  discountBps: number;
}

export interface PricedLine {
  sku: string;
  quantity: number;
  unitPriceCents: Cents;
  grossCents: Cents;
}
`;

const PRICING_TIER_TS = `import { percentOfCents, type Cents } from "../shared/money.ts";
import type { VolumeTier } from "./types.ts";

export function computeTierDiscount(
  grossCents: Cents,
  qty: number,
  tiers: readonly VolumeTier[],
): Cents {
  let bestBps = 0;
  for (const tier of tiers) {
    if (qty >= tier.minQty && tier.discountBps > bestBps) {
      bestBps = tier.discountBps;
    }
  }
  return bestBps > 0 ? percentOfCents(grossCents, bestBps) : 0;
}
`;

const PRICING_BUNDLE_TS = `import type { Cents } from "../shared/money.ts";

export function sumLineGross(lines: readonly { grossCents: Cents }[]): Cents {
  return lines.reduce((acc, line) => acc + line.grossCents, 0);
}
`;

const PRICING_INDEX_TS = `export type { PricedLine, VolumeTier } from "./types.ts";
export { computeTierDiscount } from "./tier-pricing.ts";
export { sumLineGross } from "./bundle-pricing.ts";
`;

// --- src/discounts/* (4 files) ---
const DISCOUNTS_TYPES_TS = `import type { Cents } from "../shared/money.ts";

export interface Coupon {
  code: string;
  kind: "percent" | "fixed";
  /** Basis points (e.g. 1000 = 10%) for percent, or integer cents for fixed. */
  value: number;
  maxDiscountCents?: Cents;
  stackable: boolean;
}
`;

const DISCOUNTS_COUPON_TS = `import { percentOfCents, type Cents } from "../shared/money.ts";
import type { Coupon } from "./types.ts";

export function applySingleCoupon(subtotalCents: Cents, coupon: Coupon): Cents {
  const raw =
    coupon.kind === "percent"
      ? percentOfCents(subtotalCents, coupon.value)
      : coupon.value;
  const capped =
    coupon.maxDiscountCents !== undefined
      ? Math.min(raw, coupon.maxDiscountCents)
      : raw;
  return Math.min(subtotalCents, Math.max(0, capped));
}
`;

const DISCOUNTS_PROMO_TS = `import type { Coupon } from "./types.ts";

export function normalizeCouponCode(code: string): string {
  return code.trim().toUpperCase();
}

export function findCoupon(
  coupons: readonly Coupon[],
  code: string,
): Coupon | undefined {
  const norm = normalizeCouponCode(code);
  return coupons.find((c) => normalizeCouponCode(c.code) === norm);
}
`;

const DISCOUNTS_INDEX_TS = `export type { Coupon } from "./types.ts";
export { applySingleCoupon } from "./coupon-engine.ts";
export { findCoupon, normalizeCouponCode } from "./promo-rules.ts";
`;

// --- src/tax/* (4 files) ---
const TAX_TYPES_TS = `export interface TaxJurisdiction {
  regionCode: string;
  rateBps: number;
  taxShipping: boolean;
}
`;

const TAX_JURISDICTIONS_TS = `import type { TaxJurisdiction } from "./types.ts";

export const DEFAULT_JURISDICTIONS: readonly TaxJurisdiction[] = [
  { regionCode: "US-CA", rateBps: 825, taxShipping: false },
  { regionCode: "US-NY", rateBps: 888, taxShipping: true },
  { regionCode: "US-OR", rateBps: 0, taxShipping: false },
  { regionCode: "EU-DE", rateBps: 1900, taxShipping: true },
];

export function lookupJurisdiction(
  regionCode: string,
  table: readonly TaxJurisdiction[] = DEFAULT_JURISDICTIONS,
): TaxJurisdiction | undefined {
  const key = regionCode.trim().toUpperCase();
  return table.find((j) => j.regionCode.toUpperCase() === key);
}
`;

const TAX_CALCULATOR_TS = `import { percentOfCents, type Cents } from "../shared/money.ts";
import type { TaxJurisdiction } from "./types.ts";

export function computeFlatTax(
  taxableCents: Cents,
  jurisdiction: TaxJurisdiction,
): Cents {
  return percentOfCents(taxableCents, jurisdiction.rateBps);
}
`;

const TAX_INDEX_TS = `export type { TaxJurisdiction } from "./types.ts";
export { DEFAULT_JURISDICTIONS, lookupJurisdiction } from "./jurisdictions.ts";
export { computeFlatTax } from "./calculator.ts";
`;

// --- src/shipping/* (4 files) ---
const SHIPPING_TYPES_TS = `import type { Cents } from "../shared/money.ts";

export interface ShippingCarrierRule {
  carrierId: string;
  zone: string;
  baseCents: Cents;
  perKgCents: Cents;
  freeOverCents?: Cents;
  estimatedDays: number;
}
`;

const SHIPPING_CARRIERS_TS = `import type { ShippingCarrierRule } from "./types.ts";

export const DEFAULT_SHIPPING_RULES: readonly ShippingCarrierRule[] = [
  {
    carrierId: "ground",
    zone: "DOMESTIC",
    baseCents: 500,
    perKgCents: 150,
    freeOverCents: 10_000,
    estimatedDays: 5,
  },
  {
    carrierId: "express",
    zone: "DOMESTIC",
    baseCents: 1200,
    perKgCents: 300,
    estimatedDays: 2,
  },
  {
    carrierId: "intl-standard",
    zone: "INTL",
    baseCents: 2000,
    perKgCents: 600,
    estimatedDays: 10,
  },
];
`;

const SHIPPING_RATE_TABLE_TS = `import type { Cents } from "../shared/money.ts";
import type { ShippingCarrierRule } from "./types.ts";

export function calculateCarrierCost(
  rule: ShippingCarrierRule,
  totalWeightGrams: number,
  netMerchandiseCents: Cents,
): Cents {
  if (
    rule.freeOverCents !== undefined &&
    netMerchandiseCents >= rule.freeOverCents
  ) {
    return 0;
  }
  const billableKg = Math.max(1, Math.ceil(totalWeightGrams / 1000));
  return rule.baseCents + billableKg * rule.perKgCents;
}
`;

const SHIPPING_INDEX_TS = `export type { ShippingCarrierRule } from "./types.ts";
export { DEFAULT_SHIPPING_RULES } from "./carriers.ts";
export { calculateCarrierCost } from "./rate-table.ts";
`;

// --- src/checkout/* (3 files) ---
const CHECKOUT_TYPES_TS = `import type { Cents } from "../shared/money.ts";

export interface CartItem {
  sku: string;
  quantity: number;
}

export interface LegacyQuote {
  subtotalCents: Cents;
}
`;

const CHECKOUT_ORCHESTRATOR_TS = `import type { CatalogRepository } from "../catalog/repository.ts";
import type { CartItem, LegacyQuote } from "./types.ts";

export function quoteLegacySubtotal(
  catalog: CatalogRepository,
  items: readonly CartItem[],
): LegacyQuote {
  let subtotalCents = 0;
  for (const item of items) {
    const product = catalog.get(item.sku);
    if (!product) {
      throw new Error(\`Unknown SKU: \${item.sku}\`);
    }
    subtotalCents += product.unitPriceCents * item.quantity;
  }
  return { subtotalCents };
}
`;

const CHECKOUT_INDEX_TS = `export type { CartItem, LegacyQuote } from "./types.ts";
export { quoteLegacySubtotal } from "./orchestrator.ts";
`;

// --- src/reporting/* (3 files) ---
const REPORTING_AUDIT_TS = `export interface AuditEntry {
  orderId: string;
  timestamp: string;
  message: string;
}

export class AuditLog {
  private readonly entries: AuditEntry[] = [];

  append(entry: AuditEntry): void {
    this.entries.push(entry);
  }

  list(): AuditEntry[] {
    return [...this.entries];
  }
}
`;

const REPORTING_SUMMARY_TS = `import type { Cents } from "../shared/money.ts";

export function formatCentsUsd(cents: Cents): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return \`\${sign}$\${(abs / 100).toFixed(2)}\`;
}
`;

const REPORTING_INDEX_TS = `export { AuditLog, type AuditEntry } from "./audit-log.ts";
export { formatCentsUsd } from "./summary.ts";
`;

// --- src/index.ts & test/baseline.test.ts ---
const BASELINE_ROOT_INDEX_TS = `export * from "./shared/money.ts";
export * from "./shared/result.ts";
export * from "./catalog/index.ts";
export * from "./inventory/index.ts";
export * from "./pricing/index.ts";
export * from "./discounts/index.ts";
export * from "./tax/index.ts";
export * from "./shipping/index.ts";
export * from "./checkout/index.ts";
export * from "./reporting/index.ts";
`;

const BASELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CatalogRepository,
  StockLedger,
  quoteLegacySubtotal,
  formatCentsUsd,
} from "../src/index.ts";

describe("modular-commerce baseline", () => {
  it("computes legacy subtotal and tracks stock", () => {
    const catalog = new CatalogRepository([
      {
        sku: "BOOK-1",
        name: "TypeScript Handbook",
        unitPriceCents: 2500,
        weightGrams: 400,
        category: "books",
      },
    ]);
    const ledger = new StockLedger([{ sku: "BOOK-1", available: 5, reserved: 1 }]);
    assert.equal(ledger.getAvailable("BOOK-1"), 4);
    assert.equal(
      quoteLegacySubtotal(catalog, [{ sku: "BOOK-1", quantity: 2 }]).subtotalCents,
      5000,
    );
    assert.equal(formatCentsUsd(5000), "$50.00");
  });
});
`;

// ================= REFERENCE V2 IMPLEMENTATION =================

const REF_V2_TYPES_TS = `import type { Cents } from "../shared/money.ts";
import type { Coupon } from "../discounts/types.ts";
import type { TaxJurisdiction } from "../tax/types.ts";
import type { ShippingCarrierRule } from "../shipping/types.ts";
import type { CartItem } from "./types.ts";

export interface CheckoutV2Request {
  orderId: string;
  items: readonly CartItem[];
  couponCodes?: readonly string[];
  regionCode: string;
  shippingZone: string;
  preferredCarrierId?: string;
}

export interface DiscountBreakdownV2 {
  appliedCodes: string[];
  rejectedCodes: string[];
  totalDiscountCents: Cents;
  netMerchandiseCents: Cents;
}

export interface InventoryCheckV2 {
  ok: boolean;
  holds: Array<{ holdId: string; sku: string; quantity: number }>;
  shortfalls: Array<{ sku: string; requested: number; available: number }>;
}

export interface ShippingQuoteV2 {
  carrierId: string;
  zone: string;
  costCents: Cents;
  estimatedDays: number;
  freeShippingApplied: boolean;
}

export interface TaxBreakdownV2 {
  regionCode: string;
  taxableMerchandiseCents: Cents;
  taxableShippingCents: Cents;
  taxCents: Cents;
}

export interface CheckoutV2Quote {
  orderId: string;
  grossSubtotalCents: Cents;
  discount: DiscountBreakdownV2;
  inventory: InventoryCheckV2;
  shipping: ShippingQuoteV2;
  tax: TaxBreakdownV2;
  grandTotalCents: Cents;
}

export interface CheckoutV2ReportSummary {
  orderId: string;
  itemCount: number;
  discountRatioPct: number;
  formattedTotal: string;
  fulfillable: boolean;
  appliedCoupons: string[];
}

export interface CheckoutV2Deps {
  coupons?: readonly Coupon[];
  jurisdictions?: readonly TaxJurisdiction[];
  shippingRules?: readonly ShippingCarrierRule[];
}
`;

const REF_DISCOUNTS_V2_TS = `import { clampNonNegative, type Cents } from "../shared/money.ts";
import { applySingleCoupon } from "./coupon-engine.ts";
import { findCoupon, normalizeCouponCode } from "./promo-rules.ts";
import type { Coupon } from "./types.ts";
import type { DiscountBreakdownV2 } from "../checkout/v2-types.ts";

/**
 * Evaluates coupon codes deterministically:
 * - Unknown or duplicate codes go to rejectedCodes.
 * - Non-stackable coupons cannot combine with other coupons; if any stackable
 *   coupon has already been applied, later non-stackable coupons are rejected;
 *   if a non-stackable coupon is applied first, subsequent coupons are rejected.
 * - Coupons apply sequentially against remaining subtotal.
 */
export function evaluateStackedDiscountsV2(
  grossSubtotalCents: Cents,
  couponCodes: readonly string[],
  availableCoupons: readonly Coupon[],
): DiscountBreakdownV2 {
  const appliedCodes: string[] = [];
  const rejectedCodes: string[] = [];
  const seen = new Set<string>();

  let remaining = clampNonNegative(grossSubtotalCents);
  let lockedNonStackable = false;

  for (const rawCode of couponCodes) {
    const code = normalizeCouponCode(rawCode);
    if (!code || seen.has(code)) {
      if (code) rejectedCodes.push(code);
      continue;
    }
    seen.add(code);

    const coupon = findCoupon(availableCoupons, code);
    if (!coupon) {
      rejectedCodes.push(code);
      continue;
    }

    if (lockedNonStackable) {
      rejectedCodes.push(code);
      continue;
    }

    if (!coupon.stackable && appliedCodes.length > 0) {
      rejectedCodes.push(code);
      continue;
    }

    const discount = applySingleCoupon(remaining, coupon);
    remaining = clampNonNegative(remaining - discount);
    appliedCodes.push(code);
    if (!coupon.stackable) {
      lockedNonStackable = true;
    }
  }

  return {
    appliedCodes,
    rejectedCodes,
    totalDiscountCents: clampNonNegative(grossSubtotalCents - remaining),
    netMerchandiseCents: remaining,
  };
}
`;

const REF_DISCOUNTS_INDEX_TS = `export type { Coupon } from "./types.ts";
export { applySingleCoupon } from "./coupon-engine.ts";
export { findCoupon, normalizeCouponCode } from "./promo-rules.ts";
export { evaluateStackedDiscountsV2 } from "./v2-stacking.ts";
`;

const REF_TAX_V2_TS = `import { clampNonNegative, percentOfCents, type Cents } from "../shared/money.ts";
import { DEFAULT_JURISDICTIONS, lookupJurisdiction } from "./jurisdictions.ts";
import type { TaxJurisdiction } from "./types.ts";
import type { TaxBreakdownV2 } from "../checkout/v2-types.ts";

export interface TaxableLineInput {
  grossCents: Cents;
  taxExempt: boolean;
}

/**
 * Computes destination tax allocating order-level discounts proportionally
 * across taxable vs. tax-exempt merchandise.
 */
export function calculateTaxV2(
  lines: readonly TaxableLineInput[],
  totalDiscountCents: Cents,
  shippingCents: Cents,
  regionCode: string,
  jurisdictions: readonly TaxJurisdiction[] = DEFAULT_JURISDICTIONS,
): TaxBreakdownV2 {
  const jurisdiction = lookupJurisdiction(regionCode, jurisdictions);
  if (!jurisdiction) {
    throw new Error(\`Unsupported tax jurisdiction: \${regionCode}\`);
  }

  const totalGross = lines.reduce((sum, l) => sum + l.grossCents, 0);
  const taxableGross = lines
    .filter((l) => !l.taxExempt)
    .reduce((sum, l) => sum + l.grossCents, 0);

  let taxableMerchandiseCents: Cents;
  if (totalGross <= 0 || taxableGross <= 0) {
    taxableMerchandiseCents = 0;
  } else {
    const discountShare = Math.round(
      (totalDiscountCents * taxableGross) / totalGross,
    );
    taxableMerchandiseCents = clampNonNegative(taxableGross - discountShare);
  }

  const taxableShippingCents = jurisdiction.taxShipping
    ? clampNonNegative(shippingCents)
    : 0;
  const taxCents = percentOfCents(
    taxableMerchandiseCents + taxableShippingCents,
    jurisdiction.rateBps,
  );

  return {
    regionCode: jurisdiction.regionCode,
    taxableMerchandiseCents,
    taxableShippingCents,
    taxCents,
  };
}
`;

const REF_TAX_INDEX_TS = `export type { TaxJurisdiction } from "./types.ts";
export { DEFAULT_JURISDICTIONS, lookupJurisdiction } from "./jurisdictions.ts";
export { computeFlatTax } from "./calculator.ts";
export { calculateTaxV2, type TaxableLineInput } from "./v2-engine.ts";
`;

const REF_SHIPPING_V2_TS = `import type { Cents } from "../shared/money.ts";
import { DEFAULT_SHIPPING_RULES } from "./carriers.ts";
import { calculateCarrierCost } from "./rate-table.ts";
import type { ShippingCarrierRule } from "./types.ts";
import type { ShippingQuoteV2 } from "../checkout/v2-types.ts";

/**
 * Selects a shipping quote for the requested zone.
 * If preferredCarrierId is provided, uses that exact carrier in the zone;
 * otherwise picks the cheapest carrier (breaking ties by fewest estimatedDays).
 */
export function selectShippingQuoteV2(
  zone: string,
  totalWeightGrams: number,
  netMerchandiseCents: Cents,
  preferredCarrierId?: string,
  rules: readonly ShippingCarrierRule[] = DEFAULT_SHIPPING_RULES,
): ShippingQuoteV2 {
  const normZone = zone.trim().toUpperCase();
  const candidates = rules.filter((r) => r.zone.toUpperCase() === normZone);
  if (candidates.length === 0) {
    throw new Error(\`No shipping carriers available for zone: \${zone}\`);
  }

  const toQuote = (rule: ShippingCarrierRule): ShippingQuoteV2 => {
    const costCents = calculateCarrierCost(
      rule,
      totalWeightGrams,
      netMerchandiseCents,
    );
    return {
      carrierId: rule.carrierId,
      zone: rule.zone,
      costCents,
      estimatedDays: rule.estimatedDays,
      freeShippingApplied:
        rule.freeOverCents !== undefined &&
        netMerchandiseCents >= rule.freeOverCents &&
        costCents === 0,
    };
  };

  if (preferredCarrierId) {
    const match = candidates.find((c) => c.carrierId === preferredCarrierId);
    if (!match) {
      throw new Error(
        \`Carrier "\${preferredCarrierId}" is not available for zone \${normZone}\`,
      );
    }
    return toQuote(match);
  }

  const quotes = candidates.map(toQuote);
  quotes.sort((a, b) => {
    if (a.costCents !== b.costCents) return a.costCents - b.costCents;
    if (a.estimatedDays !== b.estimatedDays) {
      return a.estimatedDays - b.estimatedDays;
    }
    return a.carrierId.localeCompare(b.carrierId);
  });
  return quotes[0]!;
}
`;

const REF_SHIPPING_INDEX_TS = `export type { ShippingCarrierRule } from "./types.ts";
export { DEFAULT_SHIPPING_RULES } from "./carriers.ts";
export { calculateCarrierCost } from "./rate-table.ts";
export { selectShippingQuoteV2 } from "./v2-quote.ts";
`;

const REF_INVENTORY_V2_TS = `import { makeHoldId, normalizeSku } from "../shared/ids.ts";
import { requirePositiveInt } from "../shared/validation.ts";
import type { StockLedger } from "./stock-ledger.ts";
import type { CartItem } from "../checkout/types.ts";
import type { InventoryCheckV2 } from "../checkout/v2-types.ts";

/**
 * Validates and aggregates requested quantities per SKU before creating
 * non-mutating hold previews (or shortfalls if any SKU lacks stock).
 */
export function validateInventoryHoldsV2(
  ledger: StockLedger,
  orderId: string,
  items: readonly CartItem[],
): InventoryCheckV2 {
  const aggregated = new Map<string, number>();
  for (const item of items) {
    const qty = requirePositiveInt(item.quantity, \`quantity(\${item.sku})\`);
    const sku = normalizeSku(item.sku);
    aggregated.set(sku, (aggregated.get(sku) ?? 0) + qty);
  }

  const holds: InventoryCheckV2["holds"] = [];
  const shortfalls: InventoryCheckV2["shortfalls"] = [];

  for (const [sku, requested] of aggregated.entries()) {
    const available = ledger.getAvailable(sku);
    if (available < requested) {
      shortfalls.push({ sku, requested, available });
    } else {
      holds.push({
        holdId: makeHoldId(orderId, sku),
        sku,
        quantity: requested,
      });
    }
  }

  return {
    ok: shortfalls.length === 0,
    holds: shortfalls.length === 0 ? holds : [],
    shortfalls,
  };
}
`;

const REF_INVENTORY_INDEX_TS = `export type { StockRecord } from "./types.ts";
export { StockLedger } from "./stock-ledger.ts";
export { canFulfillSingle } from "./reservation.ts";
export { validateInventoryHoldsV2 } from "./v2-hold.ts";
`;

const REF_CHECKOUT_V2_ORCHESTRATOR_TS = `import type { CatalogRepository } from "../catalog/repository.ts";
import type { StockLedger } from "../inventory/stock-ledger.ts";
import { validateInventoryHoldsV2 } from "../inventory/v2-hold.ts";
import { evaluateStackedDiscountsV2 } from "../discounts/v2-stacking.ts";
import { selectShippingQuoteV2 } from "../shipping/v2-quote.ts";
import { calculateTaxV2, type TaxableLineInput } from "../tax/v2-engine.ts";
import { requireNonEmpty, requirePositiveInt } from "../shared/validation.ts";
import type {
  CheckoutV2Deps,
  CheckoutV2Quote,
  CheckoutV2Request,
} from "./v2-types.ts";

export function quoteCheckoutV2(
  catalog: CatalogRepository,
  ledger: StockLedger,
  request: CheckoutV2Request,
  deps: CheckoutV2Deps = {},
): CheckoutV2Quote {
  const orderId = requireNonEmpty(request.orderId, "orderId");
  if (request.items.length === 0) {
    throw new RangeError("Checkout items must be non-empty");
  }

  let grossSubtotalCents = 0;
  let totalWeightGrams = 0;
  const taxableLines: TaxableLineInput[] = [];

  for (const item of request.items) {
    const qty = requirePositiveInt(item.quantity, \`quantity(\${item.sku})\`);
    const product = catalog.get(item.sku);
    if (!product) {
      throw new Error(\`Unknown SKU: \${item.sku}\`);
    }
    const lineGross = product.unitPriceCents * qty;
    grossSubtotalCents += lineGross;
    totalWeightGrams += product.weightGrams * qty;
    taxableLines.push({
      grossCents: lineGross,
      taxExempt: product.taxExempt === true,
    });
  }

  const inventory = validateInventoryHoldsV2(ledger, orderId, request.items);
  const discount = evaluateStackedDiscountsV2(
    grossSubtotalCents,
    request.couponCodes ?? [],
    deps.coupons ?? [],
  );
  const shipping = selectShippingQuoteV2(
    request.shippingZone,
    totalWeightGrams,
    discount.netMerchandiseCents,
    request.preferredCarrierId,
    deps.shippingRules,
  );
  const tax = calculateTaxV2(
    taxableLines,
    discount.totalDiscountCents,
    shipping.costCents,
    request.regionCode,
    deps.jurisdictions,
  );
  const grandTotalCents =
    discount.netMerchandiseCents + shipping.costCents + tax.taxCents;

  return {
    orderId,
    grossSubtotalCents,
    discount,
    inventory,
    shipping,
    tax,
    grandTotalCents,
  };
}
`;

const REF_CHECKOUT_INDEX_TS = `export type { CartItem, LegacyQuote } from "./types.ts";
export { quoteLegacySubtotal } from "./orchestrator.ts";
export type {
  CheckoutV2Deps,
  CheckoutV2Quote,
  CheckoutV2ReportSummary,
  CheckoutV2Request,
  DiscountBreakdownV2,
  InventoryCheckV2,
  ShippingQuoteV2,
  TaxBreakdownV2,
} from "./v2-types.ts";
export { quoteCheckoutV2 } from "./v2-orchestrator.ts";
`;

const REF_REPORTING_V2_TS = `import type { CheckoutV2Quote, CheckoutV2ReportSummary } from "../checkout/v2-types.ts";
import { formatCentsUsd } from "./summary.ts";

export function summarizeCheckoutV2(
  quote: CheckoutV2Quote,
  itemCount: number,
): CheckoutV2ReportSummary {
  const discountRatioPct =
    quote.grossSubtotalCents > 0
      ? Number(
          (
            (quote.discount.totalDiscountCents / quote.grossSubtotalCents) *
            100
          ).toFixed(2),
        )
      : 0;

  return {
    orderId: quote.orderId,
    itemCount,
    discountRatioPct,
    formattedTotal: formatCentsUsd(quote.grandTotalCents),
    fulfillable: quote.inventory.ok,
    appliedCoupons: [...quote.discount.appliedCodes],
  };
}
`;

const REF_REPORTING_INDEX_TS = `export { AuditLog, type AuditEntry } from "./audit-log.ts";
export { formatCentsUsd } from "./summary.ts";
export { summarizeCheckoutV2 } from "./v2-summary.ts";
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CatalogRepository,
  StockLedger,
  evaluateStackedDiscountsV2,
  calculateTaxV2,
  selectShippingQuoteV2,
  validateInventoryHoldsV2,
  quoteCheckoutV2,
  summarizeCheckoutV2,
  quoteLegacySubtotal,
  type Coupon,
} from "../src/index.ts";

const CATALOG = new CatalogRepository([
  {
    sku: "LAPTOP-1",
    name: "Dev Laptop",
    unitPriceCents: 10_000,
    weightGrams: 1800,
    taxExempt: false,
    category: "electronics",
  },
  {
    sku: "FOOD-1",
    name: "Organic Coffee Beans",
    unitPriceCents: 2_000,
    weightGrams: 500,
    taxExempt: true,
    category: "grocery",
  },
]);

const COUPONS: Coupon[] = [
  { code: "SAVE10", kind: "percent", value: 1000, stackable: true },
  { code: "FLAT5", kind: "fixed", value: 500, stackable: true },
  { code: "VIP25", kind: "percent", value: 2500, maxDiscountCents: 2000, stackable: false },
];

describe("hidden acceptance: modular-commerce checkout v2", () => {
  it("preserves legacy subtotal API", () => {
    assert.equal(
      quoteLegacySubtotal(CATALOG, [{ sku: "FOOD-1", quantity: 2 }]).subtotalCents,
      4000,
    );
  });

  it("stacks stackable coupons sequentially and rejects non-stackable collisions", () => {
    const res = evaluateStackedDiscountsV2(
      10_000,
      ["save10", "FLAT5", "VIP25", "UNKNOWN", "SAVE10"],
      COUPONS,
    );
    assert.deepEqual(res.appliedCodes, ["SAVE10", "FLAT5"]);
    assert.deepEqual(res.rejectedCodes, ["VIP25", "UNKNOWN", "SAVE10"]);
    // 10000 - 10% (1000) = 9000; 9000 - 500 = 8500
    assert.equal(res.totalDiscountCents, 1500);
    assert.equal(res.netMerchandiseCents, 8500);

    const vipFirst = evaluateStackedDiscountsV2(10_000, ["VIP25", "SAVE10"], COUPONS);
    assert.deepEqual(vipFirst.appliedCodes, ["VIP25"]);
    assert.deepEqual(vipFirst.rejectedCodes, ["SAVE10"]);
    // 25% of 10000 = 2500 capped at 2000
    assert.equal(vipFirst.totalDiscountCents, 2000);
    assert.equal(vipFirst.netMerchandiseCents, 8000);
  });

  it("excludes tax-exempt lines and respects taxShipping jurisdiction flag", () => {
    const ny = calculateTaxV2(
      [
        { grossCents: 10_000, taxExempt: false },
        { grossCents: 2_000, taxExempt: true },
      ],
      1_200,
      500,
      "US-NY",
    );
    // Taxable share of 1200 discount = 1200 * 10000 / 12000 = 1000 -> taxable merch = 9000
    // NY taxes shipping -> 9000 + 500 = 9500 @ 8.88% = 844
    assert.equal(ny.taxableMerchandiseCents, 9000);
    assert.equal(ny.taxableShippingCents, 500);
    assert.equal(ny.taxCents, 844);

    const ca = calculateTaxV2(
      [
        { grossCents: 10_000, taxExempt: false },
        { grossCents: 2_000, taxExempt: true },
      ],
      1_200,
      500,
      "US-CA",
    );
    // CA does not tax shipping -> 9000 @ 8.25% = 743
    assert.equal(ca.taxableShippingCents, 0);
    assert.equal(ca.taxCents, 743);
  });

  it("selects cheapest carrier with free-shipping threshold or explicit carrier", () => {
    const freeDomestic = selectShippingQuoteV2("DOMESTIC", 2300, 12_000);
    assert.equal(freeDomestic.carrierId, "ground");
    assert.equal(freeDomestic.costCents, 0);
    assert.equal(freeDomestic.freeShippingApplied, true);

    const express = selectShippingQuoteV2("DOMESTIC", 2300, 12_000, "express");
    assert.equal(express.carrierId, "express");
    // 2300g -> 3kg billable -> 1200 + 3*300 = 2100
    assert.equal(express.costCents, 2100);
    assert.equal(express.freeShippingApplied, false);
  });

  it("aggregates duplicate SKUs and reports shortfalls atomically", () => {
    const ledger = new StockLedger([
      { sku: "LAPTOP-1", available: 2, reserved: 0 },
      { sku: "FOOD-1", available: 1, reserved: 0 },
    ]);
    const fail = validateInventoryHoldsV2(ledger, "ord-1", [
      { sku: "FOOD-1", quantity: 1 },
      { sku: "food-1", quantity: 1 },
    ]);
    assert.equal(fail.ok, false);
    assert.deepEqual(fail.holds, []);
    assert.equal(fail.shortfalls.length, 1);
    assert.deepEqual(fail.shortfalls[0], {
      sku: "FOOD-1",
      requested: 2,
      available: 1,
    });
  });

  it("runs full quoteCheckoutV2 and summarizes report", () => {
    const ledger = new StockLedger([
      { sku: "LAPTOP-1", available: 5, reserved: 0 },
      { sku: "FOOD-1", available: 10, reserved: 0 },
    ]);
    const quote = quoteCheckoutV2(
      CATALOG,
      ledger,
      {
        orderId: "ord-42",
        items: [
          { sku: "LAPTOP-1", quantity: 1 },
          { sku: "FOOD-1", quantity: 1 },
        ],
        couponCodes: ["SAVE10"],
        regionCode: "US-CA",
        shippingZone: "DOMESTIC",
      },
      { coupons: COUPONS },
    );
    assert.equal(quote.grossSubtotalCents, 12_000);
    assert.equal(quote.discount.totalDiscountCents, 1_200);
    assert.equal(quote.discount.netMerchandiseCents, 10_800);
    assert.equal(quote.shipping.costCents, 0);
    assert.equal(quote.shipping.freeShippingApplied, true);
    assert.equal(quote.tax.taxCents, 743);
    assert.equal(quote.grandTotalCents, 11_543);
    assert.equal(quote.inventory.ok, true);

    const summary = summarizeCheckoutV2(quote, 2);
    assert.deepEqual(summary, {
      orderId: "ord-42",
      itemCount: 2,
      discountRatioPct: 10,
      formattedTotal: "$115.43",
      fulfillable: true,
      appliedCoupons: ["SAVE10"],
    });
  });
});
`;

export const modularCommerceScenario: DogfoodScenario = {
  id: "modular-commerce",
  title: "Multi-Module Checkout V2 Engine (36-File Parallel Repo)",
  description:
    "36-file synthetic commerce repo across 9 domain modules where Checkout V2 fans out cleanly across 4 parallel domain workers (discounts, tax, shipping, inventory) and 2 final workers (checkout, reporting).",
  category: "large_repo",
  expectedSwarmRecommended: true,
  expectedMinParallelism: 2.0,
  expectedContractSymbols: [
    "CheckoutV2Request",
    "CheckoutV2Quote",
    "evaluateStackedDiscountsV2",
    "calculateTaxV2",
    "selectShippingQuoteV2",
    "validateInventoryHoldsV2",
    "quoteCheckoutV2",
    "summarizeCheckoutV2",
  ],
  goal: [
    "Implement Checkout V2 across the modular-commerce repository while preserving all existing APIs and baseline tests (zero external dependencies; run tests with `npm test`):",
    "1. Define shared V2 types in `src/checkout/v2-types.ts` (and re-export them from `src/checkout/index.ts` and `src/index.ts`):",
    "   - `CheckoutV2Request`: `{ orderId: string; items: readonly CartItem[]; couponCodes?: readonly string[]; regionCode: string; shippingZone: string; preferredCarrierId?: string }`",
    "   - `DiscountBreakdownV2`: `{ appliedCodes: string[]; rejectedCodes: string[]; totalDiscountCents: Cents; netMerchandiseCents: Cents }`",
    "   - `InventoryCheckV2`: `{ ok: boolean; holds: Array<{ holdId: string; sku: string; quantity: number }>; shortfalls: Array<{ sku: string; requested: number; available: number }> }`",
    "   - `ShippingQuoteV2`: `{ carrierId: string; zone: string; costCents: Cents; estimatedDays: number; freeShippingApplied: boolean }`",
    "   - `TaxBreakdownV2`: `{ regionCode: string; taxableMerchandiseCents: Cents; taxableShippingCents: Cents; taxCents: Cents }`",
    "   - `CheckoutV2Quote`: `{ orderId: string; grossSubtotalCents: Cents; discount: DiscountBreakdownV2; inventory: InventoryCheckV2; shipping: ShippingQuoteV2; tax: TaxBreakdownV2; grandTotalCents: Cents }`",
    "   - `CheckoutV2ReportSummary`: `{ orderId: string; itemCount: number; discountRatioPct: number; formattedTotal: string; fulfillable: boolean; appliedCoupons: string[] }`",
    "   - `CheckoutV2Deps`: `{ coupons?: readonly Coupon[]; jurisdictions?: readonly TaxJurisdiction[]; shippingRules?: readonly ShippingCarrierRule[] }`",
    "2. Discounts (`src/discounts/v2-stacking.ts`, exported from `src/discounts/index.ts`): `evaluateStackedDiscountsV2(grossSubtotalCents, couponCodes, availableCoupons): DiscountBreakdownV2` — normalize codes (trim + uppercase), reject duplicates/unknowns into `rejectedCodes`, apply stackable coupons sequentially against remaining subtotal, and enforce non-stackable exclusivity (cannot combine with already-applied coupons and blocks subsequent coupons).",
    "3. Tax (`src/tax/v2-engine.ts`, exported from `src/tax/index.ts`): `calculateTaxV2(lines: readonly { grossCents: Cents; taxExempt: boolean }[], totalDiscountCents, shippingCents, regionCode, jurisdictions?): TaxBreakdownV2` — allocate `totalDiscountCents` proportionally across taxable vs. tax-exempt lines (`Math.round((totalDiscountCents * taxableGross) / totalGross)`), include shipping in `taxableShippingCents` only when `jurisdiction.taxShipping` is true (else 0), and compute `taxCents` in integer cents.",
    "4. Shipping (`src/shipping/v2-quote.ts`, exported from `src/shipping/index.ts`): `selectShippingQuoteV2(zone, totalWeightGrams, netMerchandiseCents, preferredCarrierId?, rules?): ShippingQuoteV2` — honor explicit `preferredCarrierId` if specified (throwing if unavailable in zone), otherwise choose cheapest carrier breaking ties by lowest `estimatedDays`, setting `freeShippingApplied` when the free-shipping threshold applies.",
    "5. Inventory (`src/inventory/v2-hold.ts`, exported from `src/inventory/index.ts`): `validateInventoryHoldsV2(ledger, orderId, items): InventoryCheckV2` — aggregate duplicate SKUs (case-insensitive), validate positive integer quantities, return atomic holds (`ok: true`, empty `shortfalls`) or `ok: false` with empty `holds` and all `shortfalls` when any SKU is short.",
    "6. Checkout Orchestrator (`src/checkout/v2-orchestrator.ts`, exported from `src/checkout/index.ts` and `src/index.ts`): `quoteCheckoutV2(catalog, ledger, request, deps?): CheckoutV2Quote` composing all 4 subsystems (`grandTotalCents = discount.netMerchandiseCents + shipping.costCents + tax.taxCents`).",
    "7. Reporting (`src/reporting/v2-summary.ts`, exported from `src/reporting/index.ts`): `summarizeCheckoutV2(quote, itemCount): CheckoutV2ReportSummary` (`discountRatioPct` rounded to 2 decimals, `formattedTotal`, `fulfillable: quote.inventory.ok`, `appliedCoupons: quote.discount.appliedCodes`).",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "README.md": README_MD,
    "src/index.ts": BASELINE_ROOT_INDEX_TS,
    "src/shared/money.ts": SHARED_MONEY_TS,
    "src/shared/result.ts": SHARED_RESULT_TS,
    "src/shared/ids.ts": SHARED_IDS_TS,
    "src/shared/clock.ts": SHARED_CLOCK_TS,
    "src/shared/validation.ts": SHARED_VALIDATION_TS,
    "src/catalog/types.ts": CATALOG_TYPES_TS,
    "src/catalog/repository.ts": CATALOG_REPO_TS,
    "src/catalog/search.ts": CATALOG_SEARCH_TS,
    "src/catalog/index.ts": CATALOG_INDEX_TS,
    "src/inventory/types.ts": INVENTORY_TYPES_TS,
    "src/inventory/stock-ledger.ts": INVENTORY_LEDGER_TS,
    "src/inventory/reservation.ts": INVENTORY_RESERVATION_TS,
    "src/inventory/index.ts": INVENTORY_INDEX_TS,
    "src/pricing/types.ts": PRICING_TYPES_TS,
    "src/pricing/tier-pricing.ts": PRICING_TIER_TS,
    "src/pricing/bundle-pricing.ts": PRICING_BUNDLE_TS,
    "src/pricing/index.ts": PRICING_INDEX_TS,
    "src/discounts/types.ts": DISCOUNTS_TYPES_TS,
    "src/discounts/coupon-engine.ts": DISCOUNTS_COUPON_TS,
    "src/discounts/promo-rules.ts": DISCOUNTS_PROMO_TS,
    "src/discounts/index.ts": DISCOUNTS_INDEX_TS,
    "src/tax/types.ts": TAX_TYPES_TS,
    "src/tax/jurisdictions.ts": TAX_JURISDICTIONS_TS,
    "src/tax/calculator.ts": TAX_CALCULATOR_TS,
    "src/tax/index.ts": TAX_INDEX_TS,
    "src/shipping/types.ts": SHIPPING_TYPES_TS,
    "src/shipping/carriers.ts": SHIPPING_CARRIERS_TS,
    "src/shipping/rate-table.ts": SHIPPING_RATE_TABLE_TS,
    "src/shipping/index.ts": SHIPPING_INDEX_TS,
    "src/checkout/types.ts": CHECKOUT_TYPES_TS,
    "src/checkout/orchestrator.ts": CHECKOUT_ORCHESTRATOR_TS,
    "src/checkout/index.ts": CHECKOUT_INDEX_TS,
    "src/reporting/audit-log.ts": REPORTING_AUDIT_TS,
    "src/reporting/summary.ts": REPORTING_SUMMARY_TS,
    "src/reporting/index.ts": REPORTING_INDEX_TS,
    "test/baseline.test.ts": BASELINE_TEST_TS,
  },
  perMergeVerifyCommands: ["npm test"],
  finalVerifyCommands: ["npm test"],
  acceptanceTests: {
    "__grade__/checkout-v2.acceptance.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: ["node --test test/*.test.ts __grade__/*.test.ts"],
  reference: {
    draft: {
      swarmRecommendation: {
        recommended: true,
        rationale:
          "36-file multi-module repo with 4 cleanly decoupled domain subsystems (discounts, tax, shipping, inventory) and 2 downstream consumers (checkout, reporting) after shared V2 type definitions.",
      },
      contractsMarkdown: [
        "# Contracts — Modular Commerce Checkout V2",
        "",
        "## Shared Types (`src/checkout/v2-types.ts`)",
        "- `CheckoutV2Request`, `DiscountBreakdownV2`, `InventoryCheckV2`, `ShippingQuoteV2`, `TaxBreakdownV2`, `CheckoutV2Quote`, `CheckoutV2ReportSummary`, `CheckoutV2Deps`",
        "",
        "## Subsystem Exports",
        "- `evaluateStackedDiscountsV2` (`src/discounts/v2-stacking.ts` -> `src/discounts/index.ts`)",
        "- `calculateTaxV2` (`src/tax/v2-engine.ts` -> `src/tax/index.ts`)",
        "- `selectShippingQuoteV2` (`src/shipping/v2-quote.ts` -> `src/shipping/index.ts`)",
        "- `validateInventoryHoldsV2` (`src/inventory/v2-hold.ts` -> `src/inventory/index.ts`)",
        "- `quoteCheckoutV2` (`src/checkout/v2-orchestrator.ts` -> `src/checkout/index.ts`)",
        "- `summarizeCheckoutV2` (`src/reporting/v2-summary.ts` -> `src/reporting/index.ts`)",
      ].join("\n"),
      tasks: [
        {
          id: "v2-types",
          title: "Define Checkout V2 shared domain contracts",
          description: "Create src/checkout/v2-types.ts with all Checkout V2 interfaces.",
          dependsOn: [],
          ownedPaths: ["src/checkout/v2-types.ts"],
          acceptanceCriteria: ["All CheckoutV2 types exported cleanly"],
          complexity: "low",
          risk: "low",
        },
        {
          id: "discounts-v2",
          title: "Implement coupon stacking engine V2",
          description: "Create src/discounts/v2-stacking.ts and export evaluateStackedDiscountsV2 from src/discounts/index.ts.",
          dependsOn: ["v2-types"],
          ownedPaths: ["src/discounts/v2-stacking.ts", "src/discounts/index.ts"],
          acceptanceCriteria: ["Sequential stacking and non-stackable exclusivity work"],
          complexity: "medium",
          risk: "medium",
        },
        {
          id: "tax-v2",
          title: "Implement proportional jurisdiction tax engine V2",
          description: "Create src/tax/v2-engine.ts and export calculateTaxV2 from src/tax/index.ts.",
          dependsOn: ["v2-types"],
          ownedPaths: ["src/tax/v2-engine.ts", "src/tax/index.ts"],
          acceptanceCriteria: ["Tax-exempt lines excluded and taxShipping respected"],
          complexity: "medium",
          risk: "medium",
        },
        {
          id: "shipping-v2",
          title: "Implement shipping carrier quote selector V2",
          description: "Create src/shipping/v2-quote.ts and export selectShippingQuoteV2 from src/shipping/index.ts.",
          dependsOn: ["v2-types"],
          ownedPaths: ["src/shipping/v2-quote.ts", "src/shipping/index.ts"],
          acceptanceCriteria: ["Cheapest carrier selection and free-shipping threshold work"],
          complexity: "medium",
          risk: "low",
        },
        {
          id: "inventory-v2",
          title: "Implement atomic inventory hold validator V2",
          description: "Create src/inventory/v2-hold.ts and export validateInventoryHoldsV2 from src/inventory/index.ts.",
          dependsOn: ["v2-types"],
          ownedPaths: ["src/inventory/v2-hold.ts", "src/inventory/index.ts"],
          acceptanceCriteria: ["Duplicate SKU aggregation and atomic shortfalls work"],
          complexity: "medium",
          risk: "medium",
        },
        {
          id: "checkout-v2",
          title: "Wire Checkout V2 orchestrator",
          description: "Create src/checkout/v2-orchestrator.ts and export V2 API from src/checkout/index.ts.",
          dependsOn: ["discounts-v2", "tax-v2", "shipping-v2", "inventory-v2"],
          ownedPaths: ["src/checkout/v2-orchestrator.ts", "src/checkout/index.ts"],
          acceptanceCriteria: ["quoteCheckoutV2 composes all subsystems cleanly"],
          complexity: "medium",
          risk: "medium",
        },
        {
          id: "reporting-v2",
          title: "Implement Checkout V2 summary reporter",
          description: "Create src/reporting/v2-summary.ts and export summarizeCheckoutV2 from src/reporting/index.ts.",
          dependsOn: ["v2-types"],
          ownedPaths: ["src/reporting/v2-summary.ts", "src/reporting/index.ts"],
          acceptanceCriteria: ["summarizeCheckoutV2 formats totals and discount ratio accurately"],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ["npm test"],
      suggestedFinalVerifyCommands: ["npm test"],
      assumptions: ["src/index.ts already re-exports all subsystem index barrels."],
      risks: ["Rounding drift on proportional tax discounts must use integer cents."],
    },
    steps: [
      {
        taskId: "v2-types",
        files: { "src/checkout/v2-types.ts": REF_V2_TYPES_TS },
      },
      {
        taskId: "discounts-v2",
        files: {
          "src/discounts/v2-stacking.ts": REF_DISCOUNTS_V2_TS,
          "src/discounts/index.ts": REF_DISCOUNTS_INDEX_TS,
        },
      },
      {
        taskId: "tax-v2",
        files: {
          "src/tax/v2-engine.ts": REF_TAX_V2_TS,
          "src/tax/index.ts": REF_TAX_INDEX_TS,
        },
      },
      {
        taskId: "shipping-v2",
        files: {
          "src/shipping/v2-quote.ts": REF_SHIPPING_V2_TS,
          "src/shipping/index.ts": REF_SHIPPING_INDEX_TS,
        },
      },
      {
        taskId: "inventory-v2",
        files: {
          "src/inventory/v2-hold.ts": REF_INVENTORY_V2_TS,
          "src/inventory/index.ts": REF_INVENTORY_INDEX_TS,
        },
      },
      {
        taskId: "checkout-v2",
        files: {
          "src/checkout/v2-orchestrator.ts": REF_CHECKOUT_V2_ORCHESTRATOR_TS,
          "src/checkout/index.ts": REF_CHECKOUT_INDEX_TS,
        },
      },
      {
        taskId: "reporting-v2",
        files: {
          "src/reporting/v2-summary.ts": REF_REPORTING_V2_TS,
          "src/reporting/index.ts": REF_REPORTING_INDEX_TS,
        },
      },
    ],
  },
};
