#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, BytesN, Env, MuxedAddress,
};

struct World {
    env: Env,
    cf: CounterfoilClient<'static>,
    id: Address,
    token: Address,
    owner: Address,
    payer: Address,
}

fn world() -> World {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(1000);
    let owner = Address::generate(&env);
    let recorder = Address::generate(&env);
    let payer = Address::generate(&env);
    let issuer = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(issuer).address();
    StellarAssetClient::new(&env, &token).mint(&payer, &1_000_000);
    let id = env.register(Counterfoil, (owner.clone(), recorder));
    let cf = CounterfoilClient::new(&env, &id);
    World {
        env,
        cf,
        id,
        token,
        owner,
        payer,
    }
}

fn h(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

impl World {
    fn tok(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token)
    }
    /// Pay `amount` to the invoice's muxed contract address.
    fn pay(&self, invoice_id: u64, amount: i128) {
        let to = MuxedAddress::new(self.id.clone(), invoice_id);
        self.tok().transfer(&self.payer, &to, &amount);
    }
    fn invoice(&self, amount: i128, due: u32) -> u64 {
        self.cf
            .create_invoice(&self.token, &amount, &due, &h(&self.env, 0))
    }
    fn rec(&self, n: u8, ledger: u32, amount: i128, invoice_id: u64) -> bool {
        self.cf.record(
            &h(&self.env, n),
            &0,
            &ledger,
            &self.token,
            &self.payer,
            &amount,
            &invoice_id,
        )
    }
    fn try_rec(&self, n: u8, amount: i128, invoice_id: u64) -> soroban_sdk::Error {
        self.cf
            .try_record(
                &h(&self.env, n),
                &0,
                &1000,
                &self.token,
                &self.payer,
                &amount,
                &invoice_id,
            )
            .unwrap_err()
            .unwrap()
    }
}

#[test]
fn muxed_payment_is_booked_and_withdrawn() {
    let w = world();
    let inv = w.invoice(500, 2000);
    assert_eq!(inv, 1);
    assert_eq!(w.cf.status(&inv), Status::Open);

    w.pay(inv, 500);
    // The whole balance sits on the contract itself; the mux id is only in the event.
    assert_eq!(w.tok().balance(&w.id), 500);

    assert!(w.rec(1, 1000, 500, inv));
    assert_eq!(w.cf.status(&inv), Status::Paid);
    let i = w.cf.invoice(&inv);
    assert_eq!((i.paid, i.paid_late, i.payments), (500, 0, 1));
    assert_eq!(w.cf.count(), 1);

    w.cf.withdraw(&w.token, &w.owner, &500);
    assert_eq!(w.tok().balance(&w.owner), 500);
    assert_eq!(w.tok().balance(&w.id), 0);
}

#[test]
fn same_event_cannot_be_booked_twice() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    w.pay(inv, 500); // a second, real deposit, so only the duplicate check can stop it
    assert!(w.rec(1, 1000, 500, inv));
    assert_eq!(w.try_rec(1, 500, inv), Error::AlreadyBooked.into());
    assert_eq!(w.cf.invoice(&inv).paid, 500);
}

#[test]
fn cannot_book_money_that_never_arrived() {
    let w = world();
    let inv = w.invoice(500, 2000);
    assert_eq!(w.try_rec(1, 500, inv), Error::NotBacked.into());

    w.pay(inv, 300);
    assert_eq!(w.try_rec(1, 301, inv), Error::NotBacked.into());
    assert!(w.rec(1, 1000, 300, inv));
    assert_eq!(w.try_rec(2, 1, inv), Error::NotBacked.into());
}

#[test]
fn withdrawing_does_not_free_room_for_phantom_bookings() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    assert!(w.rec(1, 1000, 500, inv));
    w.cf.withdraw(&w.token, &w.owner, &500);
    assert_eq!(w.try_rec(2, 1, inv), Error::NotBacked.into());

    w.pay(inv, 40);
    assert_eq!(w.try_rec(2, 41, inv), Error::NotBacked.into());
    assert!(w.rec(2, 1000, 40, inv));
    let t = w.cf.totals(&w.token);
    assert_eq!((t.booked, t.matched, t.withdrawn, t.refunded), (540, 540, 500, 0));
}

#[test]
fn partial_then_overpaid() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 200);
    w.rec(1, 1000, 200, inv);
    assert_eq!(w.cf.status(&inv), Status::Partial);
    w.pay(inv, 400);
    w.rec(2, 1000, 400, inv);
    assert_eq!(w.cf.status(&inv), Status::Overpaid);
    assert_eq!(w.cf.invoice(&inv).payments, 2);
}

#[test]
fn late_payment_is_flagged() {
    let w = world();
    let inv = w.invoice(500, 1500);
    w.env.ledger().set_sequence_number(1600);
    w.pay(inv, 200);
    w.pay(inv, 300);
    w.rec(1, 1500, 200, inv); // closed on the due ledger: on time
    w.rec(2, 1501, 300, inv); // one ledger later: late
    let i = w.cf.invoice(&inv);
    assert_eq!((i.paid, i.paid_late), (500, 300));
}

#[test]
fn ledger_cannot_be_in_the_future() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    let e = w
        .cf
        .try_record(&h(&w.env, 1), &0, &1001, &w.token, &w.payer, &500, &inv)
        .unwrap_err()
        .unwrap();
    assert_eq!(e, Error::FutureLedger.into());
}

#[test]
fn unmatched_deposits_only_go_back_to_the_sender() {
    let w = world();
    let inv = w.invoice(500, 2000);

    // No mux id, and a mux id that is not an invoice.
    w.tok().transfer(&w.payer, &w.id, &70);
    w.pay(99, 30);
    assert!(!w.rec(1, 1000, 70, 0));
    assert!(!w.rec(2, 1000, 30, 99));

    // The owner cannot withdraw them.
    let e = w
        .cf
        .try_withdraw(&w.token, &w.owner, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(e, Error::NotWithdrawable.into());

    let before = w.tok().balance(&w.payer);
    w.cf.refund(&h(&w.env, 1), &0);
    w.cf.refund(&h(&w.env, 2), &0);
    assert_eq!(w.tok().balance(&w.payer), before + 100);
    assert_eq!(w.tok().balance(&w.id), 0);

    // No double refund, and a matched payment is not refundable.
    let e = w.cf.try_refund(&h(&w.env, 1), &0).unwrap_err().unwrap();
    assert_eq!(e, Error::NotRefundable.into());
    w.pay(inv, 500);
    assert!(w.rec(3, 1000, 500, inv));
    let e = w.cf.try_refund(&h(&w.env, 3), &0).unwrap_err().unwrap();
    assert_eq!(e, Error::NotRefundable.into());
    let e = w.cf.try_refund(&h(&w.env, 9), &0).unwrap_err().unwrap();
    assert_eq!(e, Error::NoBooking.into());

    // Refunds do not free room for phantom bookings either.
    assert_eq!(w.try_rec(4, 1, inv), Error::NotBacked.into());
}

#[test]
fn wrong_token_and_cancelled_invoice_are_unmatched() {
    let w = world();
    let inv = w.invoice(500, 2000);

    // A different token sent to the invoice's address.
    let issuer2 = Address::generate(&w.env);
    let other = w.env.register_stellar_asset_contract_v2(issuer2).address();
    StellarAssetClient::new(&w.env, &other).mint(&w.payer, &50);
    TokenClient::new(&w.env, &other).transfer(
        &w.payer,
        &MuxedAddress::new(w.id.clone(), inv),
        &50,
    );
    let matched = w
        .cf
        .record(&h(&w.env, 1), &0, &1000, &other, &w.payer, &50, &inv);
    assert!(!matched);
    assert_eq!(w.cf.status(&inv), Status::Open);

    w.cf.cancel_invoice(&inv);
    assert_eq!(w.cf.status(&inv), Status::Cancelled);
    w.pay(inv, 500);
    assert!(!w.rec(2, 1000, 500, inv));
    w.cf.refund(&h(&w.env, 2), &0);
    assert_eq!(w.tok().balance(&w.payer), 1_000_000);

    let e = w.cf.try_cancel_invoice(&inv).unwrap_err().unwrap();
    assert_eq!(e, Error::AlreadyCancelled.into());
}

#[test]
fn paid_invoice_cannot_be_cancelled() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 1);
    w.rec(1, 1000, 1, inv);
    let e = w.cf.try_cancel_invoice(&inv).unwrap_err().unwrap();
    assert_eq!(e, Error::HasPayments.into());
}

#[test]
fn invoice_input_is_checked() {
    let w = world();
    let z = h(&w.env, 0);
    let e = w.cf.try_create_invoice(&w.token, &0, &2000, &z);
    assert_eq!(e.unwrap_err().unwrap(), Error::BadAmount.into());
    let e = w.cf.try_create_invoice(&w.token, &5, &999, &z);
    assert_eq!(e.unwrap_err().unwrap(), Error::DueInPast.into());
    let e = w.cf.try_invoice(&1);
    assert_eq!(e.unwrap_err().unwrap(), Error::NoInvoice.into());
}

/// The chain can be rebuilt by anyone from the public booking data.
#[test]
fn hash_chain_can_be_replayed() {
    let w = world();
    let env = &w.env;
    assert_eq!(w.cf.head(), h(env, 0));
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    w.rec(7, 1000, 200, inv);
    w.rec(8, 999, 300, inv);

    let mut head = [0u8; 32];
    for (n, ledger, amount) in [(7u8, 1000u32, 200i128), (8, 999, 300)] {
        let mut b = Bytes::new(env);
        b.extend_from_array(&head);
        b.extend_from_array(&[n; 32]);
        b.extend_from_array(&0u32.to_be_bytes());
        b.extend_from_array(&ledger.to_be_bytes());
        b.extend_from_array(&inv.to_be_bytes());
        b.extend_from_array(&amount.to_be_bytes());
        b.append(&w.token.clone().to_xdr(env));
        b.append(&w.payer.clone().to_xdr(env));
        head = env.crypto().sha256(&b).to_array();
    }
    assert_eq!(w.cf.head(), BytesN::from_array(env, &head));
    assert_eq!(w.cf.count(), 2);
    assert_eq!(w.cf.booking(&h(env, 8), &0).unwrap().seq, 2);
}

#[test]
fn only_owner_and_recorder_can_act() {
    let env = Env::default();
    env.ledger().set_sequence_number(1000);
    let owner = Address::generate(&env);
    let recorder = Address::generate(&env);
    let token = Address::generate(&env);
    let id = env.register(Counterfoil, (owner.clone(), recorder.clone()));
    let cf = CounterfoilClient::new(&env, &id);
    assert_eq!(cf.owner(), owner);
    assert_eq!(cf.recorder(), recorder);
    // No auth is mocked here, so every guarded call must fail.
    assert!(cf.try_create_invoice(&token, &5, &2000, &h(&env, 0)).is_err());
    assert!(cf.try_cancel_invoice(&1).is_err());
    assert!(cf.try_set_recorder(&owner).is_err());
    assert!(cf.try_withdraw(&token, &owner, &1).is_err());
    assert!(cf
        .try_record(&h(&env, 1), &0, &1000, &token, &owner, &1, &0)
        .is_err());
}

// ---- more cases ----

/// A 32-byte id built from a counter, for tests that need many distinct events.
fn hn(env: &Env, k: u32) -> BytesN<32> {
    let mut a = [0u8; 32];
    a[..4].copy_from_slice(&k.to_be_bytes());
    a[31] = 0xee;
    BytesN::from_array(env, &a)
}

/// A second token with some of it minted to the payer.
fn second_token(w: &World, amount: i128) -> Address {
    let issuer = Address::generate(&w.env);
    let t = w.env.register_stellar_asset_contract_v2(issuer).address();
    StellarAssetClient::new(&w.env, &t).mint(&w.payer, &amount);
    t
}

#[test]
fn a_new_contract_has_empty_books() {
    let w = world();
    assert_eq!(w.cf.count(), 0);
    assert_eq!(w.cf.last_invoice(), 0);
    assert_eq!(w.cf.head(), h(&w.env, 0));
    assert_eq!(w.cf.totals(&w.token), Totals::default());
    assert!(w.cf.booking(&h(&w.env, 1), &0).is_none());
}

#[test]
fn invoice_numbers_count_up_from_one() {
    let w = world();
    assert_eq!(w.invoice(10, 2000), 1);
    assert_eq!(w.invoice(20, 2000), 2);
    assert_eq!(w.invoice(30, 2000), 3);
    assert_eq!(w.cf.last_invoice(), 3);
}

#[test]
fn invoice_keeps_what_was_asked_for() {
    let w = world();
    let reference = h(&w.env, 0x5a);
    let id = w.cf.create_invoice(&w.token, &1234, &4321, &reference);
    let i = w.cf.invoice(&id);
    assert_eq!(i.token, w.token);
    assert_eq!((i.amount, i.due_ledger), (1234, 4321));
    assert_eq!(i.reference, reference);
    assert_eq!((i.paid, i.paid_late, i.payments, i.cancelled), (0, 0, 0, false));
}

#[test]
fn an_invoice_may_be_due_on_the_current_ledger() {
    let w = world();
    let id = w.invoice(5, 1000);
    assert_eq!(w.cf.invoice(&id).due_ledger, 1000);
}

#[test]
fn negative_invoice_amount_is_rejected() {
    let w = world();
    let e = w.cf.try_create_invoice(&w.token, &-1, &2000, &h(&w.env, 0));
    assert_eq!(e.unwrap_err().unwrap(), Error::BadAmount.into());
    assert_eq!(w.cf.last_invoice(), 0);
}

#[test]
fn zero_and_negative_bookings_are_rejected() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    assert_eq!(w.try_rec(1, 0, inv), Error::BadAmount.into());
    assert_eq!(w.try_rec(1, -5, inv), Error::BadAmount.into());
    assert_eq!(w.cf.count(), 0);
}

#[test]
fn a_booking_for_the_current_ledger_is_accepted() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    assert!(w.rec(1, 1000, 500, inv));
}

#[test]
fn two_events_of_one_transaction_are_two_bookings() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 200);
    w.pay(inv, 300);
    let tx = h(&w.env, 1);
    assert!(w.cf.record(&tx, &0, &1000, &w.token, &w.payer, &200, &inv));
    assert!(w.cf.record(&tx, &1, &1000, &w.token, &w.payer, &300, &inv));
    assert_eq!(w.cf.count(), 2);
    assert_eq!(w.cf.booking(&tx, &1).unwrap().amount, 300);
    let again = w.cf.try_record(&tx, &1, &1000, &w.token, &w.payer, &300, &inv);
    assert_eq!(again.unwrap_err().unwrap(), Error::AlreadyBooked.into());
}

#[test]
fn payments_do_not_leak_between_invoices() {
    let w = world();
    let a = w.invoice(500, 2000);
    let b = w.invoice(700, 2000);
    w.pay(b, 700);
    assert!(w.rec(1, 1000, 700, b));
    assert_eq!(w.cf.status(&a), Status::Open);
    assert_eq!(w.cf.status(&b), Status::Paid);
    assert_eq!(w.cf.invoice(&a).paid, 0);
}

#[test]
fn one_token_cannot_back_a_booking_in_another() {
    let w = world();
    let other = second_token(&w, 1_000);
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500); // 500 of the first token arrived, none of the second
    let e = w
        .cf
        .try_record(&h(&w.env, 1), &0, &1000, &other, &w.payer, &500, &inv)
        .unwrap_err()
        .unwrap();
    assert_eq!(e, Error::NotBacked.into());
}

#[test]
fn totals_are_kept_per_token() {
    let w = world();
    let other = second_token(&w, 1_000);
    let a = w.invoice(500, 2000);
    let b = w.cf.create_invoice(&other, &80, &2000, &h(&w.env, 0));
    w.pay(a, 500);
    TokenClient::new(&w.env, &other).transfer(&w.payer, &MuxedAddress::new(w.id.clone(), b), &80);
    assert!(w.rec(1, 1000, 500, a));
    assert!(w
        .cf
        .record(&h(&w.env, 2), &0, &1000, &other, &w.payer, &80, &b));
    assert_eq!(w.cf.totals(&w.token).matched, 500);
    assert_eq!(w.cf.totals(&other).matched, 80);
    // Matched money in one token does not unlock a withdrawal in the other.
    let e = w.cf.try_withdraw(&other, &w.owner, &81).unwrap_err().unwrap();
    assert_eq!(e, Error::NotWithdrawable.into());
    w.cf.withdraw(&other, &w.owner, &80);
    assert_eq!(TokenClient::new(&w.env, &other).balance(&w.owner), 80);
}

#[test]
fn zero_and_negative_withdrawals_are_rejected() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    w.rec(1, 1000, 500, inv);
    for amount in [0i128, -1] {
        let e = w
            .cf
            .try_withdraw(&w.token, &w.owner, &amount)
            .unwrap_err()
            .unwrap();
        assert_eq!(e, Error::BadAmount.into());
    }
}

#[test]
fn withdrawing_in_parts_stops_at_the_matched_total() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    w.rec(1, 1000, 500, inv);
    w.cf.withdraw(&w.token, &w.owner, &200);
    w.cf.withdraw(&w.token, &w.owner, &299);
    let e = w.cf.try_withdraw(&w.token, &w.owner, &2).unwrap_err().unwrap();
    assert_eq!(e, Error::NotWithdrawable.into());
    w.cf.withdraw(&w.token, &w.owner, &1);
    assert_eq!(w.tok().balance(&w.owner), 500);
    assert_eq!(w.cf.totals(&w.token).withdrawn, 500);
}

#[test]
fn the_owner_can_send_a_withdrawal_to_another_address() {
    let w = world();
    let treasury = Address::generate(&w.env);
    let inv = w.invoice(500, 2000);
    w.pay(inv, 500);
    w.rec(1, 1000, 500, inv);
    w.cf.withdraw(&w.token, &treasury, &500);
    assert_eq!(w.tok().balance(&treasury), 500);
    assert_eq!(w.tok().balance(&w.owner), 0);
}

#[test]
fn an_overpayment_is_booked_in_full_and_withdrawable() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 650);
    assert!(w.rec(1, 1000, 650, inv));
    assert_eq!(w.cf.status(&inv), Status::Overpaid);
    assert_eq!(w.cf.totals(&w.token).matched, 650);
    w.cf.withdraw(&w.token, &w.owner, &650);
    assert_eq!(w.tok().balance(&w.id), 0);
}

#[test]
fn unmatched_money_is_booked_but_not_matched() {
    let w = world();
    w.tok().transfer(&w.payer, &w.id, &70);
    assert!(!w.rec(1, 1000, 70, 0));
    let t = w.cf.totals(&w.token);
    assert_eq!((t.booked, t.matched), (70, 0));
    let b = w.cf.booking(&h(&w.env, 1), &0).unwrap();
    assert_eq!((b.matched, b.refunded, b.invoice_id, b.amount), (false, false, 0, 70));
    assert_eq!(b.from, w.payer);
}

#[test]
fn a_refund_updates_the_totals_and_the_booking() {
    let w = world();
    w.tok().transfer(&w.payer, &w.id, &70);
    w.rec(1, 1000, 70, 0);
    w.cf.refund(&h(&w.env, 1), &0);
    let t = w.cf.totals(&w.token);
    assert_eq!((t.booked, t.matched, t.withdrawn, t.refunded), (70, 0, 0, 70));
    assert!(w.cf.booking(&h(&w.env, 1), &0).unwrap().refunded);
    // Count and head are history: a refund does not rewrite them.
    assert_eq!(w.cf.count(), 1);
}

#[test]
fn anyone_can_trigger_a_refund_without_any_signature() {
    let w = world();
    w.tok().transfer(&w.payer, &w.id, &70);
    w.rec(1, 1000, 70, 0);
    let before = w.tok().balance(&w.payer);
    w.env.set_auths(&[]); // from here on nobody signs anything
    w.cf.refund(&h(&w.env, 1), &0);
    assert_eq!(w.tok().balance(&w.payer), before + 70);
    // The guarded calls still need their signer.
    assert!(w.cf.try_withdraw(&w.token, &w.owner, &1).is_err());
    assert!(w
        .cf
        .try_record(&h(&w.env, 2), &0, &1000, &w.token, &w.payer, &1, &0)
        .is_err());
}

#[test]
fn the_owner_can_replace_the_recorder() {
    let w = world();
    let next = Address::generate(&w.env);
    w.cf.set_recorder(&next);
    assert_eq!(w.cf.recorder(), next);
    assert_eq!(w.cf.owner(), w.owner);
}

#[test]
fn cancelling_an_unknown_invoice_fails() {
    let w = world();
    let e = w.cf.try_cancel_invoice(&7).unwrap_err().unwrap();
    assert_eq!(e, Error::NoInvoice.into());
    let e = w.cf.try_status(&7).unwrap_err().unwrap();
    assert_eq!(e, Error::NoInvoice.into());
}

#[test]
fn a_cancelled_invoice_never_collects() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.cf.cancel_invoice(&inv);
    w.pay(inv, 500);
    assert!(!w.rec(1, 1000, 500, inv));
    let i = w.cf.invoice(&inv);
    assert_eq!((i.paid, i.payments, i.cancelled), (0, 0, true));
    let e = w.cf.try_withdraw(&w.token, &w.owner, &1).unwrap_err().unwrap();
    assert_eq!(e, Error::NotWithdrawable.into());
}

#[test]
fn on_time_and_late_parts_are_counted_separately() {
    let w = world();
    let inv = w.invoice(900, 1500);
    w.env.ledger().set_sequence_number(3000);
    w.pay(inv, 900);
    w.rec(1, 1400, 100, inv);
    w.rec(2, 1500, 200, inv);
    w.rec(3, 1501, 250, inv);
    w.rec(4, 2999, 350, inv);
    let i = w.cf.invoice(&inv);
    assert_eq!((i.paid, i.paid_late, i.payments), (900, 600, 4));
    assert_eq!(w.cf.status(&inv), Status::Paid);
}

#[test]
fn every_booking_gets_the_next_sequence_number() {
    let w = world();
    let inv = w.invoice(500, 2000);
    w.pay(inv, 30);
    for k in 1..=3u8 {
        w.rec(k, 1000, 10, inv);
        assert_eq!(w.cf.count(), k as u64);
        assert_eq!(w.cf.booking(&h(&w.env, k), &0).unwrap().seq, k as u64);
    }
}

/// Changing any one booked field gives a different chain head, so a replay
/// with different data cannot arrive at the head stored in the contract.
#[test]
fn the_head_commits_to_every_field_of_a_booking() {
    let head_of = |n: u8, index: u32, ledger: u32, amount: i128, invoice: u64| {
        let w = world();
        w.invoice(500, 2000);
        w.invoice(500, 2000);
        w.tok().transfer(&w.payer, &w.id, &1_000);
        w.cf.record(
            &h(&w.env, n),
            &index,
            &ledger,
            &w.token,
            &w.payer,
            &amount,
            &invoice,
        );
        w.cf.head()
    };
    let base = head_of(1, 0, 1000, 500, 1);
    assert_eq!(base, head_of(1, 0, 1000, 500, 1), "same data, same head");
    assert_ne!(base, head_of(2, 0, 1000, 500, 1), "transaction hash");
    assert_ne!(base, head_of(1, 1, 1000, 500, 1), "event index");
    assert_ne!(base, head_of(1, 0, 999, 500, 1), "ledger");
    assert_ne!(base, head_of(1, 0, 1000, 499, 1), "amount");
    assert_ne!(base, head_of(1, 0, 1000, 500, 2), "invoice number");
}

#[test]
fn the_head_depends_on_the_order_of_bookings() {
    let run = |first: u8, second: u8| {
        let w = world();
        let inv = w.invoice(500, 2000);
        w.pay(inv, 20);
        w.rec(first, 1000, 10, inv);
        w.rec(second, 1000, 10, inv);
        w.cf.head()
    };
    assert_ne!(run(1, 2), run(2, 1));
}

/// 400 random deposits, bookings, cheats, withdrawals and refunds. After every
/// step the books must equal the money: nothing booked that did not arrive,
/// nothing paid out twice.
#[test]
fn books_equal_the_money_under_random_use() {
    let w = world();
    let mut seed: u64 = 0x5eed_c0de;
    let mut next = |m: u64| {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) % m
    };
    let a = w.invoice(1_000, 5000);
    let b = w.invoice(2_000, 5000);
    let cancelled = w.invoice(300, 5000);
    w.cf.cancel_invoice(&cancelled);
    let targets = [0u64, a, b, cancelled, 77];

    let mut unbooked: std::vec::Vec<(u64, i128)> = std::vec::Vec::new();
    let mut refundable: std::vec::Vec<u32> = std::vec::Vec::new();
    let mut k: u32 = 0;
    let mut refused = 0;

    for _ in 0..400 {
        match next(6) {
            0 | 1 => {
                let id = targets[next(5) as usize];
                let amount = 1 + next(50) as i128;
                if id == 0 {
                    w.tok().transfer(&w.payer, &w.id, &amount);
                } else {
                    w.pay(id, amount);
                }
                unbooked.push((id, amount));
            }
            2 => {
                if !unbooked.is_empty() {
                    let (id, amount) = unbooked.remove(0);
                    k += 1;
                    let matched = w.cf.record(&hn(&w.env, k), &0, &1000, &w.token, &w.payer, &amount, &id);
                    assert_eq!(matched, id == a || id == b);
                    if !matched {
                        refundable.push(k);
                    }
                }
            }
            3 => {
                // One unit more than what is waiting to be booked can never be backed.
                let waiting: i128 = unbooked.iter().map(|x| x.1).sum();
                let e = w
                    .cf
                    .try_record(&hn(&w.env, 900_000 + k), &0, &1000, &w.token, &w.payer, &(waiting + 1), &a)
                    .unwrap_err()
                    .unwrap();
                assert_eq!(e, Error::NotBacked.into());
                refused += 1;
            }
            4 => {
                let t = w.cf.totals(&w.token);
                let free = t.matched - t.withdrawn;
                let amount = 1 + next(60) as i128;
                let r = w.cf.try_withdraw(&w.token, &w.owner, &amount);
                assert_eq!(r.is_ok(), amount <= free);
            }
            _ => {
                if !refundable.is_empty() {
                    let i = next(refundable.len() as u64) as usize;
                    let id = refundable.remove(i);
                    w.cf.refund(&hn(&w.env, id), &0);
                    assert!(w.cf.try_refund(&hn(&w.env, id), &0).is_err());
                }
            }
        }

        let t = w.cf.totals(&w.token);
        let held = w.tok().balance(&w.id);
        let waiting: i128 = unbooked.iter().map(|x| x.1).sum();
        assert_eq!(held, t.booked - t.withdrawn - t.refunded + waiting);
        assert!(t.booked <= held + t.withdrawn + t.refunded);
        assert!(t.matched <= t.booked);
        assert!(t.withdrawn <= t.matched);
        assert!(t.refunded <= t.booked - t.matched);
    }
    assert_eq!(w.cf.count(), k as u64);
    assert!(k > 40 && refused > 20, "the run exercised bookings and cheats");
}
