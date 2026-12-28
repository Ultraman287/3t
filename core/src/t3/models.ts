/** Models, how hard they think, and what is left of a plan. All of it is what the machine says: nothing here names a model. */
import { isReasoningSelect, selectableProviderOptionChoices } from "@t3tools/client-runtime/model-traits";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerConfig, type ServerProvider, type ServerProviderModel } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { createModelSelection, getProviderOptionDescriptors, normalizeSelectionOptions, withImplicitFastModeDefault } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { planUsageWindows } from "@t3tools/shared/usageLimits";
import { defined, short } from "../map/item.ts";
import type { Env, Model } from "../protocol.ts";
import { shortId } from "../text.ts";

/** What the app is told of: more than it shows at once, so that the model of an open thread is most likely among them. */
const OFFERED = 12;
/** A plan is quiet until this much of it is used. */
const NEARLY = 70;

type Project = Pick<OrchestrationProjectShell, "id"> | OrchestrationProjectShell;
interface Used { modelSelection: ModelSelection; at: number }

const usable = (config: ServerConfig, project: OrchestrationProjectShell["id"] | null) => (p: ServerProvider): boolean =>
  p.installed && isProviderAvailable(p) && p.auth.status !== "unauthenticated" && resolveReportedProviderEnabled(config.settings, project, p);

const nameOf = (p: ServerProvider): string => p.displayName ?? PROVIDER_DISPLAY_NAMES[p.driver] ?? p.instanceId;

const found = (config: ServerConfig, s: Pick<ModelSelection, "instanceId" | "model">): [ServerProvider, ServerProviderModel] | null => {
  const provider = config.providers.find((p) => p.instanceId === s.instanceId);
  const model = provider?.models.find((m) => m.slug === s.model) ?? provider?.models.find((m) => m.aliases?.includes(s.model));
  return provider && model ? [provider, model] : null;
};

const effortOf = (model: ServerProviderModel, s: Pick<ModelSelection, "options"> | null) =>
  getProviderOptionDescriptors({ caps: model.capabilities ?? {}, selections: s?.options ?? [] }).find(isReasoningSelect);

/** The model a new thread of this project gets in T3's own clients. */
export function usual(config: ServerConfig, project: Project): ModelSelection | null {
  const { settings } = resolveProjectSettings(config.settings, project.id, project as OrchestrationProjectShell);
  if (settings.defaultModelSelection) return settings.defaultModelSelection;
  const first = config.providers.filter(usable(config, project.id)).find((p) => p.models.length > 0);
  return first === undefined ? null : { instanceId: first.instanceId, model: (first.models.find((m) => m.isDefault) ?? first.models[0]!).slug };
}

/** How a thread's model is called, for its row. */
export function named(config: ServerConfig | null, s: ModelSelection): { model_name?: string; effort?: string; effort_name?: string } {
  const hit = config && found(config, s);
  if (!hit) return {};
  const effort = effortOf(hit[1], s);
  const chosen = effort?.options.find((o) => o.id === effort.currentValue);
  return defined({ model_name: short(hit[1].shortName ?? hit[1].name), effort: chosen && short(chosen.id), effort_name: chosen && short(chosen.label) });
}

/** The models last worked with, then the favourites, then what each provider starts with. */
export function offered(config: ServerConfig, used: readonly Used[], projects: readonly OrchestrationProjectShell[]): Model[] {
  const fits = usable(config, null);
  const out = new Map<string, Model>();
  const add = (s: ModelSelection | null, wanted: boolean): void => {
    const hit = s && found(config, s);
    if (!hit || out.size >= OFFERED) return;
    const [provider, model] = hit;
    const key = JSON.stringify([provider.instanceId, model.slug]);
    const hidden = config.settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels?.includes(model.slug) === true;
    if (out.has(key) || !fits(provider) || (!wanted && (hidden || model.isLegacy === true)) || shortId(model.slug) !== model.slug || shortId(provider.instanceId) !== provider.instanceId) return;
    const effort = effortOf(model, s);
    out.set(key, defined<Model>({
      provider: provider.instanceId, provider_name: short(nameOf(provider)), model: model.slug, name: short(model.shortName ?? model.name),
      effort_id: effort && short(effort.id), effort: effort?.currentValue && short(effort.currentValue),
      efforts: effort && selectableProviderOptionChoices(effort).slice(0, 12).map((o) => ({ id: short(o.id), label: short(o.label) })),
    }));
  };
  // A project's own model is offered whatever else is, or it could not be shown as chosen.
  for (const p of projects) add(usual(config, p), true);
  for (const u of used.toSorted((a, b) => b.at - a.at)) add(u.modelSelection, false);
  for (const f of config.settings.favorites ?? []) add({ instanceId: ProviderInstanceId.make(f.provider), model: f.model }, false);
  for (const p of config.providers) for (const m of p.models) if (m.isDefault) add({ instanceId: p.instanceId, model: m.slug }, false);
  // The order of the list is the order of use; those of the projects are found by their id.
  const at = new Map(used.toSorted((a, b) => a.at - b.at).map((u) => [JSON.stringify([u.modelSelection.instanceId, u.modelSelection.model]), u.at]));
  return [...out].sort(([a], [b]) => (at.get(b) ?? 0) - (at.get(a) ?? 0)).map(([, m]) => m);
}

/** A choice as T3 stores it, or what is wrong with it. Other options of the same model stay as they were. */
export function chosen(config: ServerConfig, project: OrchestrationProjectShell["id"] | null, was: ModelSelection | null, want: { provider: string; model: string; options?: readonly { id: string; value: string }[] }): ModelSelection | string {
  const hit = found(config, { instanceId: ProviderInstanceId.make(want.provider), model: want.model });
  if (!hit || !usable(config, project)(hit[0])) return "This model cannot be used here now";
  const [provider, model] = hit;
  const same = was !== null && was.instanceId === provider.instanceId && was.model === model.slug;
  const set = want.options ?? [];
  for (const { id, value } of set) {
    const option = model.capabilities?.optionDescriptors?.find((d) => d.id === id);
    if (option?.type !== "select" || !option.options.some((o) => o.id === value)) return "This model does not offer that";
  }
  const kept = same ? (was.options ?? []).filter((o) => !set.some((s) => s.id === o.id)) : [];
  const options = withImplicitFastModeDefault(model.capabilities ?? {}, [...kept, ...set]);
  return normalizeSelectionOptions(createModelSelection(provider.instanceId, model.slug, options), provider.driver, model.capabilities);
}

/** The plans that are nearly used up, the fullest first. */
export function limits(config: ServerConfig | null, now: number): NonNullable<Env["limits"]> {
  return (config?.providers ?? [])
    .filter((p) => p.enabled && p.installed && isProviderAvailable(p) && !p.usageLimits?.unavailable)
    .flatMap((p) => {
      const open = planUsageWindows(p.driver, p.usageLimits?.windows ?? []).filter((w) => w.usedPercent >= NEARLY && !(Date.parse(w.resetsAt ?? "") <= now));
      const worst = open.toSorted((a, b) => b.usedPercent - a.usedPercent)[0];
      return worst === undefined ? [] : [defined<NonNullable<Env["limits"]>[number]>({ name: short(nameOf(p)), label: short(worst.label), percent: Math.floor(worst.usedPercent), resets_ms: Date.parse(worst.resetsAt ?? "") || undefined })];
    })
    .sort((a, b) => b.percent - a.percent)
    .slice(0, 8);
}
