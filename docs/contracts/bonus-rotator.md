# bonus-rotator

## Public Methods

### `cycle_state`
Classifies `cycle` against ledger time `now` using the half-open active window `starts_at <= now < ends_at` (#1752).

```rust
pub fn cycle_state(cycle: Option<&BonusCycle>, now: u64) -> CycleState
```

#### Parameters

| Name | Type |
|------|------|
| `cycle` | `Option<&BonusCycle>` |
| `now` | `u64` |

#### Return Type

`CycleState`

### `init`
```rust
pub fn init(env: Env, admin: Address)
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |

### `set_paused`
```rust
pub fn set_paused(env: Env, admin: Address, paused: bool)
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `paused` | `bool` |

### `set_active_cycle`
Configures the bonus cycle. The cycle is validated before it is stored: `cycle_id` must be non-zero, `bonus_bps` in `1..=MAX_BONUS_BPS`, `starts_at < ends_at`, and `ends_at` in the future. A cycle may start in the future; it is then reported as `Scheduled`.

```rust
pub fn set_active_cycle(env: Env, admin: Address, cycle_id: u64, bonus_bps: u32, starts_at: u64, ends_at: u64) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `cycle_id` | `u64` |
| `bonus_bps` | `u32` |
| `starts_at` | `u64` |
| `ends_at` | `u64` |

#### Return Type

`Result<(), Error>`

### `active_bonus_cycle_snapshot`
Reports the configured cycle and whether it is active right now. `has_active_cycle` is true only inside `starts_at <= now < ends_at`; `is_configured` is true whenever a cycle record exists.

```rust
pub fn active_bonus_cycle_snapshot(env: Env) -> ActiveBonusCycleSnapshot
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`ActiveBonusCycleSnapshot`

### `next_rollover_at`
```rust
pub fn next_rollover_at(env: Env) -> u64
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`u64`

### `rotator_status_summary`
```rust
pub fn rotator_status_summary(env: Env) -> RotatorStatusSummary
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`RotatorStatusSummary`

### `cycle_delay`
```rust
pub fn cycle_delay(env: Env) -> CycleDelay
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`CycleDelay`

