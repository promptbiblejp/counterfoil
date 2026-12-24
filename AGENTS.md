# Running Counterfoil

Needs Node.js 22.12 or newer. No keys, no wallet, no `.env`.

```sh
npm install
npm run demo
```

`npm run demo` creates a throwaway Stellar testnet account, deploys a private copy of the contract (same Wasm as the live one) and runs the whole flow against it: invoice, payment to the muxed `W...` address, booking, four cheats the contract refuses, refund, withdrawal, the independent check, and a lying recorder that the check catches. It prints every transaction and ends with `RESULT: PASS`. It takes about a minute and needs network access to `soroban-testnet.stellar.org` and `friendbot.stellar.org`.

Other commands:

| Command | What it does |
| --- | --- |
| `npm run verify` | Re-checks the live contract's books against the public transfer events. Prints `RESULT MATCH`. |
| `npm test` | 38 tests of the verifier and the tools. No network. |
| `cargo test` | 39 contract tests. Needs Rust. No network. |
| `python3 -m http.server 5179` | Serves the dashboard (`/`) and the self-serve page (`/try.html`). |

The same self-serve run is live in the browser: <https://promptbiblejp.github.io/counterfoil/try.html>.

What is real and what is not: everything runs on Stellar **testnet** with real transactions. In the self-serve run one throwaway key plays owner, recorder and payer; the live contract in `counterfoil.json` has separate accounts for each. The recorder of the live contract is not running all the time.
