import { ChevronDown, Play } from "lucide-react";
import { useId } from "react";
import type { SessionStatus } from "../../src/core/types";
import { SOUND_CHOICES, soundLabel, withSound, type SoundChoice, type SoundName, type SoundPrefs } from "../lib/sound";
import { ALERT_STATUSES, STATUS_META } from "../lib/view";
import { Button } from "./ui/button";
import { Card, SettingRow } from "./SettingsParts";
import { Switch } from "./ui/switch";

interface Props {
  prefs: SoundPrefs;
  onChange(next: SoundPrefs): void;
  /** Plays a sound now, so you can hear it before choosing it. */
  onPreview(name: SoundName): void;
}

const SOUNDS_TEXT = "Hear when a session changes, even from another tab or app. Sound starts once you’ve clicked or typed in a dashboard tab. Saved in this browser.";

/** Settings → Notifications → Sounds: one switch for every sound, then the sound each status plays, each with a Play button. */
export function SoundSettings({ prefs, onChange, onPreview }: Props) {
  const id = useId();
  return (
    <Card>
      <SettingRow title="Sounds" description={SOUNDS_TEXT}>
        {({ controlId, descriptionId }) => (
          <Switch id={controlId} checked={prefs.enabled} onCheckedChange={(enabled) => onChange({ ...prefs, enabled })} aria-describedby={descriptionId} data-setting="sounds" />
        )}
      </SettingRow>
      <div role="group" aria-labelledby={`${id}-label`} className="flex flex-col gap-3">
        <span id={`${id}-label`} className="text-sm font-medium">
          Play a sound when a session is
        </span>
        <ul className="flex flex-col gap-2">
          {ALERT_STATUSES.map((s) => (
            <SoundRow key={s} status={s} choice={prefs.sounds[s] ?? "none"} onChoose={(c) => onChange(withSound(prefs, s, c))} onPreview={onPreview} />
          ))}
        </ul>
      </div>
    </Card>
  );
}

function SoundRow({ status, choice, onChoose, onPreview }: { status: SessionStatus; choice: SoundChoice; onChoose(c: SoundChoice): void; onPreview(name: SoundName): void }) {
  const selectId = useId();
  const label = STATUS_META[status].label;
  return (
    <li className="flex items-center gap-2">
      <label htmlFor={selectId} className="min-w-0 flex-1 cursor-pointer text-sm text-muted-foreground">
        {label}
      </label>
      <span className="relative inline-flex">
        <select
          id={selectId}
          value={choice}
          onChange={(e) => onChoose(e.target.value as SoundChoice)}
          data-setting={`sound.${status}`}
          className="h-8 w-32 appearance-none truncate rounded-md border border-input bg-card ps-3 pe-8 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {SOUND_CHOICES.map((c) => (
            <option key={c} value={c}>
              {soundLabel(c)}
            </option>
          ))}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute end-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      </span>
      <Button variant="outline" size="icon-sm" aria-label={`Play sound for ${label}`} disabled={choice === "none"} onClick={() => choice !== "none" && onPreview(choice)} data-setting={`soundPreview.${status}`}>
        <Play aria-hidden="true" />
      </Button>
    </li>
  );
}
