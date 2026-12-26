#!/usr/bin/env bash
# Makes a fresh VAPID key pair for phone notifications and stores it as the Worker's secrets:
#   VAPID_PUBLIC_KEY   url-safe base64 raw P-256 public key (65 bytes), shown below; it is public
#   VAPID_PRIVATE_KEY  url-safe base64 private scalar (32 bytes); never printed, never written to disk
# Each key goes straight from memory into `npx wrangler secret put` through its stdin.
# Running it again makes a new pair: every phone then has to turn notifications on again in Settings.
# Usage: bash scripts/vapid-keys.sh
set -euo pipefail
cd "$(dirname "$0")/../worker"
node --input-type=module -e '
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pub = publicKey.export({ format: "jwk" }), priv = privateKey.export({ format: "jwk" });
const raw = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, "base64url"), Buffer.from(pub.y, "base64url")]).toString("base64url");
const put = (name, value) => {
  const r = spawnSync("npx", ["wrangler", "secret", "put", name], { input: value, stdio: ["pipe", "inherit", "inherit"] });
  if (r.status !== 0) { console.error(`\nCould not store ${name}. Nothing else was changed after this point; run the script again.`); process.exit(1); }
};
put("VAPID_PUBLIC_KEY", raw);
put("VAPID_PRIVATE_KEY", priv.d);
console.log(`\nDone. VAPID_PUBLIC_KEY (public, safe to share) is:\n${raw}`);
'
