mod common;

use thruput_sdk::*;

macro_rules! scenario {
    ($name:ident) => {
        #[test]
        fn $name() {
            let env = TestEnvironment::no_cost();
            let app = paymvc::register_mock_contract(&env);
            let token = credits::register_mock_contract(&env);
            common::$name(&env, app.as_hash(), token.as_hash());
        }
    };
}

scenario!(registration_is_atomic_and_once);
scenario!(registrations_keep_directory_pages);
scenario!(deployment_fails_when_the_token_is_taken);
scenario!(same_block_registrations_serialize);
scenario!(same_block_payments_conflict_only_per_account);
scenario!(payments_and_request_lifecycle);
scenario!(payments_need_the_payers_allowance);
scenario!(payment_batches_keep_an_existing_allowance);
scenario!(operation_ids_are_unique_per_sender);
scenario!(only_payer_can_resolve);
scenario!(same_block_resolutions_have_one_winner);
scenario!(insufficient_balance_keeps_request_pending);
scenario!(external_transfers_reach_unregistered_accounts);
scenario!(invalid_inputs_and_bounded_pages);
scenario!(activity_cursor_is_stable);
scenario!(full_pages_fit_the_return_buffer);
scenario!(credits_follow_the_token_rules);

/// The credits token passes the published ERC-20 conformance suite.
#[test]
fn credits_pass_the_erc20_conformance_suite() {
    let env = TestEnvironment::no_cost();
    let token = credits::register_mock_contract(&env);
    thruput_erc20_native_test::test_erc20_contract(env, token.as_hash());
}
