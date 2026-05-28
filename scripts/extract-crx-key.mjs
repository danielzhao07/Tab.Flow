// Downloads the published Chrome Web Store .crx for tab.flow, parses the CRX3
// header to extract the SubjectPublicKeyInfo, verifies it hashes to the
// expected extension ID, and prints the base64 value to paste into the
// manifest's "key" field.
import { createHash } from "node:crypto";

const EXT_ID = "hhkfojjoebmllkgfkbdhkginkjiaphie";
const url =
  "https://clients2.google.com/service/update2/crx?response=redirect&prodversion=120&acceptformat=crx3" +
  `&x=id%3D${EXT_ID}%26installsource%3Dondemand%26uc`;

const res = await fetch(url, {
  redirect: "follow",
  headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0" },
});
if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
const buf = Buffer.from(await res.arrayBuffer());

// CRX3 header: "Cr24" | uint32 LE version | uint32 LE headerLen | header bytes
const magic = buf.subarray(0, 4).toString();
if (magic !== "Cr24") throw new Error(`Not a CRX file (magic=${magic})`);
const version = buf.readUInt32LE(4);
if (version !== 3) throw new Error(`Unsupported CRX version: ${version}`);
const headerLen = buf.readUInt32LE(8);
const header = buf.subarray(12, 12 + headerLen);

// Minimal protobuf reader: finds a length-delimited field by number.
function readVarint(b, off) {
  let value = 0n, shift = 0n, pos = off;
  while (true) {
    const byte = b[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
  }
  return [Number(value), pos];
}
function findAllLD(b, fieldNumber) {
  const matches = [];
  let off = 0;
  while (off < b.length) {
    const [tag, o1] = readVarint(b, off); off = o1;
    const fn = tag >>> 3, wt = tag & 7;
    if (wt === 2) {
      const [len, o2] = readVarint(b, off); off = o2;
      const data = b.subarray(off, off + len);
      off += len;
      if (fn === fieldNumber) matches.push(data);
    } else if (wt === 0) {
      [, off] = readVarint(b, off);
    } else if (wt === 5) off += 4;
    else if (wt === 1) off += 8;
    else throw new Error(`Unsupported wire type ${wt}`);
  }
  return matches;
}
function findLD(b, fieldNumber) {
  return findAllLD(b, fieldNumber)[0] ?? null;
}

function idFromKey(key) {
  return createHash("sha256")
    .update(key)
    .digest()
    .subarray(0, 16)
    .toString("hex")
    .split("")
    .map((c) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16)))
    .join("");
}

// CRX3 has multiple signing proofs (developer + Google's store signing key).
// Iterate sha256_with_rsa (field 2) and ecdsa (field 3) and pick the proof
// whose public_key hashes to the expected extension ID.
const proofs = [...findAllLD(header, 2), ...findAllLD(header, 3)];
console.log(`Found ${proofs.length} signing proofs`);

let matched = null;
for (const proof of proofs) {
  const publicKey = findLD(proof, 1); // AsymmetricKeyProof.public_key
  if (!publicKey) continue;
  const id = idFromKey(publicKey);
  console.log(`  proof key → id=${id}${id === EXT_ID ? "  ← MATCH" : ""}`);
  if (id === EXT_ID) matched = publicKey;
}

if (!matched) throw new Error(`No proof matched expected ID ${EXT_ID}`);

console.log("\nManifest key (base64):");
console.log(matched.toString("base64"));
