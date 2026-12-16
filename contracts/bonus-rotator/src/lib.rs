#![no_std]

use soroban_sdk::{contract, contractimpl, Address, Env};

mod storage;
#[cfg(test)]
mod test;
mod types;

pub use types::{
    ActiveBonusCycleSnapshot, BonusCycle, CycleDelay, CycleState, Error, RotatorStatusSummary,
    MAX_BONUS_BPS,
};

/// Classifies `cycle` against ledger time `now` using the half-open active
/// window `starts_at <= now < ends_at` (#1752).
pub fn cycle_state(cycle: Option<&BonusCycle>, now: u64) -> CycleState {
    match cycle {
        None => CycleState::NotConfigured,
        Some(c) if now < c.starts_at => CycleState::Scheduled,
        Some(c) if now < c.ends_at => CycleState::Active,
        Some(_) => CycleState::Ended,
    }
}

/// Rejects cycles that could never be meaningfully active (#1752).
fn validate_cycle(
    now: u64,
    cycle_id: u64,
    bonus_bps: u32,
    starts_at: u64,
    ends_at: u64,
) -> Result<(), Error> {
    if cycle_id == 0 {
        return Err(Error::InvalidCycleId);
    }
    if bonus_bps == 0 || bonus_bps > MAX_BONUS_BPS {
        return Err(Error::InvalidBonusBps);
    }
    if ends_at <= starts_at {
        return Err(Error::InvalidWindow);
    }
    if ends_at <= now {
        return Err(Error::CycleAlreadyEnded);
    }
    Ok(())
}

#[contract]
pub struct BonusRotator;

#[contractimpl]
impl BonusRotator {
    pub fn init(env: Env, admin: Address) {
        if storage::get_admin(&env).is_none() {
            storage::set_admin(&env, &admin);
            storage::set_paused(&env, false);
        }
    }

    pub fn set_paused(env: Env, admin: Address, paused: bool) {
        admin.require_auth();
        if storage::get_admin(&env) == Some(admin) {
            storage::set_paused(&env, paused);
        }
    }

    /// Configures the bonus cycle. The cycle is validated before it is
    /// stored: `cycle_id` must be non-zero, `bonus_bps` in
    /// `1..=MAX_BONUS_BPS`, `starts_at < ends_at`, and `ends_at` in the future.
    /// A cycle may start in the future; it is then reported as `Scheduled`.
    pub fn set_active_cycle(
        env: Env,
        admin: Address,
        cycle_id: u64,
        bonus_bps: u32,
        starts_at: u64,
        ends_at: u64,
    ) -> Result<(), Error> {
        admin.require_auth();
        if storage::get_admin(&env) == Some(admin) {
            validate_cycle(
                env.ledger().timestamp(),
                cycle_id,
                bonus_bps,
                starts_at,
                ends_at,
            )?;
            storage::set_cycle(
                &env,
                &BonusCycle {
                    cycle_id,
                    bonus_bps,
                    starts_at,
                    ends_at,
                },
            );
        }
        Ok(())
    }

    /// Reports the configured cycle and whether it is active right now.
    /// `has_active_cycle` is true only inside `starts_at <= now < ends_at`;
    /// `is_configured` is true whenever a cycle record exists.
    pub fn active_bonus_cycle_snapshot(env: Env) -> ActiveBonusCycleSnapshot {
        let now = env.ledger().timestamp();
        let paused = storage::is_paused(&env);
        let cycle = storage::get_cycle(&env);
        let state = cycle_state(cycle.as_ref(), now);
        match cycle {
            Some(c) => ActiveBonusCycleSnapshot {
                has_active_cycle: state == CycleState::Active,
                paused,
                now,
                cycle_id: c.cycle_id,
                bonus_bps: c.bonus_bps,
                starts_at: c.starts_at,
                ends_at: c.ends_at,
                is_configured: true,
                state,
            },
            None => ActiveBonusCycleSnapshot {
                has_active_cycle: false,
                paused,
                now,
                cycle_id: 0,
                bonus_bps: 0,
                starts_at: 0,
                ends_at: 0,
                is_configured: false,
                state,
            },
        }
    }

    pub fn next_rollover_at(env: Env) -> u64 {
        storage::get_cycle(&env).map(|c| c.ends_at).unwrap_or(0)
    }

    pub fn rotator_status_summary(env: Env) -> RotatorStatusSummary {
        let paused = storage::is_paused(&env);
        match storage::get_cycle(&env) {
            Some(c) => RotatorStatusSummary {
                is_configured: true,
                is_paused: paused,
                active_cycle_id: c.cycle_id,
                bonus_bps: c.bonus_bps,
                cycle_starts_at: c.starts_at,
                cycle_ends_at: c.ends_at,
            },
            None => RotatorStatusSummary {
                is_configured: false,
                is_paused: paused,
                active_cycle_id: 0,
                bonus_bps: 0,
                cycle_starts_at: 0,
                cycle_ends_at: 0,
            },
        }
    }

    pub fn cycle_delay(env: Env) -> CycleDelay {
        let now = env.ledger().timestamp();
        let cycle = storage::get_cycle(&env);
        let state = cycle_state(cycle.as_ref(), now);
        CycleDelay {
            has_active_cycle: state == CycleState::Active,
            seconds_until_end: cycle.map(|c| c.ends_at.saturating_sub(now)).unwrap_or(0),
            state,
        }
    }
}
