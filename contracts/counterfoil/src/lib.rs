//! Counterfoil — invoices that are paid to a muxed *contract* address.
//!
//! Every invoice gets its own deposit address: the muxed form of this
//! contract's address with the invoice number as the mux id (CAP-84,
//! `W...` strkey). The payer sends a plain token `transfer` to that address.
//! Tokens land on the contract; the transfer event carries the invoice
//! number as `to_muxed_id`.
//!
//! A token transfer does not call the receiving contract, so the contract
//! cannot see deposits by itself. A recorder (an off-chain watcher run by the
//! merchant) reads the transfer events and books them here with `record`.
//!
//! The contract does not blindly trust the recorder. It enforces:
//!   1. one booking per transfer event (tx hash + event index),
//!   2. booked total can never exceed what the contract really received
//!      (current balance + everything it already paid out), per token,
//!   3. every booking extends a SHA-256 hash chain, so anyone can replay the
//!      public transfer events and check the books match (`head`),
//!   4. the owner can withdraw only what was booked against an invoice,
//!   5. deposits that match no open invoice never go to the owner. They can
//!      only be sent back, to the sender named in the booking.
//!
//! The one thing the contract cannot check is what the recorder writes about
//! an event it cannot read: the sender and the invoice number. A recorder
//! that lies about the sender of an unmatched deposit could have it "sent
//! back" to itself. So a refund has to wait `refund_delay` ledgers after the
//! booking. In that time anyone can replay the public events and see the
//! false booking, and the owner can strike it out with `void`; the deposit
//! can then be booked again, correctly. A booking put against the wrong invoice
//! can be struck out as well, as long as the money booked against invoices
//! and not yet withdrawn still covers it. A recorder key alone moves no money.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    token::TokenClient, xdr::ToXdr, Address, Bytes, BytesN, Env,
};

const DAY: u32 = 17_280; // ledgers per day at ~5s
const TTL_KEEP: u32 = 120 * DAY;
const TTL_BUMP_BELOW: u32 = 100 * DAY;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Amount must be greater than zero.
    BadAmount = 1,
    /// The due ledger is already in the past.
    DueInPast = 2,
    /// No invoice with this number.
    NoInvoice = 3,
    /// This transfer event was already booked.
    AlreadyBooked = 4,
    /// Booking this would exceed what the contract actually received.
    NotBacked = 5,
    /// The claimed ledger is in the future.
    FutureLedger = 6,
    /// Not enough booked-and-matched funds to withdraw.
    NotWithdrawable = 7,
    /// No booking for this transfer event.
    NoBooking = 8,
    /// The booking was matched to an invoice, or was already refunded.
    NotRefundable = 9,
    /// The invoice is already cancelled.
    AlreadyCancelled = 10,
    /// The invoice already has payments booked against it.
    HasPayments = 11,
    /// The waiting time between a booking and its refund has not passed yet.
    TooEarly = 12,
    /// The booking was already refunded or struck out, or it was matched to
    /// an invoice and its money has already been withdrawn.
    NotVoidable = 13,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Owner,
    Recorder,
    /// Ledgers a refund has to wait after the booking.
    RefundDelay,
    /// Number of the most recently created invoice.
    LastInvoice,
    /// Number of entries in the hash chain so far (bookings and strike-outs).
    Count,
    /// Current head of the booking hash chain.
    Head,
    Invoice(u64),
    /// Booking for one transfer event: (tx hash, event index in the tx).
    Booking(BytesN<32>, u32),
    Totals(Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub token: Address,
    /// Amount requested, in the token's smallest unit.
    pub amount: i128,
    /// Last ledger on which a payment counts as on time.
    pub due_ledger: u32,
    /// Free 32-byte reference, e.g. the SHA-256 of the invoice document.
    pub reference: BytesN<32>,
    /// Sum of payments booked against this invoice.
    pub paid: i128,
    /// Part of `paid` that arrived after `due_ledger`.
    pub paid_late: i128,
    /// Number of payments booked against this invoice.
    pub payments: u32,
    pub cancelled: bool,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Open = 0,
    Partial = 1,
    Paid = 2,
    Overpaid = 3,
    Cancelled = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Booking {
    /// Position in the hash chain, starting at 1.
    pub seq: u64,
    /// Ledger of the transfer event, as the recorder gave it.
    pub ledger: u32,
    pub token: Address,
    pub from: Address,
    pub amount: i128,
    /// Mux id carried by the transfer event (0 = none).
    pub invoice_id: u64,
    /// True when the deposit was credited to an open invoice.
    pub matched: bool,
    pub refunded: bool,
    /// Ledger in which this booking was made. The refund delay counts from here.
    pub booked_at: u32,
    /// True when the owner struck this booking out. It no longer counts, it
    /// cannot be refunded, and the same transfer event may be booked again.
    pub voided: bool,
}

/// Per-token running totals. Invariant kept by `record`:
/// `booked <= token.balance(contract) + withdrawn + refunded`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq, Default)]
pub struct Totals {
    /// Everything booked (matched + unmatched).
    pub booked: i128,
    /// Booked against an open invoice.
    pub matched: i128,
    /// Paid out to the owner.
    pub withdrawn: i128,
    /// Sent back to payers.
    pub refunded: i128,
}

#[contractevent(topics = ["invoice"])]
pub struct InvoiceCreated {
    #[topic]
    pub invoice_id: u64,
    pub token: Address,
    pub amount: i128,
    pub due_ledger: u32,
    pub reference: BytesN<32>,
}

#[contractevent(topics = ["cancel"])]
pub struct InvoiceCancelled {
    #[topic]
    pub invoice_id: u64,
}

#[contractevent(topics = ["booked"])]
pub struct Booked {
    #[topic]
    pub invoice_id: u64,
    pub seq: u64,
    pub tx_hash: BytesN<32>,
    pub event_index: u32,
    pub ledger: u32,
    pub token: Address,
    pub from: Address,
    pub amount: i128,
    pub matched: bool,
    pub head: BytesN<32>,
}

#[contractevent(topics = ["voided"])]
pub struct Voided {
    #[topic]
    pub invoice_id: u64,
    /// Position of this strike-out in the hash chain.
    pub seq: u64,
    /// Position of the booking that was struck out.
    pub booking_seq: u64,
    pub tx_hash: BytesN<32>,
    pub event_index: u32,
    pub head: BytesN<32>,
}

#[contractevent(topics = ["withdraw"])]
pub struct Withdrawn {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

#[contractevent(topics = ["refund"])]
pub struct Refunded {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub tx_hash: BytesN<32>,
    pub event_index: u32,
}

#[contract]
pub struct Counterfoil;

#[contractimpl]
impl Counterfoil {
    /// `owner` issues invoices, withdraws and strikes out false bookings.
    /// `recorder` books deposits. An unmatched deposit can be sent back
    /// `refund_delay` ledgers after it was booked (a ledger is about 5 seconds).
    pub fn __constructor(env: Env, owner: Address, recorder: Address, refund_delay: u32) {
        let s = env.storage().instance();
        s.set(&Key::Owner, &owner);
        s.set(&Key::Recorder, &recorder);
        s.set(&Key::RefundDelay, &refund_delay);
        s.set(&Key::LastInvoice, &0u64);
        s.set(&Key::Count, &0u64);
        s.set(&Key::Head, &BytesN::from_array(&env, &[0u8; 32]));
    }

    /// Replace the recorder. Owner only.
    pub fn set_recorder(env: Env, recorder: Address) {
        owner(&env).require_auth();
        env.storage().instance().set(&Key::Recorder, &recorder);
    }

    /// Issue an invoice. Returns its number; the deposit address is the muxed
    /// form of this contract's address with that number as the mux id.
    pub fn create_invoice(
        env: Env,
        token: Address,
        amount: i128,
        due_ledger: u32,
        reference: BytesN<32>,
    ) -> u64 {
        owner(&env).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        if due_ledger < env.ledger().sequence() {
            panic_with_error!(&env, Error::DueInPast);
        }
        let s = env.storage().instance();
        let id: u64 = s.get::<_, u64>(&Key::LastInvoice).unwrap() + 1;
        s.set(&Key::LastInvoice, &id);
        let inv = Invoice {
            token: token.clone(),
            amount,
            due_ledger,
            reference: reference.clone(),
            paid: 0,
            paid_late: 0,
            payments: 0,
            cancelled: false,
        };
        put(&env, &Key::Invoice(id), &inv);
        bump_instance(&env);
        InvoiceCreated {
            invoice_id: id,
            token,
            amount,
            due_ledger,
            reference,
        }
        .publish(&env);
        id
    }

    /// Cancel an invoice that has no payments yet. Later deposits to its
    /// address are booked as unmatched and can be refunded. Owner only.
    pub fn cancel_invoice(env: Env, invoice_id: u64) {
        owner(&env).require_auth();
        let key = Key::Invoice(invoice_id);
        let mut inv: Invoice = match env.storage().persistent().get(&key) {
            Some(i) => i,
            None => panic_with_error!(&env, Error::NoInvoice),
        };
        if inv.cancelled {
            panic_with_error!(&env, Error::AlreadyCancelled);
        }
        if inv.payments > 0 {
            panic_with_error!(&env, Error::HasPayments);
        }
        inv.cancelled = true;
        put(&env, &key, &inv);
        InvoiceCancelled { invoice_id }.publish(&env);
    }

    /// Book one token transfer event whose destination was this contract.
    ///
    /// `tx_hash` + `event_index` identify the event, `ledger` is the ledger it
    /// closed in, `invoice_id` is the `to_muxed_id` it carried (0 if none).
    /// Returns true when the deposit was credited to an open invoice.
    /// Recorder only.
    pub fn record(
        env: Env,
        tx_hash: BytesN<32>,
        event_index: u32,
        ledger: u32,
        token: Address,
        from: Address,
        amount: i128,
        invoice_id: u64,
    ) -> bool {
        let recorder: Address = env.storage().instance().get(&Key::Recorder).unwrap();
        recorder.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        if ledger > env.ledger().sequence() {
            panic_with_error!(&env, Error::FutureLedger);
        }
        // One live booking per transfer event. A struck-out one may be replaced.
        let bkey = Key::Booking(tx_hash.clone(), event_index);
        if let Some(old) = env.storage().persistent().get::<_, Booking>(&bkey) {
            if !old.voided {
                panic_with_error!(&env, Error::AlreadyBooked);
            }
        }

        // The books can never claim more than the contract really received.
        let mut t = totals(&env, &token);
        let here = TokenClient::new(&env, &token).balance(&env.current_contract_address());
        if t.booked + amount > here + t.withdrawn + t.refunded {
            panic_with_error!(&env, Error::NotBacked);
        }
        t.booked += amount;

        // Credit the invoice if it exists, is open, and asks for this token.
        let ikey = Key::Invoice(invoice_id);
        let mut matched = false;
        if invoice_id != 0 {
            if let Some(mut inv) = env.storage().persistent().get::<_, Invoice>(&ikey) {
                if !inv.cancelled && inv.token == token {
                    inv.paid += amount;
                    inv.payments += 1;
                    if ledger > inv.due_ledger {
                        inv.paid_late += amount;
                    }
                    put(&env, &ikey, &inv);
                    matched = true;
                }
            }
        }
        if matched {
            t.matched += amount;
        }
        put(&env, &Key::Totals(token.clone()), &t);

        // Extend the hash chain.
        let s = env.storage().instance();
        let seq: u64 = s.get::<_, u64>(&Key::Count).unwrap() + 1;
        let prev: BytesN<32> = s.get(&Key::Head).unwrap();
        let head = chain(
            &env,
            &prev,
            &tx_hash,
            event_index,
            ledger,
            invoice_id,
            amount,
            &token,
            &from,
        );
        s.set(&Key::Count, &seq);
        s.set(&Key::Head, &head);
        bump_instance(&env);

        put(
            &env,
            &bkey,
            &Booking {
                seq,
                ledger,
                token: token.clone(),
                from: from.clone(),
                amount,
                invoice_id,
                matched,
                refunded: false,
                booked_at: env.ledger().sequence(),
                voided: false,
            },
        );
        Booked {
            invoice_id,
            seq,
            tx_hash,
            event_index,
            ledger,
            token,
            from,
            amount,
            matched,
            head,
        }
        .publish(&env);
        matched
    }

    /// Pay out booked-and-matched funds. Owner only.
    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) {
        owner(&env).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        let mut t = totals(&env, &token);
        if amount > t.matched - t.withdrawn {
            panic_with_error!(&env, Error::NotWithdrawable);
        }
        t.withdrawn += amount;
        put(&env, &Key::Totals(token.clone()), &t);
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        Withdrawn { token, to, amount }.publish(&env);
    }

    /// Strike out a booking whose money is still in the contract. Owner only.
    ///
    /// This is the answer to a recorder that booked a deposit under a false
    /// sender, number or amount: the booking stops counting, its refund is
    /// blocked for good, and the same transfer event can be booked again. The
    /// strike-out is an entry in the hash chain, so it is as public as the
    /// booking.
    ///
    /// A booking that was matched to an invoice is taken off that invoice
    /// again. That is refused once the owner has withdrawn so much that the
    /// remaining matched bookings no longer cover it.
    pub fn void(env: Env, tx_hash: BytesN<32>, event_index: u32) {
        owner(&env).require_auth();
        let bkey = Key::Booking(tx_hash.clone(), event_index);
        let mut b: Booking = match env.storage().persistent().get(&bkey) {
            Some(b) => b,
            None => panic_with_error!(&env, Error::NoBooking),
        };
        if b.refunded || b.voided {
            panic_with_error!(&env, Error::NotVoidable);
        }
        let mut t = totals(&env, &b.token);
        if b.matched {
            // What the owner already took out must stay covered by the
            // matched bookings that remain.
            if t.matched - b.amount < t.withdrawn {
                panic_with_error!(&env, Error::NotVoidable);
            }
            t.matched -= b.amount;
            let ikey = Key::Invoice(b.invoice_id);
            let mut inv: Invoice = env.storage().persistent().get(&ikey).unwrap();
            inv.paid -= b.amount;
            inv.payments -= 1;
            if b.ledger > inv.due_ledger {
                inv.paid_late -= b.amount;
            }
            put(&env, &ikey, &inv);
        }
        t.booked -= b.amount;
        put(&env, &Key::Totals(b.token.clone()), &t);
        b.voided = true;
        put(&env, &bkey, &b);

        let s = env.storage().instance();
        let seq: u64 = s.get::<_, u64>(&Key::Count).unwrap() + 1;
        let prev: BytesN<32> = s.get(&Key::Head).unwrap();
        let head = chain_void(&env, &prev, &tx_hash, event_index, b.seq);
        s.set(&Key::Count, &seq);
        s.set(&Key::Head, &head);
        bump_instance(&env);
        Voided {
            invoice_id: b.invoice_id,
            seq,
            booking_seq: b.seq,
            tx_hash,
            event_index,
            head,
        }
        .publish(&env);
    }

    /// Send an unmatched deposit back to the sender named in its booking,
    /// once `refund_delay` ledgers have passed since it was booked. Anyone
    /// may call this: the destination is fixed by the booking.
    pub fn refund(env: Env, tx_hash: BytesN<32>, event_index: u32) {
        let bkey = Key::Booking(tx_hash.clone(), event_index);
        let mut b: Booking = match env.storage().persistent().get(&bkey) {
            Some(b) => b,
            None => panic_with_error!(&env, Error::NoBooking),
        };
        if b.matched || b.refunded || b.voided {
            panic_with_error!(&env, Error::NotRefundable);
        }
        if env.ledger().sequence() < b.booked_at.saturating_add(refund_delay(&env)) {
            panic_with_error!(&env, Error::TooEarly);
        }
        b.refunded = true;
        put(&env, &bkey, &b);
        let mut t = totals(&env, &b.token);
        t.refunded += b.amount;
        put(&env, &Key::Totals(b.token.clone()), &t);
        TokenClient::new(&env, &b.token).transfer(
            &env.current_contract_address(),
            &b.from,
            &b.amount,
        );
        Refunded {
            token: b.token,
            to: b.from,
            amount: b.amount,
            tx_hash,
            event_index,
        }
        .publish(&env);
    }

    // ---- read-only ----

    pub fn invoice(env: Env, invoice_id: u64) -> Invoice {
        match env.storage().persistent().get(&Key::Invoice(invoice_id)) {
            Some(i) => i,
            None => panic_with_error!(&env, Error::NoInvoice),
        }
    }

    pub fn status(env: Env, invoice_id: u64) -> Status {
        let inv = Self::invoice(env, invoice_id);
        if inv.cancelled {
            Status::Cancelled
        } else if inv.paid == 0 {
            Status::Open
        } else if inv.paid < inv.amount {
            Status::Partial
        } else if inv.paid == inv.amount {
            Status::Paid
        } else {
            Status::Overpaid
        }
    }

    pub fn booking(env: Env, tx_hash: BytesN<32>, event_index: u32) -> Option<Booking> {
        env.storage()
            .persistent()
            .get(&Key::Booking(tx_hash, event_index))
    }

    pub fn totals(env: Env, token: Address) -> Totals {
        totals(&env, &token)
    }

    /// Head of the booking hash chain. All zeros before the first booking.
    pub fn head(env: Env) -> BytesN<32> {
        env.storage().instance().get(&Key::Head).unwrap()
    }

    /// Number of entries in the hash chain: bookings plus strike-outs.
    pub fn count(env: Env) -> u64 {
        env.storage().instance().get(&Key::Count).unwrap()
    }

    /// Number of the most recently created invoice (0 = none yet).
    pub fn last_invoice(env: Env) -> u64 {
        env.storage().instance().get(&Key::LastInvoice).unwrap()
    }

    pub fn owner(env: Env) -> Address {
        owner(&env)
    }

    pub fn recorder(env: Env) -> Address {
        env.storage().instance().get(&Key::Recorder).unwrap()
    }

    /// Ledgers a refund has to wait after the booking.
    pub fn refund_delay(env: Env) -> u32 {
        refund_delay(&env)
    }
}

fn refund_delay(env: &Env) -> u32 {
    env.storage().instance().get(&Key::RefundDelay).unwrap()
}

fn owner(env: &Env) -> Address {
    env.storage().instance().get(&Key::Owner).unwrap()
}

fn totals(env: &Env, token: &Address) -> Totals {
    env.storage()
        .persistent()
        .get(&Key::Totals(token.clone()))
        .unwrap_or_default()
}

fn put<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &Key, val: &V) {
    let p = env.storage().persistent();
    p.set(key, val);
    p.extend_ttl(key, TTL_BUMP_BELOW, TTL_KEEP);
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_BUMP_BELOW, TTL_KEEP);
}

/// next = SHA-256( prev(32) | tx_hash(32) | event_index(u32 BE) | ledger(u32 BE)
///                 | invoice_id(u64 BE) | amount(i128 BE)
///                 | XDR(ScVal token address) | XDR(ScVal from address) )
#[allow(clippy::too_many_arguments)]
fn chain(
    env: &Env,
    prev: &BytesN<32>,
    tx_hash: &BytesN<32>,
    event_index: u32,
    ledger: u32,
    invoice_id: u64,
    amount: i128,
    token: &Address,
    from: &Address,
) -> BytesN<32> {
    let mut b = Bytes::new(env);
    b.extend_from_array(&prev.to_array());
    b.extend_from_array(&tx_hash.to_array());
    b.extend_from_array(&event_index.to_be_bytes());
    b.extend_from_array(&ledger.to_be_bytes());
    b.extend_from_array(&invoice_id.to_be_bytes());
    b.extend_from_array(&amount.to_be_bytes());
    b.append(&token.clone().to_xdr(env));
    b.append(&from.clone().to_xdr(env));
    env.crypto().sha256(&b).to_bytes()
}

/// A strike-out is a chain entry of its own shape (80 bytes, never the length
/// of a booking entry):
/// next = SHA-256( prev(32) | "void" | tx_hash(32) | event_index(u32 BE)
///                 | booking_seq(u64 BE) )
fn chain_void(
    env: &Env,
    prev: &BytesN<32>,
    tx_hash: &BytesN<32>,
    event_index: u32,
    booking_seq: u64,
) -> BytesN<32> {
    let mut b = Bytes::new(env);
    b.extend_from_array(&prev.to_array());
    b.extend_from_array(b"void");
    b.extend_from_array(&tx_hash.to_array());
    b.extend_from_array(&event_index.to_be_bytes());
    b.extend_from_array(&booking_seq.to_be_bytes());
    env.crypto().sha256(&b).to_bytes()
}

mod test;
