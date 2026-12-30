# Counterfoil

**One deposit address per invoice, on a single Soroban contract — with books that anyone can re-check.**

Built for *Stellar Hacks: Full Orbit*. Runs on Stellar testnet.

▶ **Demo video (100 seconds):** https://promptbiblejp.github.io/counterfoil/counterfoil-demo.mp4

## Try it in two minutes

No wallet, no keys, no setup. Both ways create a throwaway testnet account, deploy **your own copy** of the contract from the same Wasm as the live one, and run the whole flow against it with real testnet transactions:

- **In the browser:** <https://promptbiblejp.github.io/counterfoil/try.html> — press *Run it on testnet*.
- **From a clone** (Node.js 22.12 or newer):

  ```sh
  git clone https://github.com/promptbiblejp/counterfoil && cd counterfoil
  npm install
  npm run demo
  ```

What you see, step by step, each with its transaction link:

```
 1. ok       Create a throwaway testnet account (friendbot)
             GB3CJ6Z5…4OBX
 2. ok       Deploy your own copy of the contract (same Wasm as the live one)
             CCKJS46W…7LTB · wasm a96d957108fb…
 3. ok       Issue invoice No. 1 for 5 XLM
             deposit address WCKJS46W…FRLQ
 4. ok       Pay it: a plain token transfer of 5 XLM to that address
 5. ok       Send 1 XLM to the contract with no invoice number (a stray deposit)
 6. ok       Recorder: read the two transfer events from the token contract and book them
             · 5 XLM → invoice #1
             · 1 XLM → unmatched (can only be sent back)
 7. REFUSED  Cheat 1: book the same transfer a second time
             contract error #4 AlreadyBooked
 8. REFUSED  Cheat 2: book 1 XLM that never arrived
             contract error #5 NotBacked
 9. REFUSED  Cheat 3: owner withdraws 6 XLM although only 5 belong to an invoice
             contract error #7 NotWithdrawable
10. REFUSED  Cheat 4: “refund” a payment that settled an invoice
             contract error #9 NotRefundable
11. ok       Owner withdraws the 5 XLM that were booked against the invoice
12. ok       Independent check: replay the public events and compare with the contract
             BOOKS MATCH · 2 transfers, 2 bookings, head 4c3ee948c7c31c76…
13. ok       Now the recorder lies: 2 more XLM arrive with no number, and it books them as sent by another address
             the contract accepts it: it cannot read the transfer event. Booked sender GBXJZP…, real sender GB3CJ6…
14. REFUSED  Cheat 5: the liar asks for the “refund” to the address it named
             contract error #12 TooEarly — a refund has to wait 6 ledgers after the booking
15. CAUGHT   Independent check again — the lie must show up
             MISMATCH, as it should be · booking #3: from is GBXJZPFZ…TN26 in the books but GB3CJ6Z5…4OBX in the transfer event
16. ok       Owner strikes the false booking out
             it no longer counts and can never be refunded; the strike-out is an entry in the hash chain
17. ok       An honest recorder books the same transfer again, with the sender the event names
18. ok       Independent check a third time
             BOOKS MATCH · 3 bookings count, 1 struck out, head d76ce4bb8179ceed…
19. ok       Wait out the delay, then refund both stray deposits — each goes back to the address it came from
             · 1 XLM → GB3CJ6… (the sender in the transfer event)
             · 2 XLM → GB3CJ6… (the sender in the transfer event)
             3 XLM left the contract, none of it to the address the liar named

RESULT: PASS
```

Steps 7–10 and 14 are simulations the contract rejects; nothing is sent. Step 13 is the one lie the contract cannot see by itself: it cannot read the transfer event, so it has to take the recorder's word for who sent a deposit (see *What the contract can and cannot guarantee*). Steps 14–19 are the answer: the public replay shows the lie at once, the refund it was after has to wait, the owner strikes the booking out, and the money goes back to the address the transfer really came from. A run from 30 December: contract [`CCKJS46W…7LTB`](https://stellar.expert/explorer/testnet/contract/CCKJS46WBDQBEZEXR4EAIVATZPI6SI33BSPLH37FKQNGZH6BBNDO7LTB), deployed in [`d89429c4…265ee6`](https://stellar.expert/explorer/testnet/tx/d89429c477547331f36502c4a5a24885b24d5786270091adcb019ff13d265ee6), the false booking in [`2a6ff3df…b762c9`](https://stellar.expert/explorer/testnet/tx/2a6ff3df150a24c0412912f63d655c166e156ceb18e9275d58e8525e36b762c9), the strike-out in [`3bcd6b49…dca025`](https://stellar.expert/explorer/testnet/tx/3bcd6b4927201b05809f678d508cc299d247d709b590470e972b3b5a61dca025), the refund of those 2 XLM to their real sender in [`dc7e0b74…690bb4`](https://stellar.expert/explorer/testnet/tx/dc7e0b740ec6da54aa54dd6172c4835f0727f37ba0e65fd807f0fe4046690bb4).

## The shop desk

The run above is a script. The desk is the merchant's side, worked by hand: <https://promptbiblejp.github.io/counterfoil/shop.html>

One click opens a shop of your own on testnet (your own copy of the contract, same Wasm) and funds a second throwaway account as your **test customer**, so payments come from another address than the owner's. Then, in any order:

- **Issue an invoice**: amount, a line saying what it is for, and when it is due. You get its number, its `W...` deposit address and a QR code. Only the SHA-256 of the "for" line goes on chain.
- **Take payments**: the customer pays in full, pays half, pays an invoice you cancelled, or sends money with no number at all. Each is a plain token transfer.
- **Arrivals**: the desk lists transfers that are not in the books yet, read from the token contract's own events, and says what booking each one will do *before* you book it: "credits invoice No. 3: paid", or "holds the money for its sender: invoice No. 2 is cancelled".
- **Withdraw** what was booked against invoices. **Send back** what matched none, once the waiting time is over; press it early and the contract's refusal (`#12 TooEarly`) is shown as it is.
- A stamp at the top re-checks the books after every action, and a link opens the read-only dashboard on your shop, the page a customer or auditor would use.

The same day at the desk from a terminal, with every amount asserted:

```sh
npm run desk
```

```text
 1. Two throwaway accounts: shop GCBNLL…, customer GA64I6…
 2. Shop opened: CCA2DBT5G2DWRNMFOXPDRK3CCMS57URKDMPETYHD3BEMR5TIPDATYXET (refunds wait 12 ledgers)
 3. Three invoices issued. No. 1 pays to WCA2DBT5G2DWRNMFOXPDRK3CCMS57URKDMPETYHD3BEMR5TIPDATYAAAAAAAAAAAAEZDK
 4. Invoice No. 3 cancelled before anyone paid it
 5. Customer sent four plain transfers: 12.5 to No. 1, 15 to No. 2, 1 with no number, 3 to the cancelled No. 3
 6. Inbox shows 4 arrivals (31.5 XLM): No. 1 → Paid · No. 2 → Partial · held: it carries no invoice number · held: invoice No. 3 is cancelled
 7. All four booked. No. 1 Paid, No. 2 Partial, No. 3 Cancelled; 27.5 XLM can be withdrawn, 4 XLM can only go back
 8. Owner asks for 27.5000001 XLM: REFUSED (#7 NotWithdrawable)
 9. Owner withdraws 27.5 XLM
10. Sending a held deposit back at once: REFUSED (#12 TooEarly)
11. After the wait, 4 XLM went back to the customer. The contract holds 0 XLM

Books:  4 transfers, 4 chain entries, head 5380b56723f9c9b2… — BOOKS MATCH

RESULT: PASS
```

(Transaction links are printed under each step; they are left out here. That shop is still on testnet: [`CCA2DBT5…TYXET`](https://stellar.expert/explorer/testnet/contract/CCA2DBT5G2DWRNMFOXPDRK3CCMS57URKDMPETYHD3BEMR5TIPDATYXET).)

## The problem

A merchant who takes payments on Stellar has to know *which invoice* each incoming payment is for. Classic accounts solve this with memos or muxed `M...` accounts. Contracts could not: a payment to a `C...` address carried nothing that says what it was for, so a contract that collects payments needed a custom `pay(invoice_id)` function that ordinary wallets and exchanges cannot call.

Protocol 30 changed that. A contract address can now be **muxed** (`W...`, CAP-84): the same contract, plus a 64-bit number. A plain token `transfer` to a `W...` address delivers the tokens to the contract and publishes the number in the transfer event as `to_muxed_id`.

## What Counterfoil does

- The owner issues an invoice on-chain: token, amount, due ledger.
- The invoice number *is* the mux id, so every invoice has its own deposit address `W(contract, number)`. The payer just sends a normal transfer to it. No custom call, no memo.
- A token transfer does not run the receiving contract, so the contract cannot see deposits by itself. A small **recorder** reads the transfer events and books each one into the contract.
- The contract does **not** simply trust the recorder. It enforces:

| Rule | What it stops |
| --- | --- |
| One booking per transfer event (tx hash + event index) | Booking the same payment twice |
| Booked total ≤ current balance + withdrawn + refunded, per token | Booking money that never arrived |
| Every booking extends a SHA-256 hash chain stored in the contract | Rewriting or reordering history unnoticed |
| The owner can withdraw only what was booked against an invoice | Spending money that is not the owner's yet |
| A deposit booked as unmatched never goes to the owner. It can only be sent back to the sender named in its booking, and anyone can trigger that | Stray or mistaken payments getting stuck or kept |
| A refund has to wait a set number of ledgers after the booking, and the owner can strike out (`void`) any booking whose money is still in the contract | A recorder that names a false sender to have a deposit "sent back" to itself, or books a deposit to the wrong invoice or with the wrong amount |
| A strike-out is an entry in the same hash chain, and a struck-out booking can be booked again | Hiding a correction, or losing the deposit behind it |

- A **verifier** (CLI and the web page) needs no key and trusts nobody: it re-reads the transfer events straight from the token contracts, compares every booking field by field, replays the hash chain, and compares the result with the head stored in the contract. If the recorder ever booked a payment to the wrong invoice, with the wrong amount or under a false sender, it prints `MISMATCH` and says which booking.
- The keys are split on purpose. The **recorder** key is online and can only write bookings: by itself it moves no money. The **owner** key issues invoices, withdraws what was booked against them, and strikes out a false booking. A deposit booked as unmatched never becomes the owner's.

Invoice states: `Open`, `Partial`, `Paid`, `Overpaid`, `Cancelled`. Payments that close after the due ledger are counted separately as late.

## Live on testnet

| | |
| --- | --- |
| Dashboard | <https://promptbiblejp.github.io/counterfoil/> |
| Contract | [`CCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CNEKT`](https://stellar.expert/explorer/testnet/contract/CCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CNEKT) (refund delay 360 ledgers, about 30 minutes) |
| Deploy | [`097f1935…79a92c`](https://stellar.expert/explorer/testnet/tx/097f193534f8a0663d56b0b3f07305c79b9d1a5d691165277befcaf88a79a92c) |
| Invoice #1 created (25 XLM) | [`186e2b2c…534390`](https://stellar.expert/explorer/testnet/tx/186e2b2c0216ae6b3d115fca2172cf804fa00cd0575a0a87220320e1cd534390) |
| Payment to invoice #1's `W...` address, and its booking | [`21fb7e56…d2130d`](https://stellar.expert/explorer/testnet/tx/21fb7e56aab5839716477ff1495d549e36942ea057a4e379c5a9160bded2130d), [`c676373f…7263d5`](https://stellar.expert/explorer/testnet/tx/c676373f53b9543b48240630fbca371c8591b3f331ee8ffa24c59582e37263d5) |
| Partial payment to invoice #2 (15 of 40 XLM) | [`db1c5021…2b5a5b`](https://stellar.expert/explorer/testnet/tx/db1c502182316b2c389b0b70604b67f7c84b5f8efeccb8dd866748eb822b5a5b) |
| Rest of invoice #2 paid by a second address, after the due ledger (booked as late) | [`3aba98a3…0f5b58`](https://stellar.expert/explorer/testnet/tx/3aba98a3b74aae185e4823698274aad05c50fa1fe80ed50832ec0a2b3f0f5b58) |
| Invoice #3 (30 XLM) paid by two different addresses | [`24f67cc6…eead0b`](https://stellar.expert/explorer/testnet/tx/24f67cc6268ea8563011be8246c01fbefa7f17131aeca33656a3cf04aeeead0b), [`6dc64889…ca77d9`](https://stellar.expert/explorer/testnet/tx/6dc6488957c7dc15505027a21e93cbb483a634887146f6a286accb321eca77d9) |
| Invoice #4 (12 XLM) overpaid with 15 XLM | [`8d887cdd…af55fb`](https://stellar.expert/explorer/testnet/tx/8d887cdda3b0b91fb0f0188c6be6b8bea474f7e59c955a950e0d977bc7af55fb) |
| Invoice #5 (20 USDC) paid in testnet USDC | [`d3b4fcf7…2a34f9`](https://stellar.expert/explorer/testnet/tx/d3b4fcf72e47ba3854e55b82d5bd99da01df8d85022f175868d7f461302a34f9) |
| Partial payment to invoice #6 (10 of 35 USDC) | [`d4409c06…2e4844`](https://stellar.expert/explorer/testnet/tx/d4409c0675c33937cd38045bf66118096c9b8d817d1b1bd1823aaa0ca52e4844) |
| Invoice #7 cancelled, then paid anyway; sent back by a third party after the delay | [`6db4af38…bec9d8`](https://stellar.expert/explorer/testnet/tx/6db4af385830941b4e655bd9207fdf43a8eaf8d997a7175be494d04ecfbec9d8), [`cd9c1d4b…7fbefe`](https://stellar.expert/explorer/testnet/tx/cd9c1d4b8b891a36f981e6db831615c18d35885219db8281159afa7e1e7fbefe) |
| XLM sent to a USDC invoice (wrong token); sent back by a third party after the delay | [`a236d3c9…4e74ba`](https://stellar.expert/explorer/testnet/tx/a236d3c95425df13f0ae999c63326b1ca2f7cf972141ccd8de231e1a874e74ba), [`d1261c5b…77f75f`](https://stellar.expert/explorer/testnet/tx/d1261c5bb6f1084f17f5c059450088b9c5dd1a359f7e4d187fdbe0cb6977f75f) |
| Owner withdraws 40 XLM and 20 USDC | [`513c5866…93e44c`](https://stellar.expert/explorer/testnet/tx/513c58663012e5095cb11032c6b58551702e47eec22d4c0a005761673493e44c), [`8018717c…bc2dea`](https://stellar.expert/explorer/testnet/tx/8018717c449c474bf070c5187271db1a14bc95484544ad6fd0f36b0adabc2dea) |

**Two false bookings, caught and put right on the live contract.** Both were made on purpose, with the real recorder key.

*A false sender* (chain entries #11 to #13):

| | |
| --- | --- |
| 3 XLM arrive for a number that is no invoice (999) | [`fc595cd4…2efd13`](https://stellar.expert/explorer/testnet/tx/fc595cd464ae91afa8d2f387d952085cfbd0346dd1eb44a972dc5f3a232efd13) |
| The recorder books them as sent by its own address | [`68396220…9a7af1`](https://stellar.expert/explorer/testnet/tx/68396220f9db523658295dfcab747bc0a113044aa79a097cd1691456d19a7af1) |
| A third party asks for the refund | refused: contract error #12 `TooEarly` (a simulation, nothing sent) |
| `node tools/verify.mjs` | `PROBLEM booking #11: from is GBKJ7RUF…OEZ5 in the books but GBRERP43…UIH7 in the transfer event` · `RESULT MISMATCH` |
| The owner strikes booking #11 out | [`6f94b374…f1fa33`](https://stellar.expert/explorer/testnet/tx/6f94b374d1e15d26f158c602ea72e55031b9d7de3d38b3da87db583713f1fa33) |
| The recorder books the same transfer again, with the sender from the event | [`78b04295…cd52aa`](https://stellar.expert/explorer/testnet/tx/78b04295ff19dc4089bb60edc5e83dcf8db358a7bdac7bede5669603f0cd52aa) |
| `node tools/verify.mjs` | `RESULT MATCH` |
| After the delay, a third party triggers the refund: the 3 XLM go back to the address that sent them | [`df406c98…a18427`](https://stellar.expert/explorer/testnet/tx/df406c98f0c0d660cee7503dd22be97c57bb89d1cc29c02f274c04f586a18427) |

*A false invoice number* (chain entries #14 to #16):

| | |
| --- | --- |
| 4 XLM arrive for a number that is no invoice (998) | [`ac4c6940…f2bbd6`](https://stellar.expert/explorer/testnet/tx/ac4c69404c4d72dc16c79ccb1884e1d7d3e4c2849983aff0fbc42f4a55f2bbd6) |
| The recorder books them to invoice #8, which then shows as paid in full | [`8d66cdd6…53989e`](https://stellar.expert/explorer/testnet/tx/8d66cdd67ff3ad91bcb70986730f703866c5927a51853963c1e94f7c3d53989e) |
| `node tools/verify.mjs` | `PROBLEM booking #14: invoiceId is 8 in the books but 998 in the transfer event` · `RESULT MISMATCH` |
| The owner strikes booking #14 out; invoice #8 is back at 1 of 5 XLM | [`640eab65…d939f5`](https://stellar.expert/explorer/testnet/tx/640eab657ddc3e9296f7bc40fde0b30d88e48a5b086e5552b5f94509aad939f5) |
| The recorder books the transfer again, as the unmatched deposit it is | [`5fa0e855…9cdcad`](https://stellar.expert/explorer/testnet/tx/5fa0e85581d5b4fc420a13e49c296538ca63044fea81aad2449a4e973f9cdcad) |
| `node tools/verify.mjs` | `RESULT MATCH` |
| After the delay, a third party triggers the refund to the address that sent them | [`160cee6d…ac05c8`](https://stellar.expert/explorer/testnet/tx/160cee6dd8e71f22c147669112839edb96c022a5a03b49d8d3032d5f81ac05c8) |

Today the contract holds 8 invoices, 13 transfers and 17 chain entries (15 bookings, two of them struck out, and the two strike-outs) from 5 paying addresses, in XLM and testnet USDC. Every address is a testnet account of the author; nobody else has paid yet.

**Invoice #8 (5 XLM, 1 XLM paid so far) is left open for you.** Its address is `WCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CMAAAAAAAAAAABBKTG`. Pay any amount to it (see *Pay an invoice* below), open the dashboard and press *Check again*: your transfer is listed as "arrived, not booked yet" as soon as the network has it. It becomes a booking the next time the recorder runs; the recorder is not running all the time.

Deposit address of invoice #1: `WCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CMAAAAAAAAAAAAF6KE`

## Run it

Needs Node.js 22.12 or newer. `npm run demo` (above) runs the whole flow on a fresh copy. To re-check the live contract's books instead:

```sh
git clone https://github.com/promptbiblejp/counterfoil
cd counterfoil
npm install
node tools/verify.mjs
```

```
contract   CCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CNEKT
ledgers    6512802 .. 6513282
deposits   13 transfer events to the contract
bookings   17 chain entries replayed (from the first one), 17 on-chain
struck out 2 bookings struck out by the owner (#11, #14); 13 count
head       119d4f53132ff3309d5edc722a649d09109725a70b99f0f04f1b4b4f9757c8a3
RESULT     MATCH — the books agree with the public transfer events
```

The dashboard is live at <https://promptbiblejp.github.io/counterfoil/>. It is a static page, so to run it yourself serve the repository root with any static server and open it:

```sh
python3 -m http.server 5179
# http://localhost:5179/
```

It shows every invoice with its deposit address and QR code, the payments booked against it, the money totals, the unmatched deposits with the time until they can be sent back, the bookings the owner struck out, and the result of the same independent check, recomputed in your browser. It is read-only: it holds no key and sends no transaction. Add `?contract=C...&from=<deploy ledger>` to look at another deployment; `try.html` links to your own copy that way.

### Pay an invoice

Any token transfer to the invoice's `W...` address works. With the Stellar CLI (30 or newer), paying 1 XLM toward the open invoice #8:

```sh
stellar contract invoke --id CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --source <you> --network testnet --send=yes -- \
  transfer --from <you> \
  --to WCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CMAAAAAAAAAAABBKTG \
  --amount 10000000
```

`<you>` is any testnet identity (`stellar keys generate me --network testnet --fund` makes one). `CDLZ…CYSC` is the testnet contract of native XLM; testnet USDC is `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. Run `node tools/verify.mjs` afterwards: the payment shows up as `pending` until the recorder books it.

### Deploy your own

Needs the Stellar CLI (30 or newer) and Rust with the `wasm32v1-none` target.

```sh
cargo test                      # 54 contract tests, incl. 400 random steps that must keep the books equal to the money
npm test                        # 69 tests of the verifier, the tools and the shop desk, incl. a lying recorder, a busy RPC and fake transfer events
bash scripts/deploy-testnet.sh  # builds, deploys, writes counterfoil.json (REFUND_DELAY=360 ledgers by default)
```

The script creates three testnet identities (`cf-owner`, `cf-recorder`, `cf-payer`) and funds them from friendbot. Then:

```sh
# issue an invoice for 25 XLM (returns its number)
stellar contract invoke --id <contract> --source cf-owner --network testnet --send=yes -- \
  create_invoice --token CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --amount 250000000 --due_ledger <ledger> \
  --reference 0000000000000000000000000000000000000000000000000000000000000000

# run the recorder (put the recorder's secret key in .env, see .env.example)
node --env-file=.env tools/record.mjs --watch

# if the verifier ever reports a false booking (sender, invoice number or amount):
# strike it out, for a false sender before the refund delay is over.
# The recorder then books the transfer again.
stellar contract invoke --id <contract> --source cf-owner --network testnet --send=yes -- \
  void --tx_hash <hash of the transfer> --event_index <index>
```

## How the pieces fit

```
payer ──transfer(to = W(contract, 7))──▶ token contract ──▶ balance of the contract
                                              │
                                              └─ event: transfer … {amount, to_muxed_id: 7}
                                                        │
                        recorder (tools/record.mjs) ◀───┤───▶ verifier (tools/verify.mjs, web page)
                                 │                                    │
                                 ▼                                    ▼
                 contract.record(tx, index, ledger,        replays the events, recomputes the
                   token, from, amount, 7)                 hash chain, compares with contract.head()
```

- `contracts/counterfoil/src/lib.rs` — the contract (Rust, soroban-sdk 30): `create_invoice`, `cancel_invoice`, `record`, `void`, `withdraw`, `refund` and the read-only views. `test.rs` has the tests.
- `tools/core.mjs` — shared logic: reading events, the hash chain, the audit. Used by the CLI and the web page alike.
- `tools/record.mjs` — the recorder. `tools/verify.mjs` — the verifier.
- `tools/flow.mjs` — the self-serve run on a fresh copy of the contract, including the false booking and its correction. `tools/demo.mjs` runs it in a terminal, `try.html` in the browser.
- `tools/shop.mjs` — the shop desk: issue, book, withdraw, send back, and the rule that predicts what a booking will do. `tools/desk.mjs` runs a day at the desk in a terminal, `shop.html` is the desk in the browser.
- `archive.json` — a saved copy of the events, for when the RPC has dropped them. `tools/archive.mjs` refreshes it.
- `index.html`, `try.html`, `shop.html`, `web/` — the dashboard, the self-serve page and the shop desk.

Hash chain step, identical in Rust and JavaScript:

```
booking:     head' = SHA-256( head | tx_hash | event_index (u32 BE) | ledger (u32 BE)
                              | invoice_id (u64 BE) | amount (i128 BE) | XDR(token) | XDR(from) )
strike-out:  head' = SHA-256( head | "void" | tx_hash | event_index (u32 BE) | booking_seq (u64 BE) )
```

Two tests pin both steps to values the live contract produced on testnet.

## What the contract can and cannot guarantee

- **It can:** never book one transfer twice, never book more than arrived, never let the owner withdraw money that was not booked against an invoice, never send an unmatched deposit anywhere but to the sender named in its booking, and never change its history without moving the chain head.
- **It cannot read transfer events.** So it has to take the recorder's word for three things about each deposit: the sender, the invoice number and the ledger. The verifier checks exactly those against the public events, for anyone, without a key.
- **A wrong invoice number or amount** shows up in the check as a mismatch, and the total can never exceed what arrived. The owner strikes the booking out, which takes it off the invoice again, and it is booked again. That works as long as the money booked against invoices and not yet withdrawn still covers it, so run the check before a withdrawal.
- **A false sender** is the case that could cost a payer money: an unmatched deposit is refundable to the sender in its booking. That is why refunds wait (`refund_delay`, set at deployment; 360 ledgers on the live contract, 6 in the self-serve run) and why the owner can strike a booking out. The guarantee is this: a recorder key alone cannot take a deposit as long as the owner, or anyone who tells the owner, runs the check within the delay. If nobody looks for longer than the delay, the refund goes to the sender the booking names. Pick the delay to fit how often you check; `tools/verify.mjs` exits with code 2 on a mismatch (and 3 when it could not read the network), so it can run on a timer and raise an alarm.
- **Owner and recorder together are the merchant.** The split protects against one stolen online key, not against a merchant who controls both.
- The public testnet RPC keeps about seven days of events. Older ones are read from `archive.json`, a copy saved in this repository, so the replay still starts at the first booking. An altered entry in the archive cannot pass: the hash chain over the bookings and strike-outs has to end at the head stored in the contract, and each booking commits to its transfer's transaction hash, amount, token, sender and invoice. What the archive cannot prove by itself is that an archived transfer happened; for that, open its transaction hash in an explorer or use an archive RPC. The page and the CLI say when they used the archive. Without the file, the verifier reports that the events are outside the RPC window. `node tools/archive.mjs` saves the current events; run it at least once a week.
- One `getEvents` call on the public RPC scans only about 10,000 ledgers (some 14 hours) and can return an empty page with a cursor, and the RPC refuses requests when it is busy. The tools follow the cursor to the latest ledger, read three stretches at a time and ask again with growing waits when they are refused. Tests cover both.
- Anyone can deploy a contract that publishes `transfer` events to this address. A transfer counts as a deposit only when its token is one an invoice asks for, or one a booking names; the verifier reports the rest as ignored and the recorder does not book them.
- `try.html` and `npm run demo` use a throwaway key that plays owner, recorder and payer at once, on a private copy of the contract with a refund delay of 6 ledgers. That shows the rules, not a real merchant; the live contract above has separate owner, recorder and payer accounts and a delay of 360 ledgers. `shop.html` and `npm run desk` add a separate payer account and a delay of 12 ledgers; owner and recorder are still one throwaway key, kept in the tab's session storage.
- The payer's wallet must be able to send to a `W...` address. Anything that can build a token `transfer` can (the Stellar CLI and SDKs do today).
- An overpayment stays on the invoice and is shown as `Overpaid`; returning the difference is up to the owner.

## License

MIT
