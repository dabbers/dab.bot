# Vendored MathParser wasm build

Generated files — do not edit. Built from
[dabbers/MathParser](https://github.com/dabbers/MathParser) branch
`claude/loving-sagan-9gitfv` at commit `4f195c5`, crate `mathparser-wasm` 0.1.0,
with wasm-bindgen 0.2.130 (`--target nodejs`).

To rebuild, in a MathParser checkout:

```
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130
cargo build -p mathparser-wasm --release --target wasm32-unknown-unknown
wasm-bindgen target/wasm32-unknown-unknown/release/mathparser_wasm.wasm --target nodejs --out-dir <this directory>
```

Keep `package.json` here (`"type": "commonjs"`): the generated loader is CommonJS
inside an ESM workspace. Update the commit above when you rebuild.
