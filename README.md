# ERP API

The backend of an ERP for businesses that make things to order. A customer uploads a design, picks the options and gets an exact price. The order goes to an outside workshop that has the right machines and free capacity, and every piece moves through production steps with quality checks until it ships. The first industry is made-to-order 3D objects, printed and cast, but none of it is in the code: materials, production steps, units and checklists are data each business sets up.

One deployment serves many businesses (workspaces). Each has its staff, customers, partner workshops, catalog, prices and workflows, and its own Stripe account.

**At a glance:** 21 modules, 125 tables, 101 migrations, about 200 e2e and 105 unit spec files. Multi-tenant, with tenant isolation enforced by Postgres row-level security.

## Engineering highlights

- **Tenant isolation lives in the database.** Every tenant-owned table has forced row-level security, and every foreign key includes `tenant_id`, so a row can never point into another tenant. The API connects as a role that owns nothing and cannot change the schema.
- **Money is exact and append-only.** Amounts are `NUMERIC(18,6)`, rounded once. Every movement of money is a double-entry journal whose lines must sum to zero, and a trigger refuses edits: mistakes are fixed with a reversing entry.
- **Versioned workflows.** Pieces in production keep the workflow version they started on; editing a workflow creates a new version.
- **Safe to repeat.** Webhooks are stored once by event id, `POST` requests accept an `Idempotency-Key`, and background jobs have deterministic ids, so retries never do the work twice.
- **Every outside service has a fake.** Stripe, EasyPost, Claude, OpenAI, Pinecone and the metal price feed sit behind interfaces, so tests and local runs call none of them.

## Architecture

![System architecture](.github/architecture.png)

The staff app and the customer and partner portals call one NestJS API. The API reads and writes Postgres, puts work on Redis queues and never handles file bytes: clients upload straight to S3-compatible storage through signed links.

![Backend internals](.github/internals.png)

A request is authenticated, scoped to its tenant and validated with Zod before it reaches a module. Anything slow or external (emails, file measuring, AI runs, webhooks, payouts) becomes a job for the worker process.

## Data model

![Core tables](.github/er-overview.png)

The overview shows 21 core tables, from a catalog product to a paid partner, out of 125 in `prisma/schema.prisma`. Every table also carries a `tenant_id`, left out of the diagrams.

<details>
<summary>Catalog and pricing</summary>

![Catalog and pricing tables](.github/er-catalog-and-pricing.png)

A product has a material, a category, option groups and a workflow. Each workflow step runs always, or only when or unless chosen option values say so. Step types are priced per material from typed cost blocks, and a quote stores its breakdown and the workflow version it was priced on.

</details>

<details>
<summary>Production and quality</summary>

![Production and quality tables](.github/er-production-and-quality.png)

Each order line becomes a work-order group with one work order per piece, on a frozen workflow version. Every move is a transition with its checklist answers, photos and defect. Partners declare the step types they can do, and a job is offered to them as an assignment.

</details>

<details>
<summary>Money</summary>

![Money tables](.github/er-money.png)

Orders are paid through Stripe Checkout or invoiced, and partners are paid through Stripe Connect. Every movement of money is a ledger journal whose lines sum to zero. Webhooks land in `payment_event`, stored once and applied later by the worker.

</details>

## Tech stack

| Layer | Tools |
|---|---|
| Language and runtime | TypeScript (strict), Node.js 24 |
| API | NestJS 12, Zod validation |
| Database | PostgreSQL 16, Prisma 7 |
| Background jobs | BullMQ on Redis 7 |
| File storage | S3-compatible (MinIO locally) |
| Payments | Stripe, Stripe Connect |
| Shipping | EasyPost |
| AI | Claude, OpenAI images, Pinecone |
| Logs and errors | Pino, Sentry |
| Tests and CI | Jest (unit and e2e), GitHub Actions |
| Staging | Render, Neon |
