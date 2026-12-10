---
type: BigQuery Table
title: Customers
description: One row per customer who has ever ordered.
resource: bigquery://acme.sales.customers
tags: sales
generated: { by: odcl/0.6.0, at: "2026-11-02T08:00:00Z" }
verified: { by: "process:nightly", at: "2026-11-01T02:00:00Z" }
---

# Schema

| Column        | Type   | Description                  |
|---------------|--------|------------------------------|
| `customer_id` | STRING | Globally unique customer id. |

Joined to [orders](/tables/orders.md#schema) on `customer_id`.
