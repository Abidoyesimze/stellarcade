# prize-router-v2

## Public Methods

### `init`
```rust
pub fn init(env: Env, admin: Address) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |

#### Return Type

`Result<(), Error>`

### `set_delay`
```rust
pub fn set_delay(env: Env, admin: Address, delay_ledgers: u32) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `delay_ledgers` | `u32` |

#### Return Type

`Result<(), Error>`

### `set_pressure_threshold`
```rust
pub fn set_pressure_threshold(env: Env, admin: Address, threshold: u32) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `threshold` | `u32` |

#### Return Type

`Result<(), Error>`

### `set_paused`
```rust
pub fn set_paused(env: Env, admin: Address, paused: bool) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `paused` | `bool` |

#### Return Type

`Result<(), Error>`

### `migrate_legacy_queue`
Explicitly migrate legacy schema-v1 `Queue` (`Vec<PendingPayout>`) entries into schema-v2 stable-ID storage. Returns the number of migrated payouts.

```rust
pub fn migrate_legacy_queue(env: Env, admin: Address) -> Result<u32, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |

#### Return Type

`Result<u32, Error>`

### `enqueue_payout`
Enqueue a payout into the delay queue and return its immutable payout ID.

```rust
pub fn enqueue_payout(env: Env, admin: Address, recipient: Address, amount: i128) -> Result<u64, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `recipient` | `Address` |
| `amount` | `i128` |

#### Return Type

`Result<u64, Error>`

### `release_payout`
Release a mature pending payout by its immutable ID.  Rejects already-released IDs with `Error::PayoutAlreadyReleased`, unknown IDs with `Error::PayoutNotFound`, and immature payouts whose `release_after` ledger has not yet been reached with `Error::PayoutNotReleasable`.  Note: Queue release alone only removes the queued record and does not execute or prove an underlying token transfer.

```rust
pub fn release_payout(env: Env, admin: Address, payout_id: u64) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `payout_id` | `u64` |

#### Return Type

`Result<(), Error>`

### `storage_version`
Return the current storage schema version.

```rust
pub fn storage_version(env: Env) -> u32
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`u32`

### `get_payout`
Return a pending payout entry by its immutable ID.

```rust
pub fn get_payout(env: Env, payout_id: u64) -> Option<PayoutEntry>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `payout_id` | `u64` |

#### Return Type

`Option<PayoutEntry>`

### `list_pending_payouts`
Return a bounded slice of pending payouts starting at `offset` with at most `min(limit, MAX_ENUMERATION_LIMIT)` entries.

```rust
pub fn list_pending_payouts(env: Env, offset: u32, limit: u32) -> Vec<PayoutEntry>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `offset` | `u32` |
| `limit` | `u32` |

#### Return Type

`Vec<PayoutEntry>`

### `route_pressure_summary`
Return a route pressure summary for the current queue state.  Zero-state (empty queue): all counts/amounts 0, `overloaded` false.

```rust
pub fn route_pressure_summary(env: Env) -> RoutePressureSummary
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`RoutePressureSummary`

### `payout_delay`
Return delay information for a specific payout by its immutable ID.  Zero-state: `found` false when no pending payout exists for `payout_id`.

```rust
pub fn payout_delay(env: Env, payout_id: u64) -> PayoutDelayInfo
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `payout_id` | `u64` |

#### Return Type

`PayoutDelayInfo`

### `queue_length`
Return the current queue length.

```rust
pub fn queue_length(env: Env) -> u32
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`u32`

### `fee_slippage`
Return the configured fee slippage (defaults to 0).

```rust
pub fn fee_slippage(env: Env) -> u32
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`u32`

### `set_fee_slippage`
Set the fee slippage. Admin only.

```rust
pub fn set_fee_slippage(env: Env, admin: Address, slippage: u32) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `slippage` | `u32` |

#### Return Type

`Result<(), Error>`

### `routing_paths_summary`
Return a summary of routing paths and configuration.

```rust
pub fn routing_paths_summary(env: Env) -> RoutingPathsSummary
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`RoutingPathsSummary`

