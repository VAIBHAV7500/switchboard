import { Cpu } from "lucide-react";
import { EFFORT_LEVELS, MODEL_ALIASES, modelAlias } from "../../src/core/model";
import type { SessionState } from "../../src/core/types";
import { setEffort, setModel } from "../lib/api";
import { SettingSelect } from "./SettingSelect";

/** Displays or changes the session's model and effort. */
export function ModelEffortControls({ session, title }: { session: SessionState; title: string }) {
  const model = session.usage?.model ?? session.model;
  const alias = modelAlias(model);
  const effort = session.usage?.effort;
  const disabled = session.status === "needs_approval";
  const models = MODEL_ALIASES.map((value) => ({ value, label: value === alias && model ? model : value[0].toUpperCase() + value.slice(1) }));
  const efforts = EFFORT_LEVELS.map((value) => ({ value, label: `${value} effort` }));
  if (session.status === "ended" || !session.tmuxPane) {
    const text = [model, effort ? `${effort} effort` : undefined].filter(Boolean).join(" · ");
    return text ? (
      <span className="inline-flex items-center gap-2">
        <Cpu aria-hidden="true" className="size-4 shrink-0" />
        {text}
      </span>
    ) : null;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Cpu aria-hidden="true" className="size-4 shrink-0" />
      <SettingSelect what="model" ariaLabel={`Model of ${title}`} title="Model (/model in the terminal)" dataAttribute="data-model-select" placeholder={model ?? "Model"} value={alias} options={models} disabled={disabled} onPick={(value) => setModel(session.sessionId, value)} />
      <SettingSelect what="effort" ariaLabel={`Effort of ${title}`} title="Effort (/effort in the terminal)" dataAttribute="data-effort-select" placeholder="Effort" value={effort} options={efforts} disabled={disabled} onPick={(value) => setEffort(session.sessionId, value)} />
      {disabled ? <span className="text-xs text-muted-foreground">Answer the prompt first.</span> : null}
    </span>
  );
}
