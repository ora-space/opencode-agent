// Adapted from OpenCode's `packages/cli/src/acp/config-option.ts` (MIT, see NOTICE.md in src/adapter).
import { BUILTIN_COMMANDS, type Catalog, findModel } from "./catalog.ts";
import type { ModelInfo, ModelRef } from "./opencode2/api.ts";
import type { JsonObject } from "./acp/rpc.ts";
import { RequestError } from "./acp/rpc.ts";

/** The effort value that leaves the model on its own default variant. */
const DEFAULT_VARIANT = "default";

/** What a session runs with, where it differs from the workspace defaults. */
export type Selection = {
  readonly model?: ModelRef;
  readonly modeID?: string;
};

/** One change a client asked for through a config option. */
export type Change = { readonly model: ModelRef } | { readonly modeID: string };

export function currentModel(catalog: Catalog, selection: Selection): ModelRef {
  return selection.model ?? catalog.defaultModel;
}

/**
 * The model, effort and mode selectors of a session, as ACP config options.
 *
 * Model values are `<provider>/<model>`: the same ids discovery reports, which is what lets Ora
 * apply a model picked before the session existed.
 */
export function configOptions(
  catalog: Catalog,
  selection: Selection,
): JsonObject[] {
  const model = currentModel(catalog, selection);
  const variants =
    findModel(catalog.models, model)?.variants.map((variant) => variant.id) ??
      [];
  const options: JsonObject[] = [{
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: modelValue(model),
    options: catalog.models
      .toSorted((a, b) =>
        a.providerID.localeCompare(b.providerID) || a.name.localeCompare(b.name)
      )
      .map((item) => ({
        value: modelValue(item),
        name: `${
          catalog.providerNames.get(item.providerID) ?? item.providerID
        } / ${item.name}`,
      })),
  }];
  if (variants.length > 0) {
    options.push({
      id: "effort",
      name: "Effort",
      description: "Available effort levels for this model",
      category: "thought_level",
      type: "select",
      currentValue: selectVariant(model.variant, variants),
      options: [...new Set([...variants, DEFAULT_VARIANT])].map((variant) => ({
        value: variant,
        name: variant.split(/[_-]/).map((part) =>
          part ? part.charAt(0).toUpperCase() + part.slice(1) : part
        ).join(" "),
      })),
    });
  }
  options.push({
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: selection.modeID ?? catalog.defaultModeID,
    options: catalog.modes.map((mode) => ({
      value: mode.id,
      name: mode.name,
      ...(mode.description ? { description: mode.description } : {}),
    })),
  });
  return options;
}

/** The slash commands of a workspace: its own commands, the built-ins, then its Skills. */
export function availableCommands(catalog: Catalog): JsonObject[] {
  return [
    ...catalog.commands.map((command) => ({
      name: command.name,
      description: command.description ?? "",
    })),
    ...[...BUILTIN_COMMANDS].map(([name, command]) => ({
      name,
      description: command.description,
    })),
    ...catalog.skills.map((skill) => ({
      name: skill.id,
      description: skill.description ?? "",
    })),
  ];
}

/** Resolves a `session/set_config_option` request into the change it asks for. */
export function resolveChange(
  catalog: Catalog,
  selection: Selection,
  configId: string,
  value: string,
): Change {
  const current = currentModel(catalog, selection);
  switch (configId) {
    case "model":
      return { model: requireModel(catalog, value, current) };
    case "effort": {
      const model = findModel(catalog.models, current);
      if (
        model === undefined ||
        (value !== DEFAULT_VARIANT &&
          !model.variants.some((variant) => variant.id === value))
      ) {
        throw RequestError.invalidParams(`effort not found: ${value}`, {
          effort: value,
        });
      }
      return { model: { ...current, variant: value } };
    }
    case "mode": {
      const mode = catalog.modes.find((item) => item.id === value);
      if (mode === undefined) {
        throw RequestError.invalidParams(`mode not found: ${value}`, {
          mode: value,
        });
      }
      return { modeID: mode.id };
    }
    default:
      throw RequestError.invalidParams(`unknown config option: ${configId}`, {
        configId,
      });
  }
}

/**
 * Reads a model selector value: `<provider>/<model>`, or the same with an effort variant appended.
 */
export function parseModelSelection(
  value: string,
  models: ReadonlyArray<ModelInfo>,
): ModelRef {
  const exact = models.find((model) => modelValue(model) === value);
  if (exact) return { providerID: exact.providerID, id: exact.id };
  const separator = value.lastIndexOf("/");
  const variant = value.slice(separator + 1);
  const base = models.find((model) =>
    modelValue(model) === value.slice(0, separator) &&
    model.variants.some((item) => item.id === variant)
  );
  if (base) return { providerID: base.providerID, id: base.id, variant };
  const providerEnd = value.indexOf("/");
  if (providerEnd === -1) return { providerID: value, id: "" };
  return {
    providerID: value.slice(0, providerEnd),
    id: value.slice(providerEnd + 1),
  };
}

export function modelValue(
  model: { readonly providerID: string; readonly id: string },
): string {
  return `${model.providerID}/${model.id}`;
}

/** OpenCode treats a missing variant as the default one. */
export function sameModel(
  a: ModelRef | undefined,
  b: ModelRef | undefined,
): boolean {
  return a?.providerID === b?.providerID && a?.id === b?.id &&
    (a?.variant ?? DEFAULT_VARIANT) === (b?.variant ?? DEFAULT_VARIANT);
}

function requireModel(
  catalog: Catalog,
  value: string,
  current: ModelRef,
): ModelRef {
  const selected = parseModelSelection(value, catalog.models);
  const model = findModel(catalog.models, selected);
  if (model === undefined) {
    throw RequestError.invalidParams(`model not found: ${value}`, {
      modelId: value,
    });
  }
  const selectedVariant = model.variants.find((variant) =>
    variant.id === selected.variant
  );
  if (selected.variant && selectedVariant === undefined) {
    throw RequestError.invalidParams(`effort not found: ${selected.variant}`, {
      effort: selected.variant,
    });
  }
  // Switching back to the current model keeps the effort the user picked for it.
  const keepsEffort = current.providerID === model.providerID &&
    current.id === model.id &&
    (current.variant === DEFAULT_VARIANT ||
      model.variants.some((variant) => variant.id === current.variant));
  const variant = selectedVariant?.id ??
    (keepsEffort ? current.variant : undefined);
  return { providerID: model.providerID, id: model.id, variant };
}

function selectVariant(
  variant: string | undefined,
  variants: readonly string[],
): string {
  if (!variant || variant === DEFAULT_VARIANT) return DEFAULT_VARIANT;
  if (variants.includes(variant)) return variant;
  if (variants.includes(DEFAULT_VARIANT)) return DEFAULT_VARIANT;
  return variants[0] ?? DEFAULT_VARIANT;
}
