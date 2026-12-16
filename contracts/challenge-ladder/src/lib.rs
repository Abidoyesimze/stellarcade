#![no_std]

mod storage;
mod types;

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env};

pub use types::{
    BracketData, BracketHealthData, BracketHealthSummary, LadderRankingSnapshot, PromotionCutoff,
    TierCutoff,
};

pub(crate) const BUMP_AMOUNT: u32 = 518_400;
pub(crate) const LIFETIME_THRESHOLD: u32 = BUMP_AMOUNT / 2;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Bracket(u32),
    BracketHealth(u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    BracketNotFound = 2,
    AlreadyInitialized = 3,
    Unauthorized = 4,
    InvalidBracketConfig = 5,
}

#[contract]
pub struct ChallengeLadder;

#[contractimpl]
impl ChallengeLadder {
    pub fn init(env: Env, admin: Address) -> Result<(), Error> {
        if storage::get_admin(&env).is_some() {
            return Err(Error::AlreadyInitialized);
        }
        storage::set_admin(&env, &admin);
        Ok(())
    }

    /// Create or update a bracket and its health projection atomically (admin only).
    pub fn set_bracket(
        env: Env,
        admin: Address,
        bracket_id: u32,
        data: BracketData,
    ) -> Result<(), Error> {
        Self::require_admin(&env, &admin)?;
        Self::validate_bracket_data(&data)?;

        storage::set_bracket_atomic(&env, bracket_id, &data);
        Ok(())
    }

    /// Update health metrics for an existing bracket atomically (admin only).
    ///
    /// Returns `Error::BracketNotFound` if the bracket has not been created yet so
    /// health records cannot exist independently of canonical bracket state.
    pub fn update_bracket_health(
        env: Env,
        admin: Address,
        bracket_id: u32,
        health: BracketHealthData,
    ) -> Result<(), Error> {
        Self::require_admin(&env, &admin)?;

        let mut bracket =
            storage::get_bracket_data(&env, bracket_id).ok_or(Error::BracketNotFound)?;

        bracket.player_count = health.player_count;
        bracket.active_games = health.active_games;
        bracket.promotion_threshold = health.promotion_threshold;

        Self::validate_bracket_data(&bracket)?;

        storage::set_bracket_atomic(&env, bracket_id, &bracket);
        Ok(())
    }

    pub fn set_bracket(
        env: Env,
        admin: Address,
        bracket_id: u32,
        data: BracketData,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        storage::set_bracket_data(&env, bracket_id, &data);
        Ok(())
    }

    pub fn set_bracket_health(
        env: Env,
        admin: Address,
        bracket_id: u32,
        health: BracketHealthData,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        storage::set_bracket_health_data(&env, bracket_id, &health);
        Ok(())
    }

    /// Returns a summary of bracket health including player counts and activity levels.
    pub fn bracket_health_summary(env: Env, bracket_id: u32) -> BracketHealthSummary {
        match storage::get_bracket_data(&env, bracket_id) {
            Some(bracket) => BracketHealthSummary {
                bracket_id,
                exists: true,
                player_count: bracket.player_count,
                active_games: bracket.active_games,
                promotion_threshold: bracket.promotion_threshold,
            },
            None => BracketHealthSummary {
                bracket_id,
                exists: false,
                player_count: 0,
                active_games: 0,
                promotion_threshold: 0,
            },
        }
    }

    /// Returns a combined ladder ranking snapshot for a bracket (health + cutoff in one call).
    pub fn ladder_ranking_snapshot(env: Env, bracket_id: u32) -> LadderRankingSnapshot {
        match storage::get_bracket_data(&env, bracket_id) {
            Some(b) => LadderRankingSnapshot {
                bracket_id,
                exists: true,
                player_count: b.player_count,
                active_games: b.active_games,
                promotion_threshold: b.promotion_threshold,
                cutoff_score: b.cutoff_score,
                cutoff_rank: b.cutoff_rank,
                next_promotion_time: b.next_promotion_time,
            },
            None => LadderRankingSnapshot {
                bracket_id,
                exists: false,
                player_count: 0,
                active_games: 0,
                promotion_threshold: 0,
                cutoff_score: 0,
                cutoff_rank: 0,
                next_promotion_time: 0,
            },
        }
    }

    /// Returns tier boundary details for a bracket.
    pub fn tier_cutoff(env: Env, bracket_id: u32) -> TierCutoff {
        match storage::get_bracket_data(&env, bracket_id) {
            Some(b) => TierCutoff {
                bracket_id,
                exists: true,
                cutoff_score: b.cutoff_score,
                cutoff_rank: b.cutoff_rank,
                promotion_threshold: b.promotion_threshold,
                has_capacity: b.player_count < b.cutoff_rank,
            },
            None => TierCutoff {
                bracket_id,
                exists: false,
                cutoff_score: 0,
                cutoff_rank: 0,
                promotion_threshold: 0,
                has_capacity: false,
            },
        }
    }

    /// Returns the promotion cutoff details for a bracket.
    pub fn promotion_cutoff(env: Env, bracket_id: u32) -> PromotionCutoff {
        match storage::get_bracket_data(&env, bracket_id) {
            Some(bracket_data) => PromotionCutoff {
                bracket_id,
                exists: true,
                cutoff_score: bracket_data.cutoff_score,
                cutoff_rank: bracket_data.cutoff_rank,
                next_promotion_time: bracket_data.next_promotion_time,
            },
            None => PromotionCutoff {
                bracket_id,
                exists: false,
                cutoff_score: 0,
                cutoff_rank: 0,
                next_promotion_time: 0,
            },
        }
    }

    fn require_admin(env: &Env, caller: &Address) -> Result<(), Error> {
        let admin = storage::get_admin(env).ok_or(Error::NotInitialized)?;
        caller.require_auth();
        if caller != &admin {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    fn validate_bracket_data(data: &BracketData) -> Result<(), Error> {
        if data.cutoff_rank == 0 {
            return Err(Error::InvalidBracketConfig);
        }
        if data.player_count > data.cutoff_rank {
            return Err(Error::InvalidBracketConfig);
        }
        if data.player_count == 0 && data.active_games > 0 {
            return Err(Error::InvalidBracketConfig);
        }
        Ok(())
    }
}

fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    admin.require_auth();
    let stored_admin = storage::get_admin(env).ok_or(Error::NotInitialized)?;
    if stored_admin != *admin {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

#[cfg(test)]
mod test;
