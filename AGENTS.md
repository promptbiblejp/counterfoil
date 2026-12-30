# Running Counterfoil

Needs Node.js 22.12 or newer. No keys, no wallet, no `.env`.

```sh
npm install
npm run demo
```

`npm run demo` creates a throwaway Stellar testnet account, deploys a private copy of the contract (same Wasm as the live one) and runs the whole flow against it: invoice, payment to the muxed `W...` address, booking, four cheats the contract refuses, withdrawal, the independent check, and then a recorder that books a deposit under a false sender: the check catches it, the refund it was after is refused, the owner strikes the booking out, it is booked again, and the money goes back to the real sender. It prints every transaction and ends with `RESULT: PASS`. It takes under two minutes and needs network access to `soroban-testnet.stellar.org` and `friendbot.stellar.org`.

Other commands:

| Command | What it does |
| --- | --- |
| `npm run verify` | Re-checks the live contract's books against the public transfer events. Prints `RESULT MATCH`. If the public RPC is busy it asks again by itself; if it still cannot read, it prints `COULD NOT CHECK` and exits with code 3 (a mismatch is code 2). |
| `npm test` | 57 tests of the verifier and the tools. No network. |
| `cargo test` | 54 contract tests. Needs Rust. No network. |
| `python3 -m http.server 5179` | Serves the dashboard (`/`) and the self-serve page (`/try.html`). |

The same self-serve run is live in the browser: <https://promptbiblejp.github.io/counterfoil/try.html>.

What is real and what is not: everything runs on Stellar **testnet** with real transactions. In the self-serve run one throwaway key plays owner, recorder and payer, and refunds wait 6 ledgers; the live contract in `counterfoil.json` has separate accounts for each and a refund delay of 360 ledgers (about 30 minutes). The recorder of the live contract is not running all the time.
