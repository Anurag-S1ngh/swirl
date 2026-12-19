#!/usr/bin/env node
/**
 * Reviewer-ready packets for opened draft PRs, built from the ledger:
 *   npm run packet -- <key...> [--write] [--json]
 *   npm run packet -- --all [--write] [--json]
 * Without --write the Markdown is printed. With --write:
 *   single key  -> runs/<shiftId>.packet-<key>.md
 *   --all       -> runs/<shiftId>.review-packets.md (index + every opened PR)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, join } from "node:path";
import { PROJECT } from "../src/agents/scribe.js";
import { loadConfig } from "../src/config.js";
import { buildReviewPacket, collectReviewPackets, renderPacketBundle, renderReviewPacket } from "../src/packet.js";
import { readJson } from "../src/store.js";

const PACKET_FLAGS = new Set(["--all", "--write", "--json"]);

function addPacketKeys(keys, raw) {
  for (const key of raw.split(",").map((item) => item.trim()).filter(Boolean)) {
    if (!keys.includes(key)) keys.push(key);
  }
}

function parseArgs(argv) {
  const parsed = { all: false, write: false, json: false, keys: [] };
  for (const arg of argv) {
    if (PACKET_FLAGS.has(arg)) {
      parsed[arg.slice(2)] = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      addPacketKeys(parsed.keys, arg);
    }
  }
  if (parsed.all && parsed.keys.length) throw new Error("use either --all or explicit keys, not both");
  if (!parsed.all && !parsed.keys.length) throw new Error("usage: npm run packet -- <key...> | --all [--write] [--json]");
  return parsed;
}

const args = parseArgs(process.argv.slice(2));
const config = loadConfig();
const ledger = readJson(config.ledgerFile);
if (!ledger?.queue) throw new Error("no shift ledger in state; run a shift first");
const branchPrefix = config.scan.branchPrefix;
const packets = args.all
  ? collectReviewPackets(PROJECT, ledger, { branchPrefix })
  : args.keys.map((key) => buildReviewPacket(PROJECT, ledger, key, { branchPrefix }));
if (!packets.length) throw new Error("no pr_opened entries in this shift ledger — nothing to review yet");

function writtenFile() {
  mkdirSync(config.runsDir, { recursive: true });
  if (args.all) {
    const file = join(config.runsDir, `${ledger.shiftId}.review-packets.md`);
    writeFileSync(file, renderPacketBundle(PROJECT, ledger, packets));
    return file;
  }
  const safe = packets[0].key.replaceAll(/[^\w-]/g, "_");
  const file = join(config.runsDir, `${ledger.shiftId}.packet-${safe}.md`);
  writeFileSync(file, renderReviewPacket(packets[0]));
  return file;
}

if (args.write) {
  const file = writtenFile();
  if (args.json) console.log(JSON.stringify({ shiftId: ledger.shiftId, count: packets.length, file, packets }, null, 2));
  else if (args.all) console.log(`${PROJECT.name} review packets · ${packets.length} PR(s) → ${relative(process.cwd(), file)}`);
  else console.log(`${PROJECT.name} review packet · ${packets[0].key} → ${relative(process.cwd(), file)}`);
} else if (args.json) {
  console.log(JSON.stringify({ shiftId: ledger.shiftId, count: packets.length, packets }, null, 2));
} else if (args.all) {
  console.log(renderPacketBundle(PROJECT, ledger, packets));
} else {
  process.stdout.write(renderReviewPacket(packets[0]));
}
