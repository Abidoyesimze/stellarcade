use soroban_sdk::{Address, Env};

use crate::{BracketData, BracketHealthData, DataKey, BUMP_AMOUNT, LIFETIME_THRESHOLD};

pub fn get_admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::Admin)
}

pub fn set_admin(env: &Env, admin: &Address) {
    env.storage().instance().set(&DataKey::Admin, admin);
    env.storage()
        .instance()
        .extend_ttl(LIFETIME_THRESHOLD, BUMP_AMOUNT);
}

pub fn get_bracket_data(env: &Env, bracket_id: u32) -> Option<BracketData> {
    env.storage().instance().get(&DataKey::Bracket(bracket_id))
}

pub fn set_bracket_data(env: &Env, bracket_id: u32, data: &BracketData) {
    env.storage()
        .instance()
        .set(&DataKey::Bracket(bracket_id), data);
}

pub fn get_bracket_health_data(env: &Env, bracket_id: u32) -> Option<BracketHealthData> {
    if let Some(bracket) = get_bracket_data(env, bracket_id) {
        return Some(bracket.to_health_data());
    }
    env.storage()
        .instance()
        .get(&DataKey::BracketHealth(bracket_id))
}

/// Atomically persist canonical `BracketData` and its synchronized `BracketHealthData`
/// projection so both storage keys always agree on shared fields.
pub fn set_bracket_atomic(env: &Env, bracket_id: u32, bracket: &BracketData) {
    let health = bracket.to_health_data();
    env.storage()
        .instance()
        .set(&DataKey::Bracket(bracket_id), bracket);
    env.storage()
        .instance()
        .set(&DataKey::BracketHealth(bracket_id), &health);
    env.storage()
        .instance()
        .extend_ttl(LIFETIME_THRESHOLD, BUMP_AMOUNT);
}
