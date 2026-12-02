import "./test-env.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  parseHerdConfig,
  resolveRole,
  defaultConfigObject, defaultHerdPath, ensureHerdConfigFile,
} from "../src/config.ts";

describe("parseHerdConfig", () => {
  it("rejects timeout values that overflow Node timers", () => {
    assert.throws(() => parseHerdConfig({ ...defaultConfigObject(), defaults: { timeoutMs: 2_147_483_648 } }), /timeoutMs/);
    assert.equal(parseHerdConfig({ ...defaultConfigObject(), defaults: { timeoutMs: 2_147_483_647 } }).defaults.timeoutMs, 2_147_483_647);
  });
  it("rejects invalid supplied capacity and timeout integers", () => {
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      for (const patch of [{ maxModelConcurrent: value }, { defaults: { timeoutMs: value } }]) {
        assert.throws(() => parseHerdConfig({ ...defaultConfigObject(), ...patch }), JSON.stringify(patch));
      }
    }
  });
  it("parses do[] bucket; drops local model duplicate", () => {
    const cfg = parseHerdConfig({
      local: { model: "Vllm/X", thinking: "low" },
      do: [
        { model: "Vllm/X", thinking: "low" },
        { model: "grok-cli/grok-4.6", thinking: "medium" },
      ],
    });
    assert.deepEqual(
      cfg.do.map((e) => e.model),
      ["grok-cli/grok-4.6"],
    );
  });

  it("do[] must be an array of entries", () => {
    assert.throws(
      () => parseHerdConfig({ do: "grok-cli/grok-4.6" }),
      /\"do\" must be an array/,
    );
    assert.throws(
      () => parseHerdConfig({ do: [{ model: "x" }] }),
      /requires non-empty model and thinking/,
    );
  });

  it("local disabled + do[] passes validation", () => {
    const cfg = parseHerdConfig({
      local: { enabled: false, model: "vllm/x", thinking: "low" },
      do: [{ model: "grok-cli/grok-4.6", thinking: "medium" }],
    });
    assert.equal(cfg.do.length, 1);
  });

  it("local disabled + no think + no do[] fails validation", () => {
    assert.throws(
      () =>
        parseHerdConfig({
          local: { enabled: false, model: "vllm/x", thinking: "low" },
        }),
      /must enable local or define at least one think or do model/,
    );
  });

  it("keeps generated config and implicit run storage in the active profile", t => {
    const profile = join(homedir(), "separate profile");
    process.env.PI_CODING_AGENT_DIR = profile;
    t.after(() => { delete process.env.PI_CODING_AGENT_DIR; });
    assert.equal(defaultHerdPath(), join(profile, "herd.json"));
    assert.equal(ensureHerdConfigFile().sessionDir, join(profile, "herd"));
    assert.ok(existsSync(defaultHerdPath()));
    assert.equal(parseHerdConfig({ sessionDir: "~/custom-runs" }).sessionDir, "~/custom-runs");
  });

  it("parses named worker defaults", () => {
    const cfg = parseHerdConfig(defaultConfigObject());
    assert.equal(cfg.sessionPolicy, "per-job");
    assert.equal(cfg.maxModelConcurrent, 2);
    assert.equal(cfg.local.enabled, true);
    assert.equal(cfg.workers.local!.model, "bonsai/Ternary-Bonsai-2.5-27B");
    assert.equal(cfg.workers.local!.thinking, "xhigh");
    assert.equal(cfg.workers.deepseek!.model, "openrouter/deepseek/deepseek-v4.1-flash");
    assert.equal(cfg.workers.local!.maxConcurrent, 2);
    assert.equal(cfg.defaults.requireOutput, true);
    assert.equal(cfg.defaults.resultDelivery, "pointer");
    assert.equal(cfg.defaults.triggerTurnOnResult, true);
  });

  it("implicit local defaults use Bonsai with thinking xhigh and preserve explicit overrides", () => {
    const local = parseHerdConfig({}).local;
    assert.equal(local.model, "bonsai/Ternary-Bonsai-2.5-27B");
    assert.equal(local.thinking, "xhigh");
    const custom = parseHerdConfig({ local: { model: "custom/model", thinking: "high" } }).local;
    assert.equal(custom.model, "custom/model");
    assert.equal(custom.thinking, "high");
  });

  it("README model registration and worker profile agree with generated defaults", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const [models, herd] = [...readme.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(match => JSON.parse(match[1]!));
    const cfg = parseHerdConfig(defaultConfigObject());
    assert.equal(`bonsai/${models.providers.bonsai.models[0].id}`, cfg.workers.local!.model);
    for (const name of ["local", "astra", "deepseek"]) {
      assert.equal(herd.workers[name].model, cfg.workers[name]!.model);
      assert.equal(herd.workers[name].thinking, cfg.workers[name]!.thinking);
    }
    assert.deepEqual(herd.private, cfg.private);
  });

  it("defaults and example expose static effort profiles with one shared OpenAI capacity group", () => {
    const example = JSON.parse(readFileSync(new URL("../herd.json.example", import.meta.url), "utf8"));
    const defaults = parseHerdConfig(defaultConfigObject()), configured = parseHerdConfig(example);
    assert.deepEqual(defaults.workers, configured.workers);
    assert.deepEqual(defaults.private, { enabled: true, workers: ["local", "deepseek"] });
    assert.deepEqual(configured.private, defaults.private);
    assert.equal(defaults.workers.astra!.model, "openai-codex/gpt-6.2-astra");
    for (const raw of [defaultConfigObject(), example]) {
      const { workers } = parseHerdConfig(raw);
      assert.deepEqual(Object.keys(workers).sort(), ["astra", "deepseek", "local", "sol", "sol_high", "terra"]);
      assert.deepEqual(Object.fromEntries(Object.entries(workers).map(([name, w]) => [name, w.thinking])), { local: "xhigh", deepseek: "high", terra: "medium", sol: "medium", sol_high: "high", astra: "xhigh" });
      assert.equal(workers.local!.maxConcurrent, 2);
      assert.equal(workers.deepseek!.maxConcurrent, 2);
      for (const name of ["terra", "sol", "sol_high", "astra"]) assert.equal(workers[name]!.maxConcurrent, 4);
      for (const name of ["terra", "sol", "sol_high", "astra"]) assert.equal(workers[name]!.group, "codex");
      assert.equal("neon" in workers, false);
      assert.equal(workers.deepseek!.group, "openrouter");
      assert.equal(workers.deepseek!.local, false);
      assert.equal(workers.sol!.model, workers.sol_high!.model);
      assert.match(workers.local!.description, /exact one-file edit/);
      assert.match(workers.astra!.description, /unresolved root cause/);
      assert.match(workers.astra!.description, /Not routine implementation/);
      assert.match(workers.sol!.description, /clear enough to ship/);
      assert.match(workers.deepseek!.description, /independent review/);
      assert.doesNotMatch(workers.local!.description, /Private primary/);
      assert.doesNotMatch(workers.astra!.description, /Smartest worker/);
      assert.doesNotMatch(workers.deepseek!.description, /Private fallback/);
    }
  });

  it("folds old easy/medium/hard into think rank (hard first)", () => {
    const cfg = parseHerdConfig({
      local: { model: "Vllm/X", thinking: "low" },
      easy: [
        { model: "Vllm/X", thinking: "low", local: true },
        { model: "claude-code/claude-sonnet-5", thinking: "medium" },
      ],
      medium: [{ model: "grok-cli/grok-build", thinking: "medium" }],
      hard: [{ model: "claude-code/claude-opus-4-8", thinking: "high" }],
    });
    assert.equal(cfg.local.model, "Vllm/X");
    assert.deepEqual(
      cfg.think.map((e) => e.model),
      [
        "claude-code/claude-opus-4-8",
        "grok-cli/grok-build",
        "claude-code/claude-sonnet-5",
      ],
    );
  });

  it("think[] wins over leftover buckets", () => {
    const cfg = parseHerdConfig({
      local: { model: "Vllm/X", thinking: "low" },
      think: [{ model: "grok-cli/grok-4.6", thinking: "high" }],
      hard: [{ model: "claude-code/claude-opus-4-8", thinking: "high" }],
      defaults: { resultDelivery: "full", triggerTurnOnResult: false },
    });
    assert.equal(cfg.think.length, 1);
    assert.equal(cfg.think[0]!.model, "grok-cli/grok-4.6");
    assert.equal(cfg.defaults.resultDelivery, "full");
    assert.equal(cfg.defaults.triggerTurnOnResult, false);
  });

  it("ignores maxStreams / preferOn / whenFull leftovers", () => {
    const cfg = parseHerdConfig({
      maxModelConcurrent: 2,
      local: {
        model: "Vllm/X",
        thinking: "low",
        maxStreams: 1,
        preferOn: ["easy"],
        whenFull: "overflow",
      },
      think: [{ model: "grok-cli/grok-4.6", thinking: "high" }],
    });
    assert.equal(cfg.maxModelConcurrent, 2);
    assert.equal("maxStreams" in cfg.local, false);
    assert.equal("preferOn" in cfg.local, false);
    assert.equal("whenFull" in cfg.local, false);
  });

  it("rejects empty think when local disabled", () => {
    assert.throws(
      () =>
        parseHerdConfig({
          local: { enabled: false },
          think: [],
        }),
      /enable local or define at least one think/,
    );
  });
});

describe("private config", () => {
  it("omitted private key defaults to disabled", () => {
    const cfg = parseHerdConfig({
      local: { model: "Vllm/X", thinking: "low" },
    });
    assert.equal(cfg.private.enabled, false);
  });

  it("private: {} leaves enabled false", () => {
    const cfg = parseHerdConfig({
      local: { model: "Vllm/X", thinking: "low" },
      private: {},
    });
    assert.equal(cfg.private.enabled, false);
  });

  it("explicit false keeps private disabled", () => {
    const cfg = parseHerdConfig({
      local: { model: "Vllm/X", thinking: "low" },
      private: { enabled: false },
    });
    assert.equal(cfg.private.enabled, false);
  });

  it("explicit true enables private mode", () => {
    const cfg = parseHerdConfig({
      local: { model: "Vllm/X", thinking: "low" },
      private: { enabled: true },
    });
    assert.equal(cfg.private.enabled, true);
  });

  it("non-boolean enabled throws", () => {
    assert.throws(
      () =>
        parseHerdConfig({
          local: { model: "Vllm/X", thinking: "low" },
          private: { enabled: "yes" },
        }),
      /boolean/,
    );
    assert.throws(
      () =>
        parseHerdConfig({
          local: { model: "Vllm/X", thinking: "low" },
          private: { enabled: 1 },
        }),
      /boolean/,
    );
  });

  it("non-object private throws", () => {
    assert.throws(
      () =>
        parseHerdConfig({
          local: { model: "Vllm/X", thinking: "low" },
          private: "on",
        }),
      /object/,
    );
  });
});

describe("resolveRole", () => {
  it("defaults to do", () => {
    assert.equal(resolveRole({}).role, "do");
  });
  it("accepts think aliases", () => {
    assert.equal(resolveRole({ role: "THINK" }).role, "think");
    assert.equal(resolveRole({ role: "review" }).role, "think");
    assert.equal(resolveRole({ role: "plan" }).role, "think");
    assert.equal(resolveRole({ role: "architect" }).role, "think");
    assert.equal(resolveRole({ role: "verify" }).role, "think");
  });
  it("shims difficulty", () => {
    assert.equal(resolveRole({ difficulty: "easy" }).role, "do");
    assert.equal(resolveRole({ difficulty: "medium" }).role, "do");
    const hard = resolveRole({ difficulty: "hard" });
    assert.equal(hard.role, "think");
    assert.match(hard.shim ?? "", /hard/);
  });
  it("role wins over difficulty", () => {
    assert.equal(resolveRole({ role: "do", difficulty: "hard" }).role, "do");
  });
  it("rejects junk", () => {
    assert.throws(() => resolveRole({ role: "hard" }), /do\|think/);
    assert.throws(() => resolveRole({ difficulty: "ultra" }), /easy\|medium\|hard/);
  });
});
