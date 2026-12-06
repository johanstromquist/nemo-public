import { fullModelId } from "./setup-wizard.js";
import type { Provider, ProviderModelCatalog } from "./types.js";

export interface ModelSelectChoice {
  value: string;
  label: string;
}

/** Avoid a provider catalog request when setup has confirmed the provider is absent. */
export async function loadProviderModelCatalog(
  provider: Provider,
  installed: boolean | undefined,
  load: (provider: Provider) => Promise<ProviderModelCatalog>,
): Promise<ProviderModelCatalog> {
  if (installed === false) return { defaultModel: null, models: [] };
  return load(provider);
}

export function modelForSelection(provider: Provider, catalog: ProviderModelCatalog, modelValue: string): ProviderModelCatalog["models"][number] | undefined {
  const selected = modelValue.trim() || catalog.defaultModel || "";
  return catalog.models.find(item => item.value === selected || item.resolvedModel === selected || fullModelId(provider, item) === selected);
}

export function modelEffortChoices(provider: Provider, catalog: ProviderModelCatalog, modelValue: string,
  selectedEffort: string, inheritedLabel: string): { visible: boolean; choices: ModelSelectChoice[]; selectedValue: string } {
  const model = modelForSelection(provider, catalog, modelValue);
  const levels = model?.supportedEffortLevels ?? [];
  if (!levels.length) return { visible: false, choices: [], selectedValue: "" };
  const choices = [{ value: "", label: inheritedLabel }, ...levels.map(level => ({ value: level, label: level }))];
  const selectedValue = choices.some(choice => choice.value === selectedEffort) ? selectedEffort : "";
  return { visible: true, choices, selectedValue };
}

export function modelCatalogChoices(
  provider: Provider,
  catalog: ProviderModelCatalog,
  selectedValue: string,
  leadingChoices: readonly ModelSelectChoice[] = [],
  savedChoiceBeforeModels = false,
): { choices: ModelSelectChoice[]; selectedValue: string } {
  const selectedModel = catalog.models.find(model => model.value === selectedValue
    || model.resolvedModel === selectedValue || fullModelId(provider, model) === selectedValue);
  const selected = selectedModel ? fullModelId(provider, selectedModel) ?? selectedValue : selectedValue;
  const modelChoices = catalog.models.flatMap(model => {
    const value = fullModelId(provider, model);
    return value ? [{ value, label: model.displayName }] : [];
  });
  const isLeadingChoice = leadingChoices.some(choice => choice.value === selected);
  const isCatalogChoice = modelChoices.some(choice => choice.value === selected);
  const savedChoice = selected && !isLeadingChoice && !isCatalogChoice
    ? [{ value: selected, label: `${selected} (saved)` }]
    : [];
  return {
    choices: [
      ...leadingChoices,
      ...(savedChoiceBeforeModels ? savedChoice : []),
      ...modelChoices,
      ...(!savedChoiceBeforeModels ? savedChoice : []),
    ],
    selectedValue: selected,
  };
}
