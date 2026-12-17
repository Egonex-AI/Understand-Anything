import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFingerprintStore, compareFingerprints, contentHash } from "../fingerprint.js";
import { PluginRegistry } from "../plugins/registry.js";
import { JSONConfigParser } from "../plugins/parsers/json-parser.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("hashes distinct source bytes and avoids structural parsing for content-only JSON", () => {
  const root = mkdtempSync(join(tmpdir(), "ua-fingerprint-bytes-"));
  roots.push(root);
  const registry = new PluginRegistry();
  registry.register(new JSONConfigParser());
  const build = () => buildFingerprintStore(root, ["fixture.json"], registry, "baseline", {
    structuralFingerprintLanguages: new Set(["typescript"]),
  });
  const first = Buffer.from([0x80]);
  const second = Buffer.from([0x81]);
  expect(first.toString()).toBe(second.toString());
  writeFileSync(join(root, "fixture.json"), first);
  const previous = build();
  writeFileSync(join(root, "fixture.json"), second);
  const current = build();
  expect(previous.files["fixture.json"].contentHash).toBe(contentHash(first));
  expect(current.files["fixture.json"].contentHash).toBe(contentHash(second));
  expect(compareFingerprints(previous.files["fixture.json"], current.files["fixture.json"]).changeLevel).toBe("STRUCTURAL");
  expect(() => registry.analyzeFile("fixture.json", second.toString())).toThrow();
  writeFileSync(join(root, "fixture.json"), "");
  expect(build().files["fixture.json"].hasStructuralAnalysis).toBe(false);
});
