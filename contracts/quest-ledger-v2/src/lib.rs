#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Symbol,
};

pub mod storage;
#[cfg(test)]
mod test;
pub mod types;

pub use types::QuestRewardConfig;

use crate::storage::Storage;

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Admin,
    Initialized,
    Paused,
    /// Legacy quest-only completion key (kept for explicit migration)
    QuestCompletion(u64),
    CompletionQueue,
    RewardDelay(u64), // quest_id
    QuestConfig(u64), // quest_id
    TotalQuests,
    QueueSnapshot(u64), // timestamp
    /// Trusted authority permitted to attest and record quest completions
    CompletionAuthority,
    /// Canonical per-player completion key: (quest_id, player)
    PlayerQuestCompletion(u64, Address),
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct QuestCompletion {
    pub quest_id: u64,
    pub player: Address,
    pub completed_at: u64,
    pub reward_amount: i128,
    pub reward_token: Address,
    pub status: Symbol, // "PENDING", "PROCESSED", "DELAYED"
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct CompletionQueueSnapshot {
    pub timestamp: u64,
    pub total_pending: u32,
    pub total_processing: u32,
    pub total_delayed: u32,
    pub oldest_pending: Option<u64>,
    pub newest_pending: Option<u64>,
    pub average_processing_time: u64,
    pub queue_health_score: u32, // 0-100
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct RewardDelayAccessor {
    pub quest_id: u64,
    pub base_delay: u64,
    pub current_delay: u64,
    pub delay_reason: Symbol,
    pub estimated_processing_time: u64,
    pub priority_level: u32, // 1-5, 1 being highest priority
    pub can_expedite: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct QueueMetrics {
    pub total_completions: u32,
    pub pending_completions: u32,
    pub processing_completions: u32,
    pub delayed_completions: u32,
    pub failed_completions: u32,
    pub average_completion_time: u64,
    pub throughput_per_hour: u32,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    Paused = 4,
    QuestNotFound = 5,
    CompletionNotFound = 6,
    InvalidQuestId = 7,
    InvalidAmount = 8,
    QuestAlreadyCompleted = 9,
    InvalidDelay = 10,
}

#[contract]
pub struct QuestLedgerV2;

#[contractimpl]
impl QuestLedgerV2 {
    /// Initialize the contract with admin (also initial completion authority)
    pub fn init(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().persistent().has(&DataKey::Initialized) {
            return Err(Error::AlreadyInitialized);
        }

        env.storage().persistent().set(&DataKey::Admin, &admin);
        Storage::set_completion_authority(&env, &admin);
        env.storage().persistent().set(&DataKey::Initialized, &true);
        env.storage().persistent().set(&DataKey::Paused, &false);
        Storage::set_total_quests(&env, 0);

        Ok(())
    }

    /// Set the trusted completion authority (admin only)
    pub fn set_completion_authority(
        env: Env,
        admin: Address,
        authority: Address,
    ) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_admin(&env, &admin)?;
        Self::require_not_paused(&env)?;

        Storage::set_completion_authority(&env, &authority);
        Ok(())
    }

    /// Get the currently configured completion authority
    pub fn get_completion_authority(env: Env) -> Result<Address, Error> {
        Self::require_initialized(&env)?;
        Self::completion_authority(&env)
    }

    /// Configure authorized reward terms for a quest (admin only)
    pub fn configure_quest(
        env: Env,
        admin: Address,
        quest_id: u64,
        reward_amount: i128,
        reward_token: Address,
        active: bool,
    ) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_admin(&env, &admin)?;
        Self::require_not_paused(&env)?;

        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }
        if reward_amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let config = QuestRewardConfig {
            quest_id,
            reward_amount,
            reward_token,
            active,
        };
        Storage::set_quest_config(&env, quest_id, &config);
        Ok(())
    }

    /// Get the authorized quest reward configuration
    pub fn get_quest_config(env: Env, quest_id: u64) -> Result<QuestRewardConfig, Error> {
        Self::require_initialized(&env)?;
        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }
        Storage::get_quest_config(&env, quest_id).ok_or(Error::QuestNotFound)
    }

    /// Pause the contract (admin only)
    pub fn pause(env: Env, admin: Address) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_admin(&env, &admin)?;

        env.storage().persistent().set(&DataKey::Paused, &true);
        Ok(())
    }

    /// Unpause the contract (admin only)
    pub fn unpause(env: Env, admin: Address) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_admin(&env, &admin)?;

        env.storage().persistent().set(&DataKey::Paused, &false);
        Ok(())
    }

    /// Record quest completion for a player.
    ///
    /// Must be authorized by the configured completion authority. Reward terms
    /// are loaded exclusively from the admin-configured `QuestRewardConfig`
    /// rather than caller-supplied assertions.
    pub fn complete_quest(
        env: Env,
        authority: Address,
        player: Address,
        quest_id: u64,
    ) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_not_paused(&env)?;
        Self::require_completion_authority(&env, &authority)?;

        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }

        let config = Storage::get_quest_config(&env, quest_id).ok_or(Error::QuestNotFound)?;
        if !config.active {
            return Err(Error::QuestNotFound);
        }
        if config.reward_amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        // Check if quest is already completed by this specific player
        if Storage::has_quest_completion(&env, quest_id, &player) {
            return Err(Error::QuestAlreadyCompleted);
        }

        let completion = QuestCompletion {
            quest_id,
            player: player.clone(),
            completed_at: env.ledger().timestamp(),
            reward_amount: config.reward_amount,
            reward_token: config.reward_token,
            status: symbol_short!("PENDING"),
        };

        Storage::set_player_quest_completion(&env, quest_id, &player, &completion);

        // Update total quests counter
        let current_total = Storage::get_total_quests(&env);
        Storage::set_total_quests(&env, current_total.saturating_add(1));

        Ok(())
    }

    /// Explicitly migrate a legacy `QuestCompletion(quest_id)` record to the
    /// per-player `PlayerQuestCompletion(quest_id, player)` key (admin only).
    pub fn migrate_legacy_completion(env: Env, admin: Address, quest_id: u64) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_admin(&env, &admin)?;

        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }

        let legacy = Storage::get_legacy_quest_completion(&env, quest_id)
            .ok_or(Error::CompletionNotFound)?;

        if !Storage::has_player_quest_completion(&env, quest_id, &legacy.player) {
            Storage::set_player_quest_completion(&env, quest_id, &legacy.player, &legacy);
        }
        Storage::remove_legacy_quest_completion(&env, quest_id);

        Ok(())
    }

    /// Set reward delay for a quest
    pub fn set_reward_delay(
        env: Env,
        admin: Address,
        quest_id: u64,
        delay_seconds: u64,
        reason: Symbol,
    ) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_admin(&env, &admin)?;
        Self::require_not_paused(&env)?;

        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }

        let delay_accessor = RewardDelayAccessor {
            quest_id,
            base_delay: delay_seconds,
            current_delay: delay_seconds,
            delay_reason: reason,
            estimated_processing_time: delay_seconds.saturating_add(3600),
            priority_level: 3, // Default medium priority
            can_expedite: true,
        };

        Storage::set_reward_delay(&env, quest_id, &delay_accessor);

        Ok(())
    }

    /// Get completion queue snapshot
    pub fn get_completion_queue_snapshot(env: Env) -> Result<CompletionQueueSnapshot, Error> {
        Self::require_initialized(&env)?;

        let current_time = env.ledger().timestamp();
        let total_quests = Storage::get_total_quests(&env);

        let snapshot = CompletionQueueSnapshot {
            timestamp: current_time,
            total_pending: total_quests as u32,
            total_processing: 0,
            total_delayed: 0,
            oldest_pending: if total_quests > 0 {
                Some(current_time.saturating_sub(3600))
            } else {
                None
            },
            newest_pending: if total_quests > 0 {
                Some(current_time)
            } else {
                None
            },
            average_processing_time: 1800, // 30 minutes default
            queue_health_score: if total_quests < 100 { 90 } else { 70 },
        };

        Storage::set_queue_snapshot(&env, current_time, &snapshot);

        Ok(snapshot)
    }

    /// Get reward delay accessor for a quest
    pub fn get_reward_delay_accessor(
        env: Env,
        quest_id: u64,
    ) -> Result<RewardDelayAccessor, Error> {
        Self::require_initialized(&env)?;

        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }

        let delay_accessor =
            Storage::get_reward_delay(&env, quest_id).unwrap_or(RewardDelayAccessor {
                quest_id,
                base_delay: 0,
                current_delay: 0,
                delay_reason: symbol_short!("NONE"),
                estimated_processing_time: 300, // 5 minutes default
                priority_level: 3,
                can_expedite: true,
            });

        Ok(delay_accessor)
    }

    /// Get quest completion details for a specific (quest_id, player)
    pub fn get_quest_completion(
        env: Env,
        quest_id: u64,
        player: Address,
    ) -> Result<QuestCompletion, Error> {
        Self::require_initialized(&env)?;

        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }

        Storage::get_quest_completion(&env, quest_id, &player).ok_or(Error::CompletionNotFound)
    }

    /// Update completion status for a specific (quest_id, player)
    pub fn update_completion_status(
        env: Env,
        admin: Address,
        quest_id: u64,
        player: Address,
        new_status: Symbol,
    ) -> Result<(), Error> {
        Self::require_initialized(&env)?;
        Self::require_admin(&env, &admin)?;
        Self::require_not_paused(&env)?;

        if quest_id == 0 {
            return Err(Error::InvalidQuestId);
        }

        let (mut completion, from_legacy) =
            if let Some(record) = Storage::get_player_quest_completion(&env, quest_id, &player) {
                (record, false)
            } else if let Some(legacy) = Storage::get_legacy_quest_completion(&env, quest_id) {
                if legacy.player == player {
                    (legacy, true)
                } else {
                    return Err(Error::CompletionNotFound);
                }
            } else {
                return Err(Error::CompletionNotFound);
            };

        completion.status = new_status;
        Storage::set_player_quest_completion(&env, quest_id, &player, &completion);
        if from_legacy {
            Storage::remove_legacy_quest_completion(&env, quest_id);
        }

        Ok(())
    }

    /// Get queue metrics
    pub fn get_queue_metrics(env: Env) -> Result<QueueMetrics, Error> {
        Self::require_initialized(&env)?;

        let total_quests = Storage::get_total_quests(&env);

        Ok(QueueMetrics {
            total_completions: total_quests as u32,
            pending_completions: total_quests as u32,
            processing_completions: 0,
            delayed_completions: 0,
            failed_completions: 0,
            average_completion_time: 1800, // 30 minutes
            throughput_per_hour: 10,       // Default throughput
        })
    }

    // Helper functions
    fn require_initialized(env: &Env) -> Result<(), Error> {
        if !env.storage().persistent().has(&DataKey::Initialized) {
            return Err(Error::NotInitialized);
        }
        Ok(())
    }

    fn require_admin(env: &Env, caller: &Address) -> Result<(), Error> {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        if caller != &admin {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    fn completion_authority(env: &Env) -> Result<Address, Error> {
        if let Some(authority) = Storage::get_completion_authority(env) {
            return Ok(authority);
        }
        env.storage()
            .persistent()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)
    }

    fn require_completion_authority(env: &Env, caller: &Address) -> Result<(), Error> {
        caller.require_auth();
        let authority = Self::completion_authority(env)?;
        if caller != &authority {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    fn require_not_paused(env: &Env) -> Result<(), Error> {
        let paused: bool = env
            .storage()
            .persistent()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        if paused {
            return Err(Error::Paused);
        }
        Ok(())
    }
}
