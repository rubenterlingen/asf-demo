# Research: Microsoft Foundry for ASF (2026-11-27)

What Foundry can do for ASF's "teach and set up in the customer's environment" model. Checked 2026-11-27 against primary docs only; each claim cites its page (Learn page dates in brackets). "Not stated" means the cited page doesn't say.

## 1. What Foundry is (only what matters for ASF)

- Resource and project: a Foundry resource holds security and billing config; deployments are the model instances you call; a project creates a resource for you. Endpoint `https://{resource}.services.ai.azure.com`. [platform.claude.com/…/claude-in-microsoft-foundry]
- Foundry Models: catalog of models "sold by Azure" (OpenAI, MAI, others) and "from partners" (Anthropic, Mistral, Meta…). Claude is a Non-Microsoft Product bought through Azure Marketplace. [learn …/models-from-partners, 2026-09-21]
- Agent Service: GA. Prompt agents (model + tools, Responses API), hosted agents (your container, per-session VM sandbox), a preview "Microsoft Copilot harness" for prompt agents with file read/write, shell, web and subagents. [learn …/agents/concepts/limits-quotas-regions, 2026-11-18; …/hosted-agents, 2026-11-16]
- Evaluations: built-in (quality, safety, agent: Task Completion, Task Adherence, Tool Call Accuracy, Intent Resolution), custom rubric / prompt / endpoint / code evaluators, trace-based and scheduled evaluation. [learn …/concepts/observability, 2026-10-15; …/custom-evaluators, 2026-11-11]
- Tracing: OpenTelemetry GenAI conventions, stored in Application Insights; GA for prompt, hosted and external agents. [learn …/trace-agent-concept, 2026-08-28]
- Guardrails (content filters): apply to Foundry Models sold by Azure and to agents built in Agent Service, not to agents registered from outside. [learn …/guardrails-overview, 2026-11-02]
- Model router: one deployment that picks among 45 models (OpenAI, Anthropic, MAI, xAI, DeepSeek, Meta, Fireworks) per request; Responses, Chat Completions, Messages (preview, Claude only). [learn …/model-router, 2026-11-18]

## 2. Models, residency, quotas, pricing

Claude
- On Foundry: Opus 5.5 / 5 / 4.8, Sonnet 5.5 / 5, Haiku 5.5 / 4.5 in both hosting options; Fable 5.x, Mythos 5.x (limited), Opus 4.7/4.6, Sonnet 4.6 only "Hosted on Anthropic". [platform.claude.com/…/claude-in-microsoft-foundry]
- Two hosting options. Hosted on Azure: prompts and outputs "never leave Azure"; Global Standard or Data Zone Standard (US). Hosted on Anthropic: "Data might be processed outside Azure, including outside the selected Azure region"; Global Standard only. [learn …/claude-models-hosting-comparison, 2026-09-21]
- EU: no Data Zone for Claude. The Data Zone Standard table lists only US regions; Europe "Not available". Global Standard can be deployed in a Sweden Central resource, but Global means processing "in any Azure region". [learn …/models-from-partners; …/deployment-types, 2026-08-06]
- Data at rest stays in the selected Azure geography for Hosted on Azure. [learn …/claude-models-hosting-comparison]
- Hosted on Azure lacks code execution, newer web search/fetch, Agent Skills, programmatic tool calling, Files API (400 by design); "Claude Code detects deployments hosted on Azure and automatically adapts". Not on Foundry at all: Batches, Admin/Compliance API, Managed Agents. [platform.claude.com/…/claude-in-microsoft-foundry]
- Default quotas (per subscription, shared across regions): Pay-as-you-go Opus 5.5 / Sonnet 5.5 / Haiku 5.5 = 40 RPM, 40k uncached ITPM, 8k OTPM; Enterprise/MCA-E = 10,000 RPM, 10M ITPM, 2M OTPM; Free trial 0. Cache reads don't count to ITPM. Increase via aka.ms/oai/stuquotarequest, not guaranteed. [learn …/claude-models-quotas-limits, 2026-09-21]
- Not supported: CSP subscriptions, free/student/credit-only subscriptions, EA in South Korea. [learn …/use-foundry-models-claude, 2026-09-21]
- Billing: Azure Marketplace, Claude Consumption Units (1 CCU = $0.01), hourly metering, monthly in arrears, no commitment; token rates = Anthropic list price (Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 per MTok in/out under 100k prompt); US Data Zone ×1.1. [platform.claude.com/…/pricing]
- "The CCU meter is MACC-eligible" for both hosting options; discounts via Marketplace private offer. [learn …/claude-models-billing, 2026-10-22]
- No provisioned (PTU) option for Claude is listed; Claude is Global Standard / Data Zone Standard only. [learn …/claude-models-hosting-comparison]

OpenAI and others
- Coding-capable: gpt-6.2-astra/-sol (2026-11-17), gpt-6.1, gpt-6, gpt-5.6, gpt-5.5, gpt-5.4, gpt-5.3-codex, gpt-5.2-codex, gpt-5.1-codex(-mini/-max), codex-mini; codex models are Responses API only. [learn …/models-sold-directly-by-azure, 2026-09-21]
- EU Data Zone Standard (processed within the EU Data Boundary) exists for gpt-6.2, 6.1, 6, 5.6, 5.5, 5.4 in France Central, Germany West Central, Italy North, Norway East, Poland Central, Spain Central, Sweden Central, Switzerland North, West Europe. The codex models are not in the EU Data Zone table. [learn …/models-sold-directly-by-azure-region-availability; …/deployment-types]
- Deployment types: Global / Data Zone / Standard (geography), each pay-per-token or Provisioned (PTU); Batch 50% off. [learn …/deployment-types]
- Some GPT-6 / 5.6 / 5.5 quota tiers need a quota request; Tier 5–6 have quota by default. [learn …/models-sold-directly-by-azure]
- Partner coding model Codestral-2501 is in EU regions but has no tool calling, so not usable by an agent CLI. [learn …/models-from-partners]

## 3. Plugging the agents in

GitHub Copilot CLI (BYOK)
- Current way: `providers.json` (default `~/.copilot/providers.json`, or `COPILOT_PROVIDERS_CONFIG`); it overrides the "legacy `COPILOT_PROVIDER_*` environment variables". Types: `openai`, `azure`, `anthropic`, `local_model`. [docs.github.com …/cli-config-dir-reference; …/cli-command-reference]
- Foundry example (Microsoft's): `{"providers":[{"name":"foundry","type":"azure","baseUrl":"https://<resource>.services.ai.azure.com","apiKey":"…"}],"models":[{"id":"…","provider":"foundry","wireModel":"<deployment>"}]}`, run `copilot --model foundry/<id>`. [learn …/model-router-agents, 2026-11-08]
- Direct deployment: `wireModel` = deployment name, `modelId` = model name; `"wireApi":"responses"` for Responses-only models (codex); without `azure.apiVersion` the CLI uses `/openai/v1`. Models must support tool calling and streaming; set `maxPromptTokens`/`maxOutputTokens`. [docs.github.com …/add-llm-models]
- Values like `$MY_API_KEY` in the file are literal. Keys can come from `apiKeyCommand` (per provider) or `COPILOT_PROVIDER_API_KEY_COMMAND` (run before each request). `bearerToken` exists but "is a static token, not a token-refresh command". [docs.github.com …/cli-config-dir-reference; …/cli-command-reference]
- Env vars still documented: `COPILOT_PROVIDER_BASE_URL`, `COPILOT_PROVIDER_API_KEY`, `COPILOT_PROVIDER_API_KEY_COMMAND`, `COPILOT_PROVIDER_HEADERS`. `COPILOT_PROVIDER_TYPE` isn't in the current reference table I read (it was announced with BYOK, 2026-04-07). [docs.github.com …/authenticate-copilot-cli; …/cli-command-reference; github.blog changelog 2026-04-07]
- Licence: "GitHub authentication is not required if you use your own LLM provider API keys (BYOK)". Without GitHub auth you lose `/delegate`, the GitHub MCP server and GitHub Code Search; telemetry still goes to GitHub unless `COPILOT_OFFLINE=true`. [docs.github.com …/authenticate-copilot-cli]
- For Copilot Business/Enterprise, org policy can turn BYOK off. [learn …/model-router-agents]
- Claude via Copilot's `anthropic` type against `…/anthropic`: not documented by either side.

Claude Code
- `CLAUDE_CODE_USE_FOUNDRY=1`, `ANTHROPIC_FOUNDRY_RESOURCE=<name>` (name only; a URL is refused) or `ANTHROPIC_FOUNDRY_BASE_URL=https://{resource}.services.ai.azure.com/anthropic`. Pin `ANTHROPIC_DEFAULT_OPUS_MODEL` / `_SONNET_` / `_HAIKU_` to deployment names; unpinned `opus` resolves to Opus 4.6. [code.claude.com/docs/en/microsoft-foundry]
- Auth: `ANTHROPIC_FOUNDRY_API_KEY`, or Entra ID via the Azure SDK default credential chain (both unset), or `ANTHROPIC_FOUNDRY_AUTH_TOKEN` (static bearer; takes precedence). Roles: Foundry User or Cognitive Services User on the resource. [code.claude.com/docs/en/microsoft-foundry]
- Name deployments by model ID (or use `modelOverrides`) so Claude Code gets the 1M window right. [code.claude.com/docs/en/microsoft-foundry]

## 4. Keyless auth from GitHub Actions

- `azure/login@v2` with OIDC: federated credential on an Entra app or user-assigned managed identity, `permissions: id-token: write`, inputs `client-id`, `tenant-id`, `subscription-id`. [learn …/connect-from-azure-openid-connect, updated 2026-11-04]
- Foundry inference token scope: `https://ai.azure.com/.default`; role Cognitive Services User on the resource; key auth can be disabled on the resource. [learn …/configure-entra-id, 2026-08-31]
- Claude Code: after `azure/login`, leave key vars unset and the default credential chain picks up the CLI login, or set `ANTHROPIC_FOUNDRY_AUTH_TOKEN=$(az account get-access-token --resource https://ai.azure.com --query accessToken -o tsv)`. [code.claude.com/docs/en/microsoft-foundry; platform.claude.com/…/claude-in-microsoft-foundry]
- Copilot CLI: put the same token in `bearerToken`. It is static, and Entra tokens "typically expire after 1 hour" [platform.claude.com/…/claude-in-microsoft-foundry], so a long run may need the key or a refresh. Whether `apiKeyCommand` output may be an Entra token for the `azure` type: not stated.

## 5. Agent Service vs ASF's loop

- MCP tool: remote endpoints only ("only accepts a remote MCP server endpoint"); a local stdio server has to be self-hosted on Container Apps or Functions; private MCP needs VNet + MCP subnet; non-streaming MCP calls time out at 100 s; `require_approval`. [learn …/tools/model-context-protocol, 2026-11-17]
- Claude in prompt agents: the tool-by-model table lists no Claude model; Agent Service "supports Azure OpenAI models and several Foundry models sold by Azure". Claude reaches agents only through model router (Claude deployed in the same resource). [learn …/limits-quotas-regions; …/model-router-agents]
- Hosted agents: your container (Python or C#), per-session VM-isolated sandbox up to 16 vCPU / 32 GiB, persistent `$HOME` up to 100 GiB, idle timeout 2–240 min, Entra agent identity, OTel to App Insights, Invocations protocol for webhooks (GitHub named), private VNet, billed per allocated CPU/memory per session; 1,000–2,000 concurrent sessions per region by default. [learn …/hosted-agents; …/limits-quotas-regions]
- Copilot harness (preview): Foundry-run shell/file runtime for prompt agents; CPU, memory and lifecycle not configurable; no bring-your-own-model; selected only at agent creation. [learn …/use-tools-skills-copilot-harness, 2026-11-04; …/limits-quotas-regions]
- Fit: a hosted agent could run `copilot -p` or `claude -p` in a container against a cloned repo, but then Foundry is just a sandbox host; the Actions checkout, tests and `GITHUB_TOKEN` scoping are what ASF already gets for free. Prompt agents can't edit a checkout. Recommend: keep the agent loop and the `asf` MCP server in GitHub Actions; use Foundry for models, traces, evals. Revisit hosted agents only for Azure Pipelines customers or a webhook receiver.

## 6. Evaluations and tracing for ASF runs

- Register ASF as an "external agent": Foundry stores only metadata, doesn't host or proxy it. Spans go to the project's Application Insights (`APPLICATIONINSIGHTS_CONNECTION_STRING`); the `invoke_agent` span must carry `gen_ai.agent.id` = the registration's `otel_agent_id`. Then trace-based and scheduled evaluations run over those traces. No human evaluation or red teaming for external agents. [learn …/register-external-agent, 2026-11-11]
- Copilot CLI already exports OTel (`COPILOT_OTEL_ENABLED=true` or `OTEL_EXPORTER_OTLP_ENDPOINT`): `invoke_agent` root with `chat` and `execute_tool` children, GenAI conventions, `gen_ai.agent.id` defaults to `github.copilot.default`; content capture off by default (`OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`). [docs.github.com …/opentelemetry-reference; …/cli-command-reference]
- Gap: Microsoft documents export via the connection string and Azure Monitor distro, not an OTLP endpoint. Getting Copilot's OTLP spans into App Insights needs a collector/exporter in the job; not tested. Claude Code's OTel was not checked in this pass.
- Scoring reviews/retros: rubric or prompt-based evaluators (LLM judge) over traces, or endpoint-based evaluators that call ASF's own scorer. The external-agent page names a GPT deployment as the judge; Claude as judge: not stated. [learn …/custom-evaluators; …/register-external-agent]
- Batch evaluations run in EU regions incl. Sweden Central, Germany West Central, France Central. [learn …/evaluation-regions-limits-virtual-network, 2026-04-03]

## 7. Governance a platform team cares about

- Which models: built-in Azure Policy "Foundry model deployments should only use approved models" (publishers or asset IDs, prefix match) and "…should meet eligibility requirements" (deny preview, only Direct from Azure); both GA, evaluated at deployment. [learn …/model-deployment-policy, 2026-08-18]
- Which deployment types: Azure Policy on `sku.name`, e.g. deny `GlobalStandard` to force Data Zone. [learn …/deployment-types] Note this blocks Claude in the EU entirely.
- Who can call: Entra + Cognitive Services User / Foundry User per resource; disable keys. [learn …/configure-entra-id]
- Network: Foundry resources can sit behind Private Link; hosted agents use a customer VNet. [platform.claude.com/…/claude-in-microsoft-foundry; learn …/hosted-agents] GitHub-hosted runners can't reach a private endpoint; that needs self-hosted runners or Azure private networking for runners (not researched here).
- Content filters: Foundry guardrails cover models sold by Azure, not Claude; for Claude "Anthropic safety systems active". Turning output filters off for Azure models needs approval. [learn …/guardrails-overview; …/claude-models-hosting-comparison]
- Cost: Cost Management with per-model and per-usage-type breakdown for Claude; resource tags appear on cost records, but "Resource tags don't provide project-level cost attribution for Claude", so one Foundry resource per team gives clean chargeback. [learn …/claude-models-billing] Per-consumer limits and spend controls: AI Gateway (Foundry deployments and MCP servers behind gateway endpoints). [learn …/ai-gateway/overview, 2026-10-23]
- Model router governance: subsets checked by the approved-models policy; Auto can be limited or turned off. Model router's Claude routing uses Global Standard deployments of the version the router supports, and "the Foundry portal selects the Azure-hosted version by default, and model router doesn't use it". [learn …/model-router; …/model-router-agents]

## 8. Ranked: how Foundry helps the teach-and-set-up model

1. **Models on the customer's Azure bill, keyless from Actions.** Claude Code with `CLAUDE_CODE_USE_FOUNDRY` + `azure/login` OIDC; Copilot CLI with `providers.json` type `azure`. Effort: small (a Bicep/Terraform template via the Claude on Foundry starter kit, one federated credential, a role assignment, an ASF Begin step that writes `providers.json`). Prereqs: paid non-CSP subscription, Marketplace permissions, quota (Pay-as-you-go 40 RPM won't run a team; Enterprise/MCA-E defaults are fine). Risks: Copilot `bearerToken` is static (~1 h token); Copilot BYOK can be disabled by org policy; pay-as-you-go quota.
2. **An EU residency story per model family.** GPT-5.4+/6.x on EU Data Zone Standard; Claude Hosted on Azure Global Standard (in Azure, not EU-bound) or US Data Zone. Effort: small to write up; it is mostly a decision table for the customer's DPO. Risk: customers with strict EU processing get GPT only, and Copilot CLI with a GPT model is the EU-only path.
3. **Governance kit for the platform team.** Approved-models policy, deployment-type policy, keys disabled, one resource per team for cost, budgets in Cost Management, optionally AI Gateway. Effort: medium (policy assignments + docs). Prereq: Owner / Resource Policy Contributor. Risk: Private Link means GitHub-hosted runners can't reach it.
4. **ASF runs as an external agent: traces + scheduled evals.** Export Copilot CLI OTel to App Insights, register `asf-<task>` agents, rubric evaluators for review quality and retro. Effort: medium, needs a prototype (OTLP → App Insights path, `gen_ai.agent.id` per task). Risks: content capture puts code and prompts in App Insights (redaction, access); judge model is GPT per the docs; GenAI conventions are "Development status".
5. **Model router as one knob for cost.** One deployment behind Copilot (Chat Completions) or Claude Code (Messages). Effort: small. Risks: Claude routing goes to Anthropic-hosted versions (data may leave Azure); effective context = smallest in pool; Messages API is preview. Lowest priority; Agent Service / hosted agents are not on this list for now.

## Sources

- https://code.claude.com/docs/en/microsoft-foundry
- https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry
- https://platform.claude.com/docs/en/about-claude/pricing
- https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models
- https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
- https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
- https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli
- https://docs.github.com/en/copilot/reference/enterprise-administrators/opentelemetry-reference
- https://github.blog/changelog/2026-04-07-copilot-cli-now-supports-byok-and-local-models/
- https://github.blog/changelog/2026-06-17-copilot-cli-supports-enterprise-bring-your-own-key-byok-models/
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-claude
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/claude-models-quotas-limits
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/claude-models-billing
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/claude-models-hosting-comparison
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-from-partners
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/deployment-types
- https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/configure-entra-id
- https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-router
- https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/model-router-agents
- https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/tools/model-context-protocol
- https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/hosted-agents
- https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/limits-quotas-regions
- https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/use-tools-skills-copilot-harness
- https://learn.microsoft.com/en-us/azure/foundry/agents/how-to/register-external-agent
- https://learn.microsoft.com/en-us/azure/foundry/observability/concepts/trace-agent-concept
- https://learn.microsoft.com/en-us/azure/foundry/concepts/observability
- https://learn.microsoft.com/en-us/azure/foundry/concepts/evaluation-evaluators/custom-evaluators
- https://learn.microsoft.com/en-us/azure/foundry/concepts/evaluation-regions-limits-virtual-network
- https://learn.microsoft.com/en-us/azure/foundry/guardrails/guardrails-overview
- https://learn.microsoft.com/en-us/azure/foundry/how-to/model-deployment-policy
- https://learn.microsoft.com/en-us/azure/ai-gateway/overview
- https://learn.microsoft.com/en-us/azure/developer/github/connect-from-azure-openid-connect

## 2026-11-30
Foundry is skipped for now (Ruben, 2026-11-27); Q167–Q170 not decided.
