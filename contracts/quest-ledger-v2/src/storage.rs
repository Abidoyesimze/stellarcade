use soroban_sdk::{Address, Env, Vec};

use crate::types::QuestRewardConfig;
use crate::{CompletionQueueSnapshot, DataKey, QuestCompletion, RewardDelayAccessor};

/// Storage utilities for quest ledger v2
pub struct Storage;

impl Storage {
    /// Get all quest completion IDs
    pub fn get_all_quest_ids(env: &Env) -> Vec<u64> {
        Vec::new(env)
    }

    /// Get completion authority
    pub fn get_completion_authority(env: &Env) -> Option<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::CompletionAuthority)
    }

    /// Set completion authority
    pub fn set_completion_authority(env: &Env, authority: &Address) {
        env.storage()
            .persistent()
            .set(&DataKey::CompletionAuthority, authority);
    }

    /// Get authorized quest reward configuration
    pub fn get_quest_config(env: &Env, quest_id: u64) -> Option<QuestRewardConfig> {
        env.storage()
            .persistent()
            .get(&DataKey::QuestConfig(quest_id))
    }

    /// Set authorized quest reward configuration
    pub fn set_quest_config(env: &Env, quest_id: u64, config: &QuestRewardConfig) {
        env.storage()
            .persistent()
            .set(&DataKey::QuestConfig(quest_id), config);
    }

    /// Get per-player quest completion by (quest_id, player)
    pub fn get_player_quest_completion(
        env: &Env,
        quest_id: u64,
        player: &Address,
    ) -> Option<QuestCompletion> {
        env.storage()
            .persistent()
            .get(&DataKey::PlayerQuestCompletion(quest_id, player.clone()))
    }

    /// Set per-player quest completion by (quest_id, player)
    pub fn set_player_quest_completion(
        env: &Env,
        quest_id: u64,
        player: &Address,
        completion: &QuestCompletion,
    ) {
        env.storage().persistent().set(
            &DataKey::PlayerQuestCompletion(quest_id, player.clone()),
            completion,
        );
    }

    /// Remove per-player quest completion
    pub fn remove_player_quest_completion(env: &Env, quest_id: u64, player: &Address) {
        env.storage()
            .persistent()
            .remove(&DataKey::PlayerQuestCompletion(quest_id, player.clone()));
    }

    /// Check if per-player quest completion exists
    pub fn has_player_quest_completion(env: &Env, quest_id: u64, player: &Address) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::PlayerQuestCompletion(quest_id, player.clone()))
    }

    /// Get legacy quest completion by quest_id only
    pub fn get_legacy_quest_completion(env: &Env, quest_id: u64) -> Option<QuestCompletion> {
        env.storage()
            .persistent()
            .get(&DataKey::QuestCompletion(quest_id))
    }

    /// Remove legacy quest completion by quest_id only
    pub fn remove_legacy_quest_completion(env: &Env, quest_id: u64) {
        env.storage()
            .persistent()
            .remove(&DataKey::QuestCompletion(quest_id));
    }

    /// Check if legacy quest completion exists
    pub fn has_legacy_quest_completion(env: &Env, quest_id: u64) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::QuestCompletion(quest_id))
    }

    /// Get quest completion for a player, falling back to a matching legacy record
    pub fn get_quest_completion(
        env: &Env,
        quest_id: u64,
        player: &Address,
    ) -> Option<QuestCompletion> {
        if let Some(completion) = Self::get_player_quest_completion(env, quest_id, player) {
            return Some(completion);
        }
        Self::get_legacy_quest_completion(env, quest_id).filter(|legacy| &legacy.player == player)
    }

    /// Check whether a player has completed a quest (per-player or matching legacy record)
    pub fn has_quest_completion(env: &Env, quest_id: u64, player: &Address) -> bool {
        if Self::has_player_quest_completion(env, quest_id, player) {
            return true;
        }
        Self::get_legacy_quest_completion(env, quest_id)
            .map(|legacy| &legacy.player == player)
            .unwrap_or(false)
    }

    /// Get reward delay accessor
    pub fn get_reward_delay(env: &Env, quest_id: u64) -> Option<RewardDelayAccessor> {
        env.storage()
            .persistent()
            .get(&DataKey::RewardDelay(quest_id))
    }

    /// Set reward delay accessor
    pub fn set_reward_delay(env: &Env, quest_id: u64, delay: &RewardDelayAccessor) {
        env.storage()
            .persistent()
            .set(&DataKey::RewardDelay(quest_id), delay);
    }

    /// Get queue snapshot by timestamp
    pub fn get_queue_snapshot(env: &Env, timestamp: u64) -> Option<CompletionQueueSnapshot> {
        env.storage()
            .persistent()
            .get(&DataKey::QueueSnapshot(timestamp))
    }

    /// Set queue snapshot
    pub fn set_queue_snapshot(env: &Env, timestamp: u64, snapshot: &CompletionQueueSnapshot) {
        env.storage()
            .persistent()
            .set(&DataKey::QueueSnapshot(timestamp), snapshot);
    }

    /// Get total quests count
    pub fn get_total_quests(env: &Env) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::TotalQuests)
            .unwrap_or(0)
    }

    /// Set total quests count
    pub fn set_total_quests(env: &Env, total: u64) {
        env.storage()
            .persistent()
            .set(&DataKey::TotalQuests, &total);
    }

    /// Extend TTL for per-player quest completion data
    pub fn extend_quest_completion_ttl(env: &Env, quest_id: u64, player: &Address) {
        let key = DataKey::PlayerQuestCompletion(quest_id, player.clone());
        env.storage().persistent().extend_ttl(&key, 100, 100);
    }

    /// Extend TTL for reward delay data
    pub fn extend_reward_delay_ttl(env: &Env, quest_id: u64) {
        let key = DataKey::RewardDelay(quest_id);
        env.storage().persistent().extend_ttl(&key, 100, 100);
    }

    /// Extend TTL for queue snapshot data
    pub fn extend_queue_snapshot_ttl(env: &Env, timestamp: u64) {
        let key = DataKey::QueueSnapshot(timestamp);
        env.storage().persistent().extend_ttl(&key, 100, 100);
    }

    /// Extend TTL for global data
    pub fn extend_global_ttl(env: &Env) {
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Admin, 100, 100);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Initialized, 100, 100);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Paused, 100, 100);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::TotalQuests, 100, 100);
        if env
            .storage()
            .persistent()
            .has(&DataKey::CompletionAuthority)
        {
            env.storage()
                .persistent()
                .extend_ttl(&DataKey::CompletionAuthority, 100, 100);
        }
    }
}
