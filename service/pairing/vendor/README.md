# Phone pairing page vendor files

Browser libraries served by `GET /pair?asset=js` ahead of the hand-written page scripts (`phone-serve.js` `VENDOR_FILES`). Hand-written glue is `../phone-crypto.js`. Both libraries parse as ES2017 and use no BigInt, so they run on Chromium 63 and older phone browsers. `SHA256SUMS` pins every file here; `test/test-phone-crypto.js` re-checks it.

| File | Origin | Licence | Bytes | SHA-256 |
|---|---|---|---|---|
| `nacl.min.js` | tweetnacl 1.0.3, `nacl.min.js`, copied unmodified from the npm tarball (registry integrity `sha512-6rt+RN7aOi1nGMyC4Xa5DdYiukl2UWCbcJft7YhxReBGQD7OAM8Pbxw6YMo4r2diNEA8FEmu32YOn9rhaiE5yw==`) | Unlicense, public domain (`LICENSE-tweetnacl.txt`) | 18456 | `973cc5733cc7432e30ee4682098f413094f494bccf76a567c23908c5035ddbbc` |
| `phone-mlkem768.js` | Generated: mlkem 3.2.0 (npm, same files as `@webpqc/mlkem` 3.2.0) bundled by esbuild 0.25.12 | MIT (`LICENSE-mlkem.txt`; esbuild is MIT and is build-time only) | 39884 | `c02cf2ccedd3a1a61c40961da1f7e2dc251ceeda5bb5b49698a9a0c9ae6c0d50` |
| `LICENSE-tweetnacl.txt` | tweetnacl 1.0.3 `LICENSE` | | 1210 | `88d9b4eb60579c191ec391ca04c16130572d7eedc4a86daa58bf28c6e14c9bcd` |
| `LICENSE-mlkem.txt` | mlkem 3.2.0 `LICENSE` | | 1072 | `ab49bdfb96b9c0117f908b82eb1f690be42028658f5a52fba5553b95fa90cd35` |

## What each file does

- tweetnacl: X25519 as `nacl.scalarMult` and `nacl.scalarMult.base` (RFC 7748). No other primitive is used.
- `phone-mlkem768.js`: global `PairPhoneMlKem768` with `ekLength`, `ctLength`, `ssLength`, `validateEk(ek)` and `encapsulate(ek, m)` returning `{ ct, ss }`. It is ML-KEM.Encaps_internal (FIPS 203 Algorithm 17) with the caller's 32-byte `m`, synchronous. The page never decapsulates.

## Reproducible build of `phone-mlkem768.js`

```bash
tools/build-phone-mlkem.sh
```

Inputs, all pinned in the script: mlkem 3.2.0 (tarball sha256 `32c078d6342178ddf1790aaac2d2ac9e3e7085144c058a1b32462421764062a7`, registry integrity `sha512-wKdCwoBEaaYzSaVAe5ecHQmXeIq3K/wGfwl8yJjqZuBFo1++7nhP+luMH6hBS3DfVqeOyM5G3spegPgtWoPGJQ==`), esbuild 0.25.12 (registry integrity `sha512-bbPBYYrtZbkt6Os6FiTLCTFxvq4tt3JKall1vRwshA3fdVztsLAatFaZobhkBC8/BrPetoa0oksYoKXoG4ryJg==`), `tools/phone-mlkem-entry.js` and `tools/phone-mlkem-build.cjs`. The script installs both in a temporary folder outside the shipped tree, verifies both integrities, builds with `--target=es2017 --format=iife --platform=browser`, and refuses output whose SHA-256 differs from the pin. Two runs give the same hash.

- The published mlkem package is plain JavaScript (compiled by its author); its public API is asynchronous and uses Web Crypto first, so the entry imports its internal synchronous encapsulation functions by relative path.
- `phone-mlkem-build.cjs` stubs the package's `native.js` (Web Crypto delegation), which cannot take a caller `m` and needs a `globalThis` proxy that Chromium 63 lacks. No `globalThis` shim is needed in the output.
- esbuild lowers private fields (WeakMap helpers), `?.`, `??`, object spread and optional catch binding to ES2017. The result contains no BigInt, `?.`, `??`, `#private` or `globalThis` (checked by `test-phone-crypto.js`). The remaining `async` function is dead code from the package class and is valid ES2017.

To change a version: edit the pins in the script, run it with `OUT_SHA256=` empty, re-run the tests, then update the pin, `SHA256SUMS` and this table.
