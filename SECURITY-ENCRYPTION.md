# Encryption at rest

Both keys are optional, independent, 64 random bytes in hex or base64:

```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

A key that is set but malformed stops startup. Keep a backup of each: without it the data it seals is gone.
The envelope format is inf512-v1; see [third_party/inf512-v1](third_party/inf512-v1).

## `FP_MASTER_KEY`: command-signing key

Seals the signing key file (AES-256-GCM) when the file is written. API keys are stored only as SHA-256 hashes.
Rotate this key with `npm run rotate-master-key`. There is no rotation command for `ENC_VOLUME_KEY` yet.

## `ENC_VOLUME_KEY`: database

Seals the whole SQLite file (AES-256-XTS + HMAC-SHA-512). The process works on an in-memory copy and
writes a sealed snapshot (temp file, fsync, atomic rename):

* on startup, which also migrates an existing plaintext database (stop other processes using it first)
* every `FP_CHECKPOINT_MS` (default 30 s) when rows have changed
* before newly issued station commands are returned by `GET /v1/stations/:id/commands`,
  so a crash cannot roll a command counter back below what a station has seen
* on clean shutdown

Limits:

* A crash or power loss loses the changes since the last snapshot, including ledger entries.
* Each snapshot encrypts the whole database and blocks the server while it does.
* The path in `FP_DB_PATH` is bound into the envelope. Keep it exactly the same (relative and absolute differ).
* Run one server process per database file.
* Migration overwrites the plaintext file but does not scrub old blocks from the disk.
