# Holysinner ERP — API reference

All endpoints live under **`/api`** on the same origin as the app: the Vite proxy in development, the `vercel.json` rewrite in production. Everything is JSON. The source of truth is the code: routes in `src/modules/*/routes.ts`, input schemas in `src/shared/schemas.ts`, shapes in `src/shared/types.ts`, and access rules in `src/lib/access.ts`.

## Conventions

**Authentication**
- `POST /auth/login` returns a short-lived **access token** (15 minutes) and sets an httpOnly **refresh cookie** `hs_refresh` (30 days, path `/api/auth`, `SameSite=Lax`, `Secure` in production).
- Send the access token as `Authorization: Bearer <token>` on every other call.
- When a call returns **401**, call `POST /auth/refresh` once and retry. If the refresh also returns 401, the session is over: show the login page.

**Access (modules)**
- Each user has a list of modules: `dashboard`, `pos`, `returns`, `inventory`, `barcodes`, `purchases`, `trips`, `online`, `customers`, `finance`, `analytics`, `investors`, `users`, `settings`.
- In this document, "Who" lists the modules that may call an endpoint. Having **any one** of them is enough.
- "Owner" means the user's role must be Owner.
- "Any user" means any logged-in user.

**Data shown or hidden by role**
- **Unit cost** (on products, sale items and purchase items) is removed unless the user has `finance`, `investors`, `analytics`, `inventory` or `purchases`.
- **Other users' phone numbers and modules** are removed unless the user has `users`. Their **salaries** are removed unless the user has `finance`.

**Errors** always look like this, with an HTTP status of 400, 401, 403, 404, 409 or 500:
```json
{ "error": { "code": "payment_mismatch", "message": "Payments add up to ₹998, but the bill is ₹999" } }
```
- The `message` is safe to show to staff as-is.
- Input errors use code `invalid_input`, and the message names the field, e.g. `"payments.0.amount: Too small: expected number to be >0"`.
- A unique-key race (two saves at the same instant) returns 409 `conflict`.
- Unexpected failures return 500 `server_error` with a generic message. The details are logged to `app_logs` with no customer data.

**Value formats**
- **Money:** rupees as numbers with at most 2 decimals, capped at ₹100 crore.
- **Dates:** ISO 8601 strings with a time zone, e.g. `2026-12-04T10:30:00.000Z`. Months and financial years follow Indian time (IST).
- **Ids:** short strings (`s123`, `c1401`, `pu37`, `t10`, `CN-105`). Variant ids are SKUs, e.g. `SH-002-BEI-M`.
- **Missing values:** a field the database doesn't have can come back as `null` (e.g. a customer's `email`). Fields marked `?` in the types below can be absent or `null`.

---

## Health

| | |
|---|---|
| **GET `/health`** | No login needed. |
| Used for | Uptime checks, and the keep-alive ping that stops Supabase pausing the project. Runs `select 1`. |
| Returns | `{ ok: true, db: "postgres" \| "pglite", dbMs: number }` |

---

## Auth — `/auth`

### POST `/auth/login`
- **Who:** no login needed.
- **Used for:** staff sign-in with mobile number and PIN.
- **Takes:** `{ phone: "9847011111", pin: "1234" }`. The phone is 10 digits starting 6–9; the PIN is 4–6 digits.
- **Returns:** `{ accessToken, expiresIn: 900, user: User }` and sets the `hs_refresh` cookie.
- **Errors:**
  - 401 `invalid_login`: the same answer for an unknown phone, a wrong PIN, and a locked account.
  - Five wrong PINs lock the account for 15 minutes. The owner's PIN reset unlocks it.

### POST `/auth/refresh`
- **Who:** needs the refresh cookie.
- **Used for:** getting a new access token. Each call rotates the cookie.
- **Takes:** nothing (the cookie).
- **Returns:** the same shape as login. With **no cookie at all** (first visit, after logout): 200 `{ user: null }`, meaning nobody is signed in.
- **Errors:**
  - 401 when the cookie is expired, revoked or unknown.
  - Reused within 30 s of being rotated (another tab, a reload): 401 `refresh_raced`. Wait a moment and call refresh again; the browser will have the new cookie.
  - An old cookie reused more than 30 s after it was rotated is treated as stolen, and all of that user's sessions end.

### POST `/auth/logout`
- **Who:** needs the refresh cookie.
- **Used for:** signing out on this device. Revokes the refresh cookie and clears it.
- **Returns:** `{ ok: true }`

### GET `/auth/me`
- **Who:** any user.
- **Returns:** `{ user: User }`

---

## Startup — `/bootstrap`, `/activity`

### GET `/bootstrap`
- **Who:** any user.
- **Used for:** filling the whole app after login, in one call. The response is streamed so it can't hit Vercel's 4.5 MB limit.
- **Returns:** one object with `me: User`, these slices, and `supplierDues: number`. A slice the user may not read comes back as `[]` (or `0`).

  | Slice | Contents | Read by |
  |---|---|---|
  | `settings` | `Settings` | any user |
  | `offers` | `Offer[]` | any user |
  | `users` | `User[]`: everyone's name, role and active flag; more per the rules in Conventions | any user |
  | `products` | `Product[]` (cost removed per role) | any user |
  | `variants` | `Variant[]` | any user |
  | `customers` | `Customer[]` | customers, pos, returns, online, analytics |
  | `sales` | `Sale[]` from the **last 12 months**, plus older bills that returns in that window point at | dashboard, analytics, returns, customers, pos, investors, online, finance, inventory |
  | `returns` | `ReturnEntry[]` | returns, pos, analytics, dashboard |
  | `creditNotes` | `CreditNote[]` | pos, returns |
  | `suppliers` | `Supplier[]` | purchases, inventory, finance |
  | `purchases` | `Purchase[]` (item cost removed per role) | purchases, finance, trips |
  | `trips` | `Trip[]`: allowance, advance, payment, expenses and settled totals are zeroed except for trips, finance and investors | trips, purchases, finance, dashboard, investors |
  | `transfers` | `Transfer[]` | inventory, online |
  | `expenses` | `Expense[]` | finance, investors |
  | `salaryPayments` | `SalaryPayment[]` | finance, investors |
  | `audit` | `AuditEntry[]`, the latest 100 the user may see | any user |
  | `supplierDues` | total still owed to suppliers (₹) | dashboard, purchases |

### GET `/activity?limit=100`
- **Who:** any user.
- **Used for:** the activity feed. The owner sees everything; others see only actions from their own modules. Investors never see "Profit shares updated", which names every holder.
- **Takes:** `limit`, 1–300 (default 100).
- **Returns:** `AuditEntry[]`, newest first.

---

## Users — `/users`

All `/users` endpoints need the `users` module. Changes are **Owner only**.

### GET `/users`
- **Returns:** `User[]`: id, name, role, phone, salary, modules, sharePct, hue, active. PIN hashes and lockout fields are never sent.

### POST `/users` (Owner)
- **Used for:** adding a staff member who can log in.
- **Takes:**
  ```json
  { "name": "Anjali Varghese", "phone": "9847012121", "pin": "1111", "role": "Cashier",
    "salary": 15000, "modules": ["pos", "returns"], "hue": 200 }
  ```
  - `role` is one of Owner, Manager, Cashier, Purchase, Investor.
  - `salary` defaults to 0, and `hue` is optional.
  - Profit shares are set through `PUT /investors/shares`, not here.
- **Returns:** `201 User`
- **Errors:** 409 when the phone is already used.

### PATCH `/users/:id` (Owner)
- **Used for:** editing a user's details or access, or deactivating and reactivating them.
- **Takes:** any of `{ name, phone, role, salary, modules, hue, active }`. Only the fields sent change.
- **Returns:** `User`
- **Notes:**
  - Deactivating someone signs them out everywhere at once.
  - The owner can't deactivate themselves, drop their own `users` module, or change their own role (400 `self_lockout`).

### PUT `/users/:id/pin` (Owner)
- **Used for:** resetting a forgotten PIN. It also unlocks the account and signs the user out on every device.
- **Takes:** `{ pin: "4321" }`
- **Returns:** `{ ok: true }`

---

## Settings and offers — `/settings`, `/offers`

### GET `/settings`
- **Who:** any user.
- **Returns:** `Settings`: shopName, tagline, address, state, gstin, phone, receiptFooter, pointsPer100, pointValue, deadStockDays, maxDiscountPct.

### PATCH `/settings`
- **Who:** settings.
- **Used for:** saving the Settings page. Each section saves on its own.
- **Takes:** any of the Settings fields. Limits:
  - `gstin` must be a valid 15-character GSTIN.
  - `pointsPer100`: 0–1000.
  - `pointValue`: ₹0–1000.
  - `deadStockDays`: 1–3650.
  - `maxDiscountPct`: 0–100. This is the most a cashier can take off a bill by hand; the Owner and Managers have no limit.
- **Returns:** `Settings`

### GET `/offers`
- **Who:** any user.
- **Returns:** `Offer[]`: `{ code, type: "percent" | "flat", value, minBill, active, description }`

### PUT `/offers/:code`
- **Who:** settings, or inventory (see below).
- **Used for:** creating or updating an offer. The code is 2–20 letters or digits and is stored in upper case.
- **Takes:** `{ type, value, minBill?, active?, description? }`. A percent offer can be at most 100.
- **Returns:** `201 Offer` when created, or `200 Offer` when updated.
- **Inventory users without Settings** may only switch the `CLEAR30` clearance offer, at up to 30%. Anything else returns 403.

---

## Catalogue — `/products`, `/variants`, `/suppliers`

### GET `/products`
- **Who:** any user.
- **Returns:** `Product[]`, with cost removed for roles that may not see it.

### POST `/products`
- **Who:** inventory.
- **Used for:** adding a product along with its full size × colour grid.
- **Takes:**
  ```json
  { "name": "Linen Shirt", "brand": "Holysinner", "category": "Shirts", "gender": "Men", "hsn": "6205",
    "cost": 700, "price": 1499, "mrp": 1599, "supplierId": "sup1",
    "sizes": ["M", "L"], "colors": ["Beige", "Olive"], "stock": 5 }
  ```
  - Prices are up to ₹10 lakh, and `stock` (the opening store stock per variant) is 0–10,000.
  - MRP is never below the price.
  - Duplicate sizes or colours are dropped ("XL", "X L" and "xl" count as one size).
- **Returns:** `201 { product: Product, variants: Variant[] }`. The SKUs and EAN-13 barcodes are generated by the server.
- **Errors:** 400 `unknown_supplier`.

### GET `/variants`
- **Who:** any user.
- **Returns:** `Variant[]`: `{ id (SKU), productId, size, color, barcode, stockOffline, stockOnline, reorderLevel }`

### GET `/variants/barcode/:code`
- **Who:** any user.
- **Used for:** scanning at the till.
- **Takes:** a barcode of 8–14 digits.
- **Returns:** `{ variant: Variant, product: Product }`, or 404.

### GET `/suppliers`
- **Who:** purchases, inventory, finance.
- **Returns:** `Supplier[]`

### POST `/suppliers`
- **Who:** purchases, inventory.
- **Takes:** `{ name, city, state, phone?, gstin? }`. Phone and GSTIN may be blank.
- **Returns:** `201 Supplier`

---

## Stock — `/stock`

### POST `/stock/adjust`
- **Who:** inventory.
- **Used for:** correcting a count (damaged, recount, gift and so on).
- **Takes:** `{ variantId, channel: "store" | "online", delta: -10000..10000 (not 0), reason }`
- **Returns:** `Variant`, with its new balances.
- **Errors:** 409 when it would go below zero ("Only N left of SKU in the store").

### POST `/stock/transfer`
- **Who:** inventory, online.
- **Used for:** moving stock between the store and online pools.
- **Takes:** `{ variantId, qty: 1..10000, from: "store" | "online" }`
- **Returns:** `201 { transfer: Transfer, variant: Variant }`
- **Errors:** 409 when the source pool doesn't have enough.

### GET `/stock/transfers`
- **Who:** inventory, online.
- **Returns:** `Transfer[]`, newest first.

Every stock change writes a row to the `stock_movements` ledger.

---

## Customers — `/customers`

### GET `/customers?q=`
- **Who:** customers, pos, returns, online, analytics.
- **Used for:** the customer list, or searching it.
- **Takes:**
  - No `q`: returns everyone, newest first.
  - `q` with 3 or more digits: searches phone numbers.
  - Anything else: searches names. At most 20 results.
- **Returns:** `Customer[]`: `{ id, name, phone, email, city, createdAt, loyaltyPoints, birthday, notes }`. `email`, `birthday` and `notes` may be `null`.

### POST `/customers`
- **Who:** customers, pos.
- **Takes:** `{ name, phone, email?, city? (default "Kochi"), birthday? ("MM-DD"), notes? }`
  - The phone is normalised: "+91 98470 12345" → "9847012345".
  - The email is trimmed and lower-cased.
- **Returns:** `201 Customer`
- **Errors:** 409 when the phone already belongs to someone.

### PATCH `/customers/:id`
- **Who:** customers.
- **Takes:** any of the add fields. `""` clears email, birthday or notes. Loyalty points can't be edited here.
- **Returns:** `Customer`

---

## Sales and credit notes — `/sales`, `/credit-notes`

### POST `/sales/checkout`
- **Who:** pos.
- **Used for:** billing at the till. The server prices everything from the database; the client sends only ids, quantities, codes and how the customer paid.
- **Takes:**
  ```json
  { "lines": [{ "variantId": "SH-002-BEI-M", "qty": 1 }],
    "customerId": "c12", "offerCode": "WELCOME10", "manualDiscount": 0, "pointsToRedeem": 0,
    "payments": [{ "mode": "credit-note", "amount": 999 }, { "mode": "cash", "amount": 500 }],
    "creditNoteNo": "CN-105", "interState": false }
  ```
  - 1–100 lines, each with qty 1–999. A SKU listed twice is merged.
  - `payments`: up to 5, in modes cash, upi, card or credit-note. At most one credit-note payment, which needs `creditNoteNo`.
  - Discounts apply in this order: offer, then manual, then points. The total is rounded to the rupee.
  - GST is 5% on items ≤ ₹2,500 and 18% above. Intra-state bills split it into CGST + SGST; inter-state bills use IGST.
- **Returns:** `201 { sale: Sale, variants: Variant[], customer?: Customer, creditNote?: CreditNote }`
  - `variants`: the new stock balances.
  - `customer`: the new points balance.
  - `creditNote`: the note's remaining balance.
- **Errors:**
  - 400 `payment_mismatch`: payments must equal the total exactly.
  - 400 `invalid_offer`: unknown, expired, or below its minimum bill.
  - 400 `discount_limit`: over the cashier's manual discount limit.
  - 400 `not_enough_points`.
  - 400 `invalid_payment`.
  - 400 `credit_note_balance`.
  - 400 `credit_note_customer`: a customer's note pays only that customer's bills.
  - 404: unknown SKU or credit note.
  - 409: not enough stock ("Only N left").
- **Invoice numbers:** `HS/<FY>/<5 digits>`, with no gaps. A refused bill gives its number back.

### GET `/sales`
- **Who:** dashboard, analytics, returns, customers, pos, investors, online, finance, inventory.
- **Returns:** `Sale[]` from the last 12 months, plus bills behind recent returns, oldest first. Item cost is removed per role. Reports cover the full history (see Reports).

### GET `/credit-notes`
- **Who:** pos, returns.
- **Used for:** finding a note at the till, including one issued or partly spent on another till.
- **Returns:** `CreditNote[]`: `{ no, customerId?, amount, balance, date }`. A note with no customer can be used by whoever holds it.

---

## Returns — `/returns`

### POST `/returns`
- **Who:** returns, pos.
- **Used for:** taking goods back as a refund, an exchange or a credit note.
- **Takes:** `{ saleId, items: [{ variantId, qty }], mode: "refund" | "exchange" | "credit-note", reason }`
- **What happens:**
  - **Amount:** each line refunds its share of what the bill actually charged, `price × qty × total / subtotal`. All refunds on a bill together never exceed its total, and the return that completes the bill brings them to exactly its total.
  - **Stock:** goes back to the bill's own channel (store or online).
  - **Exchange and credit note:** issue a credit note (`CN-<n>`) for the amount. It belongs to the bill's customer, or to whoever holds it for a walk-in. For an exchange, the till applies it to the replacement bill; anything left stays on the note.
  - **Loyalty points:** the bill's earned points are taken back in proportion to what has now been refunded, never below 0.
  - **Bill status:** becomes `partial-return` or `returned`.
- **Returns:** `201 { return: ReturnEntry, sale: Sale, variants: Variant[], creditNote?: CreditNote, customer?: Customer }`
- **Errors:**
  - 400 `not_on_bill`.
  - 400 `over_return`: more than is left to return.
  - 400 `refund_limit`: a cash, UPI or card refund can't exceed what the bill was paid that way, so the part paid by credit note goes back as a note.
  - 404: the bill doesn't exist.

### GET `/returns`
- **Who:** returns, pos, analytics, dashboard.
- **Returns:** `ReturnEntry[]`, newest first.

---

## Purchases — `/purchases`

### POST `/purchases`
- **Who:** purchases.
- **Used for:** entering a supplier's bill, which brings the stock in.
- **Takes:** `{ billNo, supplierId, date?, items: [{ variantId, qty, cost }], paid?, tripId?, channel?: "store" | "online" }`
  - 1–200 items. The bill total may be up to ₹100 crore.
  - `paid` can't exceed the total.
  - `tripId` must be a trip that has started.
  - The date can't be more than a day in the future.
- **Returns:** `201 { purchase: Purchase, variants: Variant[] }`
- **Errors:**
  - 409: the same supplier's bill number was already entered.
  - 400: unknown supplier or trip.

### POST `/purchases/payments`
- **Who:** purchases.
- **Used for:** paying a supplier. The money settles their oldest unpaid bills first.
- **Takes:** `{ supplierId, amount }`
- **Returns:** `201 { payment: { id, supplierId, amount, date, allocations: [{ purchaseId, amount }] }, purchases: Purchase[] }`
- **Errors:** 400 "Only ₹X is due to …" or "Nothing is due to …".

### GET `/purchases`
- **Who:** purchases, finance, trips.
- **Returns:** `Purchase[]`, with item cost removed per role.

---

## Buying trips — `/trips`

| Endpoint | Who | Takes | Returns |
|---|---|---|---|
| `GET /trips` | trips, purchases, finance, dashboard, investors | — | `Trip[]` (money zeroed except for trips, finance and investors) |
| `POST /trips` | trips | `{ staffId, city, state, startDate, endDate, purpose?, allowancePerDay, advance, tripPayment? }` | `201 Trip` (status `planned`) |
| `POST /trips/:id/start` | trips | — | `Trip` (status `ongoing`) |
| `POST /trips/:id/expenses` | trips | `{ label, amount }` | `Trip` |
| `DELETE /trips/:id/expenses/:index` | trips | — | `Trip` |
| `POST /trips/:id/settle` | trips | — | `Trip` (status `settled`, with frozen totals in `settled`) |

- **Status order:** planned, then ongoing, then settled. A trip can't go back a step (400 `invalid_status`), and a settled trip can't change (409).
- **Totals** are allowance × days + expenses + trip payment. The balance is the total minus the advance; a negative balance means the staff member hands money back.

---

## Finance and reports — `/expenses`, `/salaries`, `/reports`

| Endpoint | Who | Takes | Returns |
|---|---|---|---|
| `GET /expenses` | finance, investors | — | `Expense[]` |
| `POST /expenses` | finance | `{ category, amount, note?, date? }`. Category is one of Rent, Electricity, Marketing, Packaging, Shopify fees, Maintenance, Misc. | `201 Expense` |
| `GET /salaries` | finance, investors | — | `SalaryPayment[]` |
| `POST /salaries` | finance | `{ userId, month: "YYYY-MM" }`. The amount is the salary on record. | `201 SalaryPayment` |
| `GET /reports/pnl?from&to` | finance, investors | ISO dates, with `to` after `from` | Profit and loss for `[from, to)`: `{ revenue, netRevenue, tax, cogs, grossProfit, expenses, salaries, trips, netProfit }` |
| `GET /reports/gst?from&to` | finance, analytics | ISO dates | GSTR-1 tables for the period: `{ hsn[], b2cs[], documents[], totals }` |

- **Salary errors:**
  - 409: that month is already paid.
  - 400 `future_month`.
  - 400 `no_salary`: the user is inactive or has no salary.
- **P&L figures** come back unrounded; round them for display.
- **GST report:** a period reports its invoices in full and subtracts the returns dated inside it, so a filed month never changes. The browser builds the accountant's CSVs from this response.

---

## Investors — `/investors`

### GET `/investors/summary?months=6`
- **Who:** investors.
- **Takes:** `months`, 1–24 (default 6).
- **Returns:** `{ holders: [{ id, name, role, sharePct }], months: [{ month: "YYYY-MM", from, to, ...P&L fields, split: [{ id, amount }] }] }`. An Investor sees only their own row.

### PUT `/investors/shares` (Owner)
- **Used for:** setting the whole profit split at once.
- **Takes:** `{ shares: [{ userId, sharePct }] }`. The shares must total exactly 100%, with at most 2 decimals each, each person listed once, and active users only.
- **Returns:** the holders list. Anyone not listed stops holding a share.

---

## Shapes

These are the types in `src/shared/types.ts`, the same file the frontend uses.

```ts
User         { id, name, role, phone, salary, modules: ModuleKey[], sharePct?, hue, active? }
Product      { id, name, brand, category, gender, hsn, cost, price, mrp, supplierId, createdAt, hue }
Variant      { id /* SKU */, productId, size, color, barcode /* EAN-13 */, stockOffline, stockOnline, reorderLevel }
Customer     { id, name, phone, email?, city, createdAt, loyaltyPoints, birthday? /* MM-DD */, notes? }
Sale         { id, invoiceNo, date, channel, customerId?, items: SaleItem[], subtotal, discount, offerCode?,
               pointsRedeemed /* ₹ */, pointsEarned, taxTotal, total, payments: { mode, amount }[],
               cashierId, interState, status: 'paid' | 'partial-return' | 'returned' }
SaleItem     { variantId, productId, name, size, color, qty, price, cost, gstRate /* 5 | 18 */, returnedQty? }
ReturnEntry  { id, saleId, date, items: { variantId, qty, amount }[], mode, amount, creditNoteNo?, reason, userId }
CreditNote   { no, customerId?, amount, balance, date }
Supplier     { id, name, city, state, phone, gstin }
Purchase     { id, billNo, date, supplierId, items: { variantId, qty, cost }[], total, paid, tripId?, channel }
Trip         { id, staffId, city, state, startDate, endDate, purpose, allowancePerDay, advance, tripPayment,
               expenses: { label, amount }[], status, settled?: { days, allowance, expenses, payment, total, balance } }
Expense      { id, date, category, amount, note }
SalaryPayment{ id, userId, month, amount, paidOn }
Transfer     { id, date, variantId, qty, from, userId }
AuditEntry   { id, date, userId, action, detail }
Offer        { code, type, value, minBill, active, description }
Settings     { shopName, tagline, address, state, gstin, phone, receiptFooter, pointsPer100, pointValue,
               deadStockDays, maxDiscountPct }
```

## Error codes

| Code | Status | Meaning |
|---|---|---|
| `invalid_input` | 400 | The request failed validation; the message names the field |
| `invalid_login` / `unauthorized` | 401 | Wrong or unknown login, a locked account, or an expired or missing token |
| `refresh_raced` | 401 | The refresh cookie was rotated a moment ago by another tab; retry the refresh |
| `forbidden` | 403 | The user's modules or role don't allow this |
| `not_found` | 404 | No such record or route |
| `conflict` | 409 | Duplicate (phone, supplier bill, salary month), not enough stock, a settled trip, or a race |
| `payment_mismatch`, `invalid_payment`, `invalid_offer`, `discount_limit`, `not_enough_points`, `credit_note_balance`, `credit_note_customer` | 400 | Checkout |
| `not_on_bill`, `over_return`, `refund_limit` | 400 | Returns |
| `over_payment` | 400 | Supplier payment |
| `unknown_supplier`, `invalid_trip`, `future_date` | 400 | Purchases |
| `unknown_staff`, `invalid_status` | 400 | Trips |
| `no_salary`, `future_month` | 400 | Salaries |
| `unknown_user`, `self_lockout` | 400 | Investors and users |
| `server_error` | 500 | Unexpected failure; the details are in `app_logs` |
