# OpenPGP test files

Made with GnuPG 2.4 for `test/get-tor.test.mjs`. They stand in for the Tor Browser developers' key and
a signed Tor Expert Bundle. Nothing here is a real Tor file or key.

- `trusted-key.asc`: "Caelis Test Signer". The primary key only certifies (like the Tor Browser key).
  Three RSA signing subkeys, all created 2024-01-01: one good (`…E5073B81`), one revoked on 2024-07-01
  (`…7CA8D918`), and one that expired on 2025-01-01 (`…231A8FE9`).
- `trusted-key-expired-early.asc`: the same key, with the third subkey's expiry moved to 2024-03-01.
- `payload.bin`: the signed data. The signatures were made on 2024-06-01:
  `good.asc` (SHA-512), `good-sha256.asc`, `sha1.asc` (SHA-1, must be refused), `text.asc` (text mode,
  must be refused), `revoked.asc` (by the later revoked subkey), `expired-in-time.asc` (by the subkey
  that expired later), `stranger.asc` (by an unrelated key).
- `fake-bundle.tar.gz` and `.asc`: a pretend Expert Bundle (pax tar) with `tor/tor.exe`,
  `tor/tor-gencert.exe`, pluggable transports, `data/geoip`, `data/geoip6` and a long-named debug file,
  signed by the good subkey.

Commands, for example: `gpg --faked-system-time 20240601T000000 --digest-algo SHA512 -u '<subkey>!' --armor --detach-sign payload.bin`.
