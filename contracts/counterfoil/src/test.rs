#![cfg(test)]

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
