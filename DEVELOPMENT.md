# Development and compatibility

Development checks pin Pi **1.5.0** and TypeBox **1.3.27**, matching the audited
host. Wildcard peers follow Pi's module-sharing contract. Pi supplies those
modules at runtime; do not put host packages in runtime dependencies.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check  # strict production-source check against real host types
bun test
cargo test --manifest-path crates/hashline/Cargo.toml
```

Commit `bun.lock` and `crates/hashline/Cargo.lock` when their dependencies change.
Test both the TypeScript fallback and the Rust engine when changing patch semantics.
