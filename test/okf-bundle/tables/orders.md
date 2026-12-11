---
type: BigQuery Table
title: Customer Orders
description: One row per completed customer order across all channels.
resource: https://console.cloud.google.com/bigquery?p=acme&d=sales&t=orders
tags: [sales, orders, revenue]
generated: { by: odcl/0.6.0, at: "2026-11-02T08:00:00Z" }
verified:
  - { by: "human:ahormati", at: "2026-11-05T09:00:00Z" }
  - { by: "process:nightly", at: "2026-11-06T02:00:00Z" }
stale_after: "2099-01-01T00:00:00Z"
sources:
  - id: storefront-docs
    resource: https://docs.acme.example/storefront/orders
    title: Storefront order events
  - resource: /datasets/sales.md
x-odcl-owner: team:sales-eng
---

# Schema

| Column        | Type    | Description                                  |
|---------------|---------|----------------------------------------------|
| `order_id`    | STRING  | Globally unique order identifier.            |
| `customer_id` | STRING  | Foreign key into [customers](customers.md).  |
| `total_usd`   | NUMERIC | Order total in US dollars.                   |

Part of the [sales dataset](../datasets/sales.md). Orders arrive within a minute.[^storefront-docs]
See also the [refunds table](refunds.md), which nobody has written yet, and the
[export script](/references/export.sql).

[^storefront-docs]: Storefront order events
