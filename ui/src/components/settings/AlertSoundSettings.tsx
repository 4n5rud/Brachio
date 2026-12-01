import { For, Show, createSignal } from "solid-js";
import { t } from "../../i18n";
import { useAsyncAction } from "../../lib/async-action";
import { alertSoundSettings, previewAlertSound, readCustomSound, updateAlertSound, type AlertSoundKind } from "../../lib/alert-sound";
import { Button } from "../ui/Button";
import { Toggle } from "../ui/Toggle";
import { SettingRow } from "./SettingRow";
import "./AlertSoundSettings.css";

const KINDS: readonly AlertSoundKind[] = ["finished", "ask"];

function AlertSoundRows(props: { kind: AlertSoundKind }) {
  const [problem, setProblem] = createSignal("");
  const [playProblem, setPlayProblem] = createSignal("");
  /** Bumped whenever the chosen file changes, so a preview of the old file cannot report on the new one. */
  let fileEpoch = 0;
  let picker!: HTMLInputElement;
  const setting = () => alertSoundSettings()[props.kind];
  const fileChanged = () => { fileEpoch += 1; setPlayProblem(""); };
  const choose = async (file: File | undefined) => {
    if (!file) return;
    try {
      const result = await readCustomSound(file);
      if (result === "type") setProblem(t("sound.fileType"));
      else if (result === "size") setProblem(t("sound.fileSize"));
      else {
        fileChanged();
        setProblem(updateAlertSound(props.kind, { custom: result }) ? "" : t("sound.fileUnsaved"));
      }
    } catch {
      setProblem(t("sound.fileUnreadable"));
    }
    picker.value = "";
  };
  const test = useAsyncAction(async () => {
    const epoch = fileEpoch;
    const played = await previewAlertSound(props.kind);
    if (epoch === fileEpoch) setPlayProblem(played ? "" : t("sound.fileUnplayable"));
  }, { minMs: 1000 });
  return (
    <>
      <Toggle checked={setting().on} label={t(props.kind === "ask" ? "sound.ask" : "sound.finished")}
        hint={t(props.kind === "ask" ? "sound.askHint" : "sound.finishedHint")}
        onChange={(on) => updateAlertSound(props.kind, { on })} />
      <SettingRow label={t("sound.volume")}>
        <input class="sound-volume" type="range" min="0" max="100" step="5" disabled={!setting().on}
          aria-label={t("sound.volume")} value={Math.round(setting().volume * 100)}
          onInput={(event) => updateAlertSound(props.kind, { volume: event.currentTarget.valueAsNumber / 100 })} />
        <Button size="sm" busy={test.pending()} loadingLabel={t("sound.playing")} disabled={!setting().on} onClick={() => void test.run()}>{t("sound.test")}</Button>
      </SettingRow>
      <SettingRow label={setting().custom?.name ?? t("sound.builtIn")} hint={problem() || playProblem() || undefined} error={!!(problem() || playProblem())}>
        <input ref={picker} class="sound-file" type="file" accept=".wav,.mp3,.ogg,audio/wav,audio/mpeg,audio/ogg" tabIndex={-1}
          onChange={(event) => void choose(event.currentTarget.files?.[0])} />
        <Show when={setting().custom}>
          <Button size="sm" variant="ghost" onClick={() => { fileChanged(); updateAlertSound(props.kind, { custom: null }); setProblem(""); }}>
            {t("sound.reset")}
          </Button>
        </Show>
        <Button size="sm" onClick={() => picker.click()}>{t("sound.chooseFile")}</Button>
      </SettingRow>
    </>
  );
}

/** Per-sound switch, volume, test and custom file for the finished and question sounds. */
export function AlertSoundSettings() {
  return (
    <>
      <For each={KINDS}>{(kind) => <AlertSoundRows kind={kind} />}</For>
      <p class="form-hint">{t("sound.note")}</p>
    </>
  );
}
