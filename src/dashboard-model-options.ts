import { fullModelId } from "./setup-wizard.js";
import type { Provider, ProviderModelCatalog } from "./types.js";

export interface ModelSelectChoice {
  value: string;
  label: string;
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
