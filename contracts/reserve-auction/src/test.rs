use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address, Env, String,
};

fn setup(env: &Env) -> (ReserveAuctionClient<'_>, Address, Address, Address) {
    let admin = Address::generate(env);
    let seller = Address::generate(env);
    let bidder = Address::generate(env);
    let contract_id = env.register(ReserveAuction, ());
    let client = ReserveAuctionClient::new(env, &contract_id);
    client.init(&admin);
    (client, admin, seller, bidder)
}

#[test]
fn test_auction_snapshot_and_settlement_happy_path() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, seller, bidder) = setup(&env);
    let asset_label = String::from_str(&env, "creator-pass");

    let auction_id = client.create_auction(&seller, &asset_label, &100, &0, &10);
    client.place_bid(&bidder, &auction_id, &120);

    let live_snapshot = client.auction_snapshot(&auction_id);
    assert!(live_snapshot.exists);
    assert_eq!(live_snapshot.asset_label, Some(asset_label.clone()));
    assert_eq!(live_snapshot.reserve_price, 100);
    assert_eq!(live_snapshot.highest_bid, 120);
    assert_eq!(live_snapshot.highest_bidder, Some(bidder.clone()));
    assert_eq!(live_snapshot.phase, AuctionPhase::Live);
    assert!(live_snapshot.reserve_met);

    env.ledger().with_mut(|li| li.sequence_number = 11);
    let settlement = client.settle_auction(&seller, &auction_id);
    assert!(settlement.reserve_met);
    assert_eq!(settlement.winner, Some(bidder));
    assert_eq!(settlement.winning_bid, 120);
    assert_eq!(settlement.seller_proceeds, 120);

    let settled_snapshot = client.auction_snapshot(&auction_id);
    assert_eq!(settled_snapshot.phase, AuctionPhase::Settled);

    let seller_summary = client.seller_summary(&seller);
    assert!(seller_summary.exists);
    assert_eq!(seller_summary.total_created, 1);
    assert_eq!(seller_summary.active_auction_count, 0);
    assert_eq!(seller_summary.settled_auction_count, 1);
    assert_eq!(seller_summary.reserve_met_count, 1);
    assert_eq!(seller_summary.highest_open_bid, 0);
}

#[test]
fn test_unknown_auction_returns_empty_snapshot() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _seller, _bidder) = setup(&env);

    let snapshot = client.auction_snapshot(&99);
    assert!(!snapshot.exists);
    assert_eq!(snapshot.phase, AuctionPhase::Missing);
    assert_eq!(snapshot.asset_label, None);
    assert_eq!(snapshot.highest_bid, 0);
}

#[test]
fn test_bid_delay_config_default() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _seller, _bidder) = setup(&env);

    let config = client.bid_delay_config();
    assert!(!config.configured);
    assert_eq!(config.bid_delay_blocks, 0);
}

#[test]
fn test_bid_delay_config_after_set() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _seller, _bidder) = setup(&env);

    client.set_bid_delay(&5);
    let config = client.bid_delay_config();
    assert!(config.configured);
    assert_eq!(config.bid_delay_blocks, 5);
}

#[test]
fn test_pause_blocks_bid_workflow() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, seller, bidder) = setup(&env);
    let asset_label = String::from_str(&env, "vip-seat");

    let auction_id = client.create_auction(&seller, &asset_label, &50, &0, &20);
    client.set_paused(&true);

    let result = client.try_place_bid(&bidder, &auction_id, &75);
    assert_eq!(result, Err(Ok(Error::ContractPaused)));
}

#[test]
fn test_create_auction_requires_seller_authorization() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, seller, _bidder) = setup(&env);
    let asset_label = String::from_str(&env, "vip-seat");

    env.mock_auths(&[]);
    let result = client.try_create_auction(&seller, &asset_label, &50, &0, &20);
    assert!(result.is_err());
}

#[test]
fn test_create_auction_id_exhaustion_does_not_overwrite_final_lot() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, seller, _bidder) = setup(&env);
    let other_seller = Address::generate(&env);
    let contract_id = client.address.clone();

    let final_id = u64::MAX;
    let original_label = String::from_str(&env, "original-lot");
    let original = ReserveAuctionLot {
        auction_id: final_id,
        seller: seller.clone(),
        asset_label: original_label.clone(),
        reserve_price: 777,
        start_ledger: 1,
        end_ledger: 10,
        highest_bid: 0,
        highest_bidder: None,
        bid_count: 0,
        settled: false,
    };
    let seller_stats = SellerAuctionStats {
        total_created: 1,
        active_auction_count: 1,
        settled_auction_count: 0,
        reserve_met_count: 0,
    };
    let other_stats = SellerAuctionStats {
        total_created: 2,
        active_auction_count: 1,
        settled_auction_count: 1,
        reserve_met_count: 1,
    };

    env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .set(&DataKey::NextAuctionId, &final_id);
        env.storage()
            .persistent()
            .set(&DataKey::Auction(final_id), &original);
        env.storage()
            .persistent()
            .set(&DataKey::SellerStats(seller.clone()), &seller_stats);
        env.storage()
            .persistent()
            .set(&DataKey::SellerStats(other_seller.clone()), &other_stats);
    });

    let new_label = String::from_str(&env, "intruder-lot");
    let result = client.try_create_auction(&other_seller, &new_label, &50, &0, &20);
    assert_eq!(result, Err(Ok(Error::AuctionIdExhausted)));

    let snapshot = client.auction_snapshot(&final_id);
    assert!(snapshot.exists);
    assert_eq!(snapshot.seller, Some(seller.clone()));
    assert_eq!(snapshot.asset_label, Some(original_label));
    assert_eq!(snapshot.reserve_price, 777);

    env.as_contract(&contract_id, || {
        let next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextAuctionId)
            .unwrap();
        assert_eq!(next_id, final_id);

        let stored_original: ReserveAuctionLot = env
            .storage()
            .persistent()
            .get(&DataKey::Auction(final_id))
            .unwrap();
        assert_eq!(stored_original.seller, seller);
        assert_eq!(stored_original.reserve_price, 777);

        let stored_seller: SellerAuctionStats = env
            .storage()
            .persistent()
            .get(&DataKey::SellerStats(seller.clone()))
            .unwrap();
        assert_eq!(stored_seller, seller_stats);

        let stored_other: SellerAuctionStats = env
            .storage()
            .persistent()
            .get(&DataKey::SellerStats(other_seller.clone()))
            .unwrap();
        assert_eq!(stored_other, other_stats);
    });
}
