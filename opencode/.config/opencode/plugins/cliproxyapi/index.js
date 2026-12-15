/**
 * CLIProxyAPI provider discovery for the OpenCode V2 plugin API.
 *
 * Port of `opencode-cliproxyapi` (yourcasualdev/opencode-cliproxyapi) 0.1.2,
 * whose published release only implements the V1 plugin API and therefore does
 * not load in OpenCode V2. The discovery, option parsing, and model mapping
 * follow the upstream plugin; the V1 `config` hook is replaced by the V2
 * `ctx.provider.transform` domain API.
 *
 * Behaviour:
 * - Registers a `cliproxyapi` integration so `/connect` can store the API key
 *   in OpenCode's credential store instead of opencode.json.
 * - Discovers CLIProxyAPI's live `/v1/models` catalog using the active
 *   integration credential (with plugin option / environment fallbacks).
 * - Registers it as an OpenCode provider (default id `cliproxyapi`), with
 *   `baseURL` from plugin options, environment variables, or an existing
 *   `providers.<id>` entry.
 * - Enriches models with models.dev metadata when available; models marked as
 *   Anthropic-compatible route through the Anthropic runtime, the rest use the
 *   configured default protocol (`chat` or `responses`).
 */

const DEFAULT_BASE_URL = "http://localhost:8317/v1";
const DEFAULT_PROVIDER_ID = "cliproxyapi";
const DEFAULT_PROVIDER_NAME = "CLIProxyAPI";
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_MODEL_METADATA_URL = "https://models.dev/api.json";

const OPENAI_COMPATIBLE_PACKAGE = "@opencode/ai/providers/openai-compatible";
const RESPONSES_PACKAGE = "@opencode/ai/providers/openai-compatible/responses";
const ANTHROPIC_PACKAGE = "@opencode/ai/providers/anthropic";
const ANTHROPIC_SDK_PACKAGE = "@ai-sdk/anthropic";

/** Fallback limits when models.dev has no entry for a discovered model. */
const DEFAULT_CONTEXT_LIMIT = 200_000;
const DEFAULT_OUTPUT_LIMIT = 32_000;

const LOG_PREFIX = "[cliproxyapi]";

const REFRESH_EVENTS = new Set([
  "integration.updated",
  "credential.switched",
  "credential.updated",
  "config.updated",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOption(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function normalizeBaseURL(value) {
  const url = new URL(value);
  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = pathname.endsWith("/v1") ? pathname : `${pathname}/v1`;
  return url.toString().replace(/\/$/, "");
}

function parseCatalog(input) {
  if (!isRecord(input)) throw new Error("CLIProxyAPI returned a non-object model catalog");
  if (!Array.isArray(input.data)) throw new Error("CLIProxyAPI model catalog is missing the data array");

  const models = input.data
    .map((item) => {
      if (!isRecord(item) || typeof item.id !== "string" || item.id.trim() === "") return undefined;
      return {
        id: item.id,
        ...(typeof item.owned_by === "string" ? { ownedBy: item.owned_by } : {}),
      };
    })
    .filter((item) => item !== undefined);

  if (models.length === 0) throw new Error("CLIProxyAPI returned no usable models");

  const unique = new Map();
  for (const model of models) {
    if (!unique.has(model.id)) unique.set(model.id, model);
  }
  return [...unique.values()];
}

async function discoverModels({ baseURL, apiKey, timeoutMs, fetcher = fetch }) {
  const response = await fetcher(`${baseURL}/models`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 300);
    throw new Error(
      `CLIProxyAPI model discovery failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  return parseCatalog(await response.json());
}

/**
 * Keep the models.dev metadata we use: provider-level npm plus per-model npm,
 * display name, limits, modalities, capabilities, release date, and cost.
 */
function parseModelProtocolCatalog(input) {
  if (!isRecord(input)) throw new Error("Model metadata service returned a non-object catalog");

  return Object.fromEntries(
    Object.entries(input).flatMap(([providerID, provider]) => {
      if (!isRecord(provider)) return [];
      const npm = typeof provider.npm === "string" ? provider.npm : undefined;
      const models = Object.fromEntries(
        Object.entries(isRecord(provider.models) ? provider.models : {}).flatMap(([modelID, model]) => {
          if (!isRecord(model)) return [];
          const entry = {};
          if (isRecord(model.provider) && typeof model.provider.npm === "string") {
            entry.npm = model.provider.npm;
          }
          if (typeof model.name === "string") entry.name = model.name;
          if (isRecord(model.limit)) {
            entry.limit = {
              context: typeof model.limit.context === "number" ? model.limit.context : undefined,
              output: typeof model.limit.output === "number" ? model.limit.output : undefined,
            };
          }
          if (isRecord(model.modalities)) {
            entry.modalities = {
              input: Array.isArray(model.modalities.input)
                ? model.modalities.input.filter((value) => typeof value === "string")
                : undefined,
              output: Array.isArray(model.modalities.output)
                ? model.modalities.output.filter((value) => typeof value === "string")
                : undefined,
            };
          }
          if (typeof model.tool_call === "boolean") entry.tool_call = model.tool_call;
          if (typeof model.attachment === "boolean") entry.attachment = model.attachment;
          if (typeof model.release_date === "string") entry.release_date = model.release_date;
          if (isRecord(model.cost)) {
            entry.cost = {
              input: typeof model.cost.input === "number" ? model.cost.input : undefined,
              output: typeof model.cost.output === "number" ? model.cost.output : undefined,
              cache_read: typeof model.cost.cache_read === "number" ? model.cost.cache_read : undefined,
              cache_write: typeof model.cost.cache_write === "number" ? model.cost.cache_write : undefined,
            };
          }
          return [[modelID, entry]];
        }),
      );
      return npm || Object.keys(models).length > 0
        ? [[providerID, { ...(npm ? { npm } : {}), models }]]
        : [];
    }),
  );
}

async function discoverModelProtocols({ url, timeoutMs, fetcher = fetch }) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 300);
    throw new Error(
      `Model protocol discovery failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  return parseModelProtocolCatalog(await response.json());
}

function discoverProtocols({ url, timeoutMs }) {
  if (url === false) return Promise.resolve({ catalog: {} });
  return discoverModelProtocols({ url, timeoutMs })
    .then((catalog) => ({ catalog }))
    .catch((error) => ({
      catalog: {},
      error: error instanceof Error ? error.message : String(error),
    }));
}

function readOptions(input) {
  if (!isRecord(input)) return {};
  return {
    baseURL: stringOption(input.baseURL),
    apiKey: stringOption(input.apiKey),
    providerID: stringOption(input.providerID),
    providerName: stringOption(input.providerName),
    protocol: input.protocol === "responses" ? "responses" : input.protocol === "chat" ? "chat" : undefined,
    modelMetadataURL: input.modelMetadataURL === false ? false : stringOption(input.modelMetadataURL),
    discoveryTimeoutMs:
      typeof input.discoveryTimeoutMs === "number" && input.discoveryTimeoutMs > 0
        ? input.discoveryTimeoutMs
        : undefined,
    hideTierModels: input.hideTierModels !== false,
  };
}

/**
 * Thinking-level tiers CLIProxyAPI advertises as `<base>-<tier>` model ids.
 * Order here is the order variants are listed in.
 */
const TIER_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];
const TIER_PATTERN = new RegExp(`^(.+)-(${TIER_ORDER.join("|")})$`);
/** Tier a folded model uses when no variant is selected and no plain base id exists. */
const DEFAULT_TIER_PREFERENCE = ["medium", "high", "low", "xhigh", "max", "minimal"];

/**
 * Group `<base>-<tier>` ids under their base. A group needs either a plain
 * `<base>` model in the catalog or at least two tiers, so a lone model that
 * merely ends in `-high` / `-max` is left alone.
 */
function buildTierGroups(catalog) {
  const ids = new Set(catalog.map((model) => model.id));
  const groups = new Map();
  for (const model of catalog) {
    const match = TIER_PATTERN.exec(model.id);
    if (!match) continue;
    const [, base, tier] = match;
    if (!groups.has(base)) groups.set(base, new Map());
    groups.get(base).set(tier, model);
  }
  for (const [base, tiers] of groups) {
    if (!ids.has(base) && tiers.size < 2) groups.delete(base);
  }
  return groups;
}

/**
 * One variant per tier. A variant cannot change `modelID`, so it overrides the
 * request body's `model` field with the tier's id instead.
 */
function tierVariants(tiers) {
  return TIER_ORDER.filter((tier) => tiers.has(tier)).map((tier) => ({
    id: tier,
    body: { model: tiers.get(tier).id },
  }));
}

/**
 * Map the catalog to `Model.Info`, folding thinking-level siblings into
 * variants of a single model. When the gateway has no plain `<base>` id, a
 * model is synthesised whose default request goes to the preferred tier.
 */
function foldTierModels(catalog, input) {
  const groups = buildTierGroups(catalog);
  const ids = new Set(catalog.map((model) => model.id));
  const tierBase = new Map();
  for (const [base, tiers] of groups) {
    for (const model of tiers.values()) tierBase.set(model.id, base);
  }

  const result = [];
  const synthesised = new Set();
  for (const model of catalog) {
    const base = tierBase.get(model.id);
    if (base !== undefined) {
      // The plain base model carries the variants.
      if (ids.has(base) || synthesised.has(base)) continue;
      synthesised.add(base);

      const tiers = groups.get(base);
      const defaultTier = DEFAULT_TIER_PREFERENCE.find((tier) => tiers.has(tier));
      const source = tiers.get(defaultTier);
      const info = toModelInfo(source, input);
      info.id = base;
      info.modelID = source.id;
      info.name =
        info.name === displayName(source.id)
          ? displayName(base)
          : info.name.replace(new RegExp(`[\\s(-]+${defaultTier}\\)?$`, "i"), "");
      info.variants = tierVariants(tiers);
      result.push(info);
      continue;
    }

    const info = toModelInfo(model, input);
    const tiers = groups.get(model.id);
    if (tiers) info.variants = tierVariants(tiers);
    result.push(info);
  }
  return result;
}

function displayName(modelID) {
  return modelID
    .split("-")
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "gpt") return "GPT";
      if (lower === "oss") return "OSS";
      if (lower === "codex") return "Codex";
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

function isImageModel(modelID) {
  return /(?:^|-)image(?:-|$)/i.test(modelID);
}

function supportsAttachments(modelID) {
  return /^(?:claude|gemini|gpt)/i.test(modelID);
}

function resolveModelNpm(catalog, providerID, modelID) {
  const provider = catalog[providerID];
  return provider?.models?.[modelID]?.npm ?? provider?.npm;
}

function resolveModelMetadata(catalog, ownedBy, modelID) {
  if (!ownedBy) return undefined;
  const provider = catalog[ownedBy];
  if (!provider) return undefined;
  if (provider.models?.[modelID]) return provider.models[modelID];
  // Some gateways prefix owned model ids with the upstream owner.
  const prefix = `${ownedBy}/`;
  if (modelID.startsWith(prefix)) {
    const unprefixed = modelID.slice(prefix.length);
    if (provider.models?.[unprefixed]) return provider.models[unprefixed];
  }
  return undefined;
}

function toModelInfo(model, input) {
  const image = isImageModel(model.id);
  const metadata = resolveModelMetadata(input.protocolCatalog, model.ownedBy, model.id);
  const anthropic =
    Boolean(model.ownedBy) &&
    resolveModelNpm(input.protocolCatalog, model.ownedBy, model.id) === ANTHROPIC_SDK_PACKAGE;

  const metadataInput = metadata?.modalities?.input;
  const metadataOutput = metadata?.modalities?.output;
  const inputModalities =
    metadataInput && metadataInput.length > 0
      ? [...metadataInput]
      : image || supportsAttachments(model.id) || metadata?.attachment === true
        ? ["text", "image"]
        : ["text"];
  const outputModalities =
    metadataOutput && metadataOutput.length > 0 ? [...metadataOutput] : image ? ["image"] : ["text"];

  const context = metadata?.limit?.context;
  const output = metadata?.limit?.output;
  const released = metadata?.release_date ? Date.parse(metadata.release_date) : NaN;
  const cost = metadata?.cost;

  const info = {
    id: model.id,
    modelID: model.id,
    providerID: input.providerID,
    name: typeof metadata?.name === "string" && metadata.name.length > 0 ? metadata.name : displayName(model.id),
    capabilities: {
      tools: typeof metadata?.tool_call === "boolean" ? metadata.tool_call : !image,
      input: inputModalities,
      output: outputModalities,
    },
    variants: [],
    time: { released: Number.isFinite(released) ? released : 0 },
    cost: [
      {
        input: cost?.input ?? 0,
        output: cost?.output ?? 0,
        cache: {
          read: cost?.cache_read ?? 0,
          write: cost?.cache_write ?? 0,
        },
      },
    ],
    status: "active",
    enabled: true,
    limit: {
      context: typeof context === "number" && context > 0 ? context : DEFAULT_CONTEXT_LIMIT,
      output: typeof output === "number" && output > 0 ? output : DEFAULT_OUTPUT_LIMIT,
    },
  };

  if (image) info.type = "image";
  if (anthropic) info.package = ANTHROPIC_PACKAGE;

  return info;
}

function buildProviderInfo(input) {
  return {
    id: input.providerID,
    name: input.providerName,
    activation: "enabled",
    package: input.protocol === "responses" ? RESPONSES_PACKAGE : OPENAI_COMPATIBLE_PACKAGE,
    integrationID: input.providerID,
    settings: {
      baseURL: input.baseURL,
    },
  };
}

export default {
  id: "opencode-cliproxyapi",

  async setup(ctx) {
    const options = readOptions(ctx.options);
    const providerID = options.providerID ?? DEFAULT_PROVIDER_ID;
    const providerName = options.providerName ?? DEFAULT_PROVIDER_NAME;

    // ── Integration: `/connect <providerID>` ──────────────────────────────────
    // Registers the API key form and CLIPROXY_API_KEY env fallback. The key is
    // stored as an OpenCode credential connection, not in opencode.json.
    await ctx.integration.transform((editor) => {
      editor.update(providerID, (integration) => {
        integration.name = providerName;
      });
      editor.method.update({
        integrationID: providerID,
        method: {
          type: "key",
          label: `${providerName} API key`,
        },
      });
      editor.method.update({
        integrationID: providerID,
        method: { type: "env", names: ["CLIPROXY_API_KEY"] },
      });
    });

    let existingProvider;
    try {
      existingProvider = (await ctx.provider.get({ providerID }))?.data;
    } catch {
      existingProvider = undefined;
    }

    let baseURL;
    try {
      baseURL = normalizeBaseURL(
        options.baseURL ??
          process.env.CLIPROXY_BASE_URL ??
          stringOption(existingProvider?.settings?.baseURL) ??
          DEFAULT_BASE_URL,
      );
    } catch (error) {
      console.error(`${LOG_PREFIX} invalid baseURL: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    const resolveConnectionApiKey = async () => {
      try {
        const connection = await ctx.integration.connection.active(providerID);
        if (!connection) return undefined;
        const credential = await ctx.integration.connection.resolve(connection);
        if (
          credential &&
          credential.type === "key" &&
          typeof credential.key === "string" &&
          credential.key.length > 0
        ) {
          return credential.key;
        }
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} could not resolve the ${providerID} connection: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return undefined;
    };

    const resolveApiKey = async () =>
      (await resolveConnectionApiKey()) ??
      options.apiKey ??
      stringOption(process.env.CLIPROXY_API_KEY) ??
      stringOption(existingProvider?.settings?.apiKey);

    const timeoutMs = options.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;

    const state = {
      provider: undefined,
      models: [],
    };
    let currentApiKey;

    // ── Provider: dynamic catalog ─────────────────────────────────────────────
    await ctx.provider.transform((editor) => {
      const existing = editor.get(providerID);

      // A hand-curated model list wins, matching the upstream plugin's
      // operator-override posture.
      if (existing && existing.models.size > 0) {
        if (state.provider) {
          editor.update(providerID, (provider) => {
            provider.settings = { ...provider.settings, ...state.provider.settings };
            provider.integrationID = state.provider.integrationID;
            provider.activation = "enabled";
          });
        }
        return;
      }

      if (!state.provider || state.models.length === 0) return;

      if (existing) {
        editor.update(providerID, (provider) => {
          provider.name = provider.name || state.provider.name;
          provider.activation = state.provider.activation;
          provider.package = provider.package || state.provider.package;
          provider.integrationID = state.provider.integrationID;
          provider.settings = { ...state.provider.settings, ...provider.settings };
        });
        editor.models.set(providerID, state.models);
        return;
      }

      editor.add({ info: state.provider, models: state.models });
    });

    // ── HTTP hook: attach the integration credential ──────────────────────────
    // OpenCode may attach the credential itself for integration-backed
    // providers; fill in Authorization only when it is absent.
    await ctx.session.hook(
      "http.request",
      async (event) => {
        if (event.request.headers.has("authorization")) return;
        const apiKey = currentApiKey ?? (await resolveApiKey());
        if (!apiKey) return;
        event.request.headers.set("authorization", `Bearer ${apiKey}`);
      },
      { providerID },
    );

    // ── Refresh ───────────────────────────────────────────────────────────────
    let refreshing = null;

    const refresh = async () => {
      const apiKey = await resolveApiKey();
      currentApiKey = apiKey;

      if (!apiKey) {
        if (state.provider) {
          state.provider = undefined;
          state.models = [];
          await ctx.provider.reload();
        }
        console.log(`${LOG_PREFIX} no API key connected; run /connect ${providerID}`);
        return;
      }

      let catalog;
      let protocolDiscovery;
      try {
        [catalog, protocolDiscovery] = await Promise.all([
          discoverModels({ baseURL, apiKey, timeoutMs }),
          discoverProtocols({
            url: options.modelMetadataURL ?? DEFAULT_MODEL_METADATA_URL,
            timeoutMs,
          }),
        ]);
      } catch (error) {
        console.error(`${LOG_PREFIX} ${error instanceof Error ? error.message : String(error)}`);
        return;
      }

      if (protocolDiscovery.error) {
        console.warn(`${LOG_PREFIX} model metadata unavailable: ${protocolDiscovery.error}`);
      }

      const input = {
        providerID,
        providerName,
        baseURL,
        apiKey,
        protocol: options.protocol ?? "chat",
        protocolCatalog: protocolDiscovery.catalog,
      };

      state.provider = buildProviderInfo(input);
      state.models = options.hideTierModels
        ? foldTierModels(catalog, input)
        : catalog.map((model) => toModelInfo(model, input));
      await ctx.provider.reload();
      console.log(
        `${LOG_PREFIX} discovered ${catalog.length} models from ${baseURL} (${state.models.length} exposed)`,
      );
    };

    const runRefresh = () => {
      if (refreshing) return refreshing;
      refreshing = refresh()
        .catch((error) => {
          console.error(`${LOG_PREFIX} refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          refreshing = null;
        });
      return refreshing;
    };

    // Refresh when /connect stores a credential or the active credential
    // changes, so the provider appears without restarting OpenCode.
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (REFRESH_EVENTS.has(event.type)) await runRefresh();
        }
      } catch (error) {
        if (error?.name !== "AbortError") {
          console.warn(
            `${LOG_PREFIX} event subscription ended: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    })();

    await runRefresh();

    // One delayed retry covers a startup race with the credential service.
    const retryTimer = setTimeout(() => {
      if (!currentApiKey) void runRefresh();
    }, 1_000);

    return () => {
      controller.abort();
      clearTimeout(retryTimer);
    };
  },
};
