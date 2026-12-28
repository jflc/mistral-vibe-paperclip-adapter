// Writes a Vibe home whose only model is the local fake server. `extraToml` lets a scenario add policy/tool settings.
import fs from "node:fs"; import path from "node:path";
export function makeVibeHome(home, port, extraToml = "", { trustedCwd } = {}) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "config.toml"), `active_model = "fake"
enable_update_checks = false
enable_telemetry = false
enable_model_catalog = false
enable_builtin_models = false
enable_auto_update = false
${extraToml}

[[providers]]
name = "fake"
api_base = "http://127.0.0.1:${port}/v1"
api_key_env_var = "FAKE_MODEL_KEY"
api_style = "openai"
backend = "generic"

[models.fake]
name = "fake-model"
provider = "fake"
alias = "fake"
input_price = 1.0
output_price = 2.0
thinking_levels = ["low", "medium", "high"]
`);
  if (trustedCwd) fs.writeFileSync(path.join(home, "trusted_folders.toml"), `trusted = [${JSON.stringify(trustedCwd)}]\nuntrusted = []\n`);
}
