//! Stellarcade Prize-Router-V2 Contract
//!
//! Routes prize payouts through a delay queue with stable, immutable payout
//! identities. Exposes a route pressure summary, bounded queue enumeration,
//! and a per-payout delay accessor for monitoring and frontend use.
//!
//! Note: Queue release (`release_payout`) only removes a mature entry from the
//! delay queue; it does not transfer tokens and is not by itself evidence of a
//! completed token transfer.

#![no_std]
#![allow(unexpected_cfgs)]

mod storage;
mod types;

use storage::{DataKey, STORAGE_VERSION_LEGACY, STORAGE_VERSION_V2};
pub use types::*;

use soroban_sdk::{contract, contracterror, contractimpl, Address, Env, Vec};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    NotAuthorized = 3,
    ContractPaused = 4,
    InvalidAmount = 5,
    IndexOutOfRange = 6,
    PayoutNotFound = 7,
    PayoutAlreadyReleased = 8,
    IdOverflow = 9,
    PayoutNotReleasable = 10,
}

const DEFAULT_DELAY_LEDGERS: u32 = 100;
const DEFAULT_PRESSURE_THRESHOLD: u32 = 50;
pub const MAX_ENUMERATION_LIMIT: u32 = 50;

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

#[contract]
pub struct PrizeRouterV2Contract;

#[contractimpl]
impl PrizeRouterV2Contract {
    // ── Admin ────────────────────────────────────────────────────────────────

    pub fn init(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::DelayLedgers, &DEFAULT_DELAY_LEDGERS);
        env.storage()
            .instance()
            .set(&DataKey::PressureThreshold, &DEFAULT_PRESSURE_THRESHOLD);
        env.storage()
            .instance()
            .set(&DataKey::StorageVersion, &STORAGE_VERSION_V2);
        env.storage().instance().set(&DataKey::NextPayoutId, &1u64);
        env.storage()
            .instance()
            .set(&DataKey::PendingPayoutIds, &Vec::<u64>::new(&env));
        Ok(())
    }

    pub fn set_delay(env: Env, admin: Address, delay_ledgers: u32) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::DelayLedgers, &delay_ledgers);
        Ok(())
    }

    pub fn set_pressure_threshold(env: Env, admin: Address, threshold: u32) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::PressureThreshold, &threshold);
        Ok(())
    }

    pub fn set_paused(env: Env, admin: Address, paused: bool) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Paused, &paused);
        Ok(())
    }

    /// Explicitly migrate legacy schema-v1 `Queue` (`Vec<PendingPayout>`) entries
    /// into schema-v2 stable-ID storage. Returns the number of migrated payouts.
    pub fn migrate_legacy_queue(env: Env, admin: Address) -> Result<u32, Error> {
        require_admin(&env, &admin)?;

        let legacy_queue: Vec<PendingPayout> = env
            .storage()
            .instance()
            .get(&DataKey::Queue)
            .unwrap_or(Vec::new(&env));

        let mut pending_ids: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPayoutIds)
            .unwrap_or(Vec::new(&env));

        let mut next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextPayoutId)
            .unwrap_or(1u64);

        let mut migrated: u32 = 0;
        for legacy in legacy_queue.iter() {
            let id = next_id;
            next_id = next_id.checked_add(1).ok_or(Error::IdOverflow)?;

            let entry = PayoutEntry {
                id,
                recipient: legacy.recipient,
                amount: legacy.amount,
                enqueued_at: legacy.enqueued_at,
                release_after: legacy.release_after,
            };

            env.storage().instance().set(&DataKey::Payout(id), &entry);
            pending_ids.push_back(id);
            migrated = migrated.saturating_add(1);
        }

        env.storage()
            .instance()
            .set(&DataKey::NextPayoutId, &next_id);
        env.storage()
            .instance()
            .set(&DataKey::PendingPayoutIds, &pending_ids);
        env.storage().instance().remove(&DataKey::Queue);
        env.storage()
            .instance()
            .set(&DataKey::StorageVersion, &STORAGE_VERSION_V2);

        Ok(migrated)
    }

    /// Enqueue a payout into the delay queue and return its immutable payout ID.
    pub fn enqueue_payout(
        env: Env,
        admin: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<u64, Error> {
        require_admin(&env, &admin)?;
        assert_not_paused(&env)?;

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let delay: u32 = env
            .storage()
            .instance()
            .get(&DataKey::DelayLedgers)
            .unwrap_or(DEFAULT_DELAY_LEDGERS);

        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextPayoutId)
            .unwrap_or(1u64);
        let next_id = id.checked_add(1).ok_or(Error::IdOverflow)?;

        let current_ledger = env.ledger().sequence();
        let entry = PayoutEntry {
            id,
            recipient,
            amount,
            enqueued_at: current_ledger,
            release_after: current_ledger.saturating_add(delay),
        };

        let mut pending_ids: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPayoutIds)
            .unwrap_or(Vec::new(&env));
        pending_ids.push_back(id);

        env.storage().instance().set(&DataKey::Payout(id), &entry);
        env.storage()
            .instance()
            .set(&DataKey::PendingPayoutIds, &pending_ids);
        env.storage()
            .instance()
            .set(&DataKey::NextPayoutId, &next_id);

        Ok(id)
    }

    /// Release a mature pending payout by its immutable ID.
    ///
    /// Rejects already-released IDs with `Error::PayoutAlreadyReleased`,
    /// unknown IDs with `Error::PayoutNotFound`, and immature payouts whose
    /// `release_after` ledger has not yet been reached with
    /// `Error::PayoutNotReleasable`.
    ///
    /// Note: Queue release alone only removes the queued record and does not
    /// execute or prove an underlying token transfer.
    pub fn release_payout(env: Env, admin: Address, payout_id: u64) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        assert_not_paused(&env)?;

        if env
            .storage()
            .instance()
            .get::<DataKey, bool>(&DataKey::ReleasedPayout(payout_id))
            .unwrap_or(false)
        {
            return Err(Error::PayoutAlreadyReleased);
        }

        let entry: PayoutEntry = env
            .storage()
            .instance()
            .get(&DataKey::Payout(payout_id))
            .ok_or(Error::PayoutNotFound)?;

        if env.ledger().sequence() < entry.release_after {
            return Err(Error::PayoutNotReleasable);
        }

        let pending_ids: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPayoutIds)
            .unwrap_or(Vec::new(&env));

        let mut updated_ids = Vec::new(&env);
        for id in pending_ids.iter() {
            if id != payout_id {
                updated_ids.push_back(id);
            }
        }

        env.storage().instance().remove(&DataKey::Payout(payout_id));
        env.storage()
            .instance()
            .set(&DataKey::PendingPayoutIds, &updated_ids);
        env.storage()
            .instance()
            .set(&DataKey::ReleasedPayout(payout_id), &true);

        Ok(())
    }

    // ── Read-only views ──────────────────────────────────────────────────────

    /// Return the current storage schema version.
    pub fn storage_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::StorageVersion)
            .unwrap_or(STORAGE_VERSION_LEGACY)
    }

    /// Return a pending payout entry by its immutable ID.
    pub fn get_payout(env: Env, payout_id: u64) -> Option<PayoutEntry> {
        env.storage().instance().get(&DataKey::Payout(payout_id))
    }

    /// Return a bounded slice of pending payouts starting at `offset` with at
    /// most `min(limit, MAX_ENUMERATION_LIMIT)` entries.
    pub fn list_pending_payouts(env: Env, offset: u32, limit: u32) -> Vec<PayoutEntry> {
        let mut results = Vec::new(&env);
        let effective_limit = limit.min(MAX_ENUMERATION_LIMIT);
        if effective_limit == 0 {
            return results;
        }

        let pending_ids: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPayoutIds)
            .unwrap_or(Vec::new(&env));

        let total = pending_ids.len();
        if offset >= total {
            return results;
        }

        let end = offset.saturating_add(effective_limit).min(total);
        for i in offset..end {
            let id = pending_ids.get_unchecked(i);
            if let Some(entry) = env
                .storage()
                .instance()
                .get::<DataKey, PayoutEntry>(&DataKey::Payout(id))
            {
                results.push_back(entry);
            }
        }

        results
    }

    /// Return a route pressure summary for the current queue state.
    ///
    /// Zero-state (empty queue): all counts/amounts 0, `overloaded` false.
    pub fn route_pressure_summary(env: Env) -> RoutePressureSummary {
        let pending_ids: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPayoutIds)
            .unwrap_or(Vec::new(&env));

        let threshold: u32 = env
            .storage()
            .instance()
            .get(&DataKey::PressureThreshold)
            .unwrap_or(DEFAULT_PRESSURE_THRESHOLD);

        let current_ledger = env.ledger().sequence();
        let pending_count = pending_ids.len();
        let mut total_pending_amount: i128 = 0;
        let mut releasable_count: u32 = 0;

        for id in pending_ids.iter() {
            if let Some(entry) = env
                .storage()
                .instance()
                .get::<DataKey, PayoutEntry>(&DataKey::Payout(id))
            {
                total_pending_amount = total_pending_amount.saturating_add(entry.amount);
                if current_ledger >= entry.release_after {
                    releasable_count += 1;
                }
            }
        }

        RoutePressureSummary {
            pending_count,
            total_pending_amount,
            releasable_count,
            overloaded: pending_count > threshold,
        }
    }

    /// Return delay information for a specific payout by its immutable ID.
    ///
    /// Zero-state: `found` false when no pending payout exists for `payout_id`.
    pub fn payout_delay(env: Env, payout_id: u64) -> PayoutDelayInfo {
        let entry: PayoutEntry = match env.storage().instance().get(&DataKey::Payout(payout_id)) {
            Some(entry) => entry,
            None => {
                return PayoutDelayInfo {
                    found: false,
                    ledgers_remaining: 0,
                    releasable: false,
                };
            }
        };

        let current = env.ledger().sequence();
        let releasable = current >= entry.release_after;
        let ledgers_remaining = if releasable {
            0
        } else {
            entry.release_after.saturating_sub(current)
        };

        PayoutDelayInfo {
            found: true,
            ledgers_remaining,
            releasable,
        }
    }

    /// Return the current queue length.
    pub fn queue_length(env: Env) -> u32 {
        let pending_ids: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::PendingPayoutIds)
            .unwrap_or(Vec::new(&env));
        pending_ids.len()
    }

    /// Return the configured fee slippage (defaults to 0).
    pub fn fee_slippage(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::FeeSlippage)
            .unwrap_or(0)
    }

    /// Set the fee slippage. Admin only.
    pub fn set_fee_slippage(env: Env, admin: Address, slippage: u32) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::FeeSlippage, &slippage);
        Ok(())
    }

    /// Return a summary of routing paths and configuration.
    pub fn routing_paths_summary(env: Env) -> RoutingPathsSummary {
        let is_initialized = env.storage().instance().has(&DataKey::Admin);
        if !is_initialized {
            return RoutingPathsSummary {
                is_initialized: false,
                admin: None,
                queue_length: 0,
                delay_ledgers: 0,
                pressure_threshold: 0,
                fee_slippage: 0,
                is_paused: false,
            };
        }

        let admin: Option<Address> = env.storage().instance().get(&DataKey::Admin);
        let q_len = Self::queue_length(env.clone());
        let delay = env
            .storage()
            .instance()
            .get(&DataKey::DelayLedgers)
            .unwrap_or(DEFAULT_DELAY_LEDGERS);
        let threshold = env
            .storage()
            .instance()
            .get(&DataKey::PressureThreshold)
            .unwrap_or(DEFAULT_PRESSURE_THRESHOLD);
        let slippage = Self::fee_slippage(env.clone());
        let is_paused = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);

        RoutingPathsSummary {
            is_initialized: true,
            admin,
            queue_length: q_len,
            delay_ledgers: delay,
            pressure_threshold: threshold,
            fee_slippage: slippage,
            is_paused,
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn require_admin(env: &Env, caller: &Address) -> Result<(), Error> {
    let admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(Error::NotInitialized)?;
    caller.require_auth();
    if caller != &admin {
        return Err(Error::NotAuthorized);
    }
    Ok(())
}

fn assert_not_paused(env: &Env) -> Result<(), Error> {
    if env
        .storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
    {
        return Err(Error::ContractPaused);
    }
    Ok(())
}

#[cfg(test)]
mod test;
