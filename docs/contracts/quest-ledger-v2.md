# quest-ledger-v2

## Public Methods

### `init`
Initialize the contract with admin (also initial completion authority)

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

### `set_completion_authority`
Set the trusted completion authority (admin only)

```rust
pub fn set_completion_authority(env: Env, admin: Address, authority: Address) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `authority` | `Address` |

#### Return Type

`Result<(), Error>`

### `get_completion_authority`
Get the currently configured completion authority

```rust
pub fn get_completion_authority(env: Env) -> Result<Address, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`Result<Address, Error>`

### `configure_quest`
Configure authorized reward terms for a quest (admin only)

```rust
pub fn configure_quest(env: Env, admin: Address, quest_id: u64, reward_amount: i128, reward_token: Address, active: bool) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `quest_id` | `u64` |
| `reward_amount` | `i128` |
| `reward_token` | `Address` |
| `active` | `bool` |

#### Return Type

`Result<(), Error>`

### `get_quest_config`
Get the authorized quest reward configuration

```rust
pub fn get_quest_config(env: Env, quest_id: u64) -> Result<QuestRewardConfig, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `quest_id` | `u64` |

#### Return Type

`Result<QuestRewardConfig, Error>`

### `pause`
Pause the contract (admin only)

```rust
pub fn pause(env: Env, admin: Address) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |

#### Return Type

`Result<(), Error>`

### `unpause`
Unpause the contract (admin only)

```rust
pub fn unpause(env: Env, admin: Address) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |

#### Return Type

`Result<(), Error>`

### `complete_quest`
Record quest completion for a player.  Must be authorized by the configured completion authority. Reward terms are loaded exclusively from the admin-configured `QuestRewardConfig` rather than caller-supplied assertions.

```rust
pub fn complete_quest(env: Env, authority: Address, player: Address, quest_id: u64) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `authority` | `Address` |
| `player` | `Address` |
| `quest_id` | `u64` |

#### Return Type

`Result<(), Error>`

### `migrate_legacy_completion`
Explicitly migrate a legacy `QuestCompletion(quest_id)` record to the per-player `PlayerQuestCompletion(quest_id, player)` key (admin only).

```rust
pub fn migrate_legacy_completion(env: Env, admin: Address, quest_id: u64) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `quest_id` | `u64` |

#### Return Type

`Result<(), Error>`

### `set_reward_delay`
Set reward delay for a quest

```rust
pub fn set_reward_delay(env: Env, admin: Address, quest_id: u64, delay_seconds: u64, reason: Symbol) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `quest_id` | `u64` |
| `delay_seconds` | `u64` |
| `reason` | `Symbol` |

#### Return Type

`Result<(), Error>`

### `get_completion_queue_snapshot`
Get completion queue snapshot

```rust
pub fn get_completion_queue_snapshot(env: Env) -> Result<CompletionQueueSnapshot, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`Result<CompletionQueueSnapshot, Error>`

### `get_reward_delay_accessor`
Get reward delay accessor for a quest

```rust
pub fn get_reward_delay_accessor(env: Env, quest_id: u64) -> Result<RewardDelayAccessor, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `quest_id` | `u64` |

#### Return Type

`Result<RewardDelayAccessor, Error>`

### `get_quest_completion`
Get quest completion details for a specific (quest_id, player)

```rust
pub fn get_quest_completion(env: Env, quest_id: u64, player: Address) -> Result<QuestCompletion, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `quest_id` | `u64` |
| `player` | `Address` |

#### Return Type

`Result<QuestCompletion, Error>`

### `update_completion_status`
Update completion status for a specific (quest_id, player)

```rust
pub fn update_completion_status(env: Env, admin: Address, quest_id: u64, player: Address, new_status: Symbol) -> Result<(), Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |
| `admin` | `Address` |
| `quest_id` | `u64` |
| `player` | `Address` |
| `new_status` | `Symbol` |

#### Return Type

`Result<(), Error>`

### `get_queue_metrics`
Get queue metrics

```rust
pub fn get_queue_metrics(env: Env) -> Result<QueueMetrics, Error>
```

#### Parameters

| Name | Type |
|------|------|
| `env` | `Env` |

#### Return Type

`Result<QueueMetrics, Error>`

