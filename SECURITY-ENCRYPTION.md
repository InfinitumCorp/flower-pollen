# Encryption at rest

Both keys are optional, independent, 64 random bytes in hex or base64:

```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

A key that is set but malformed stops startup. Keep a backup of each: without it the data it seals is gone.
The envelope format is inf512-v1; see [third_party/inf512-v1](third_party/inf512-v1).

## `FP_MASTER_KEY`: command-signing key

Seals the signing key file (AES-256-GCM) when the file is written. API keys are stored only as SHA-256 hashes.
Rotate this key with `npm run rotate-master-key`.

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
* One server process per database file. The server holds an exclusive lock on `<database>.lock` (encrypted
  or not), and a second server exits at startup. The operating system releases the lock if the process
  dies, so a leftover `.lock` file is harmless; do not delete it while a server is running. File locks
  are not reliable on every network file system.
* Migration overwrites the plaintext file but does not scrub old blocks from the disk.

### Rotating `ENC_VOLUME_KEY`

1. Stop the server cleanly. The command refuses to run while a server holds the database lock.
2. With the same `FP_DB_PATH`, set `ENC_VOLUME_KEY` (current) and `ENC_VOLUME_KEY_NEW` in the environment
   and run `npm run rotate-volume-key`.
3. Set `ENC_VOLUME_KEY` to the new value and start the server.
4. Remove the `.pre-rotate-*` backup. It still opens with the old key, under the original path only:
   to roll back, rename it over the database file.

The command changes nothing if the current key does not open the file, the database is not sealed yet,
or a `-wal` or `.tmp` file is next to it.
