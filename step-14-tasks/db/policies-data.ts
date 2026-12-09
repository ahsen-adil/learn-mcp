/**
 * Sales policy documents and product catalog descriptions for Step 08.
 * Two companies with distinct rules (Company B has a stricter 10% discount limit).
 */

export interface SeedPolicyDocument {
  orgId: string;
  documentId: string;
  title: string;
  content: string;
}

export interface SeedProductDescription {
  orgId: string;
  productId: string;
  categoryId?: string;
  name?: string;
  listPrice?: number;
  description: string;
}

export const COMPANY_A_ORG_ID = "org_stockroom_demo";
export const COMPANY_B_ORG_ID = "org_beacon_supply";

export const SEED_POLICY_DOCUMENTS: SeedPolicyDocument[] = [
  // ── Company A: Stockroom Demo / Apex Distribution (15% max discount) ──────
  {
    orgId: COMPANY_A_ORG_ID,
    documentId: "discount-policy",
    title: "Apex Distribution Discount Policy",
    content: [
      "# Apex Distribution Discount Policy",
      "",
      "1. Sales representatives may grant up to a 15% discount on standard orders without manager approval.",
      "2. Discounts above 15% and up to 25% require written regional manager approval before quoting.",
      "3. Bulk orders exceeding 50 units qualify for an automatic 10% volume tier discount.",
    ].join("\n"),
  },
  {
    orgId: COMPANY_A_ORG_ID,
    documentId: "returns-policy",
    title: "Apex Distribution Returns Policy",
    content: [
      "# Apex Distribution Returns Policy",
      "",
      "1. Unopened items in original packaging may be returned within 30 days of delivery for a full refund.",
      "2. Opened items may be returned within 14 days only if defective or damaged in transit; non-defective opened items are not eligible for return.",
      "3. Custom-configured hardware and clearance items are final sale and cannot be returned.",
    ].join("\n"),
  },
  {
    orgId: COMPANY_A_ORG_ID,
    documentId: "credit-terms",
    title: "Apex Distribution Credit Terms",
    content: [
      "# Apex Distribution Credit Terms",
      "",
      "1. Approved business accounts receive Net 30 payment terms from the invoice date.",
      "2. New customers must pay via credit card or wire transfer for their first two orders before Net 30 credit is enabled.",
      "3. Overdue invoices past 45 days accrue a 1.5% monthly late fee and pause new shipments.",
    ].join("\n"),
  },

  // ── Company B: Beacon Cold-Chain Supply (lower 10% discount limit) ────────
  {
    orgId: COMPANY_B_ORG_ID,
    documentId: "discount-policy",
    title: "Beacon Supply Discount Policy",
    content: [
      "# Beacon Supply Discount Policy",
      "",
      "1. Sales representatives may grant up to a 10% discount on standard orders without director approval.",
      "2. Discounts above 10% require written finance director sign-off and a minimum 12-month contract.",
      "3. Cold-chain medical equipment is excluded from promotional discounts except for hospital networks.",
    ].join("\n"),
  },
  {
    orgId: COMPANY_B_ORG_ID,
    documentId: "returns-policy",
    title: "Beacon Supply Returns Policy",
    content: [
      "# Beacon Supply Returns Policy",
      "",
      "1. Unopened non-perishable items may be returned within 14 days of delivery subject to a 15% restocking fee.",
      "2. Opened items, broken tamper seals, and temperature-monitored cold-chain containers cannot be returned.",
      "3. Damaged shipments must be reported with photos within 48 hours of delivery for replacement.",
    ].join("\n"),
  },
  {
    orgId: COMPANY_B_ORG_ID,
    documentId: "credit-terms",
    title: "Beacon Supply Credit Terms",
    content: [
      "# Beacon Supply Credit Terms",
      "",
      "1. Approved healthcare and lab accounts receive Net 15 payment terms from the invoice date.",
      "2. Orders over $5,000 require a 50% deposit upfront before warehouse dispatch.",
      "3. Accounts past 30 days overdue are placed on immediate credit hold.",
    ].join("\n"),
  },
];

export const SEED_PRODUCT_DESCRIPTIONS: SeedProductDescription[] = [
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-101",
    description:
      "Split-layout mechanical ergonomic keyboard with cushioned wrist rest for all-day office typing comfort.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-102",
    description:
      "Compact 2.4GHz wireless optical mouse with silent clicks and 18-month battery life for retail workstations.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-103",
    description:
      "27-inch Ultra HD 4K IPS display monitor with anti-glare coating and USB-C hub for back-office analytics.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-104",
    description:
      "Dual-motor electric height-adjustable standing desk frame supporting sit-stand ergonomics up to 300 lbs.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-105",
    description:
      "50-pack BPA-free 80mm thermal receipt paper rolls compatible with standard point-of-sale printers.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-106",
    description:
      "High-speed USB handheld 1D and 2D barcode scanner for checkout counters and warehouse receiving.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-107",
    description:
      "5-tier powder-coated steel heavy duty warehouse shelving unit rated for 2,000 lbs per shelf.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-108",
    description:
      "Fanless 8-port Gigabit Ethernet desktop network switch for connecting POS terminals and printers.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-109",
    description:
      "50-foot shielded Cat6 Gigabit Ethernet patch cable for reliable store and warehouse LAN runs.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-110",
    categoryId: "CAT-HARD",
    name: "Insulated Cold-Chain Cooler 48L",
    listPrice: 329.0,
    description:
      "Medical-grade insulated cold storage container designed for keeping vaccines, biologics, and temperature-sensitive samples cold at 2C to 8C during transit.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-111",
    categoryId: "CAT-HARD",
    name: "Industrial Label Printer ZT-410",
    listPrice: 549.0,
    description:
      "Model ZT-410 high-volume thermal transfer shipping and barcode label printer for distribution centers.",
  },
  {
    orgId: COMPANY_A_ORG_ID,
    productId: "PROD-112",
    categoryId: "CAT-HARD",
    name: "RF Inventory Terminal RX-900",
    listPrice: 429.0,
    description:
      "Rugged wireless handheld inventory terminal RX-900 with long-range scanner for cold storage and warehouse aisles.",
  },
];
