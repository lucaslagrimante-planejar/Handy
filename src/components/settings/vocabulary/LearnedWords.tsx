// Fork feature: custom words learned per model from the dictation history
// (see src-tauri/src/vocabulary). Shown under the user's own custom words.
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import {
  commands,
  type LearnedVocabulary,
  type LearnedWord,
  type LearnOutcome,
  type LearnProgress,
  type ModelVocabulary,
  type Suspect,
} from "@/bindings";
import { notify } from "@/stores/noticeStore";
import { useModelStore } from "@/stores/modelStore";
import { Button } from "../../ui/Button";
import { Dropdown } from "../../ui/Dropdown";
import { Input } from "../../ui/Input";
import { SettingContainer } from "../../ui/SettingContainer";
import { Spinner } from "../../ui/Spinner";

/** `PROGRESS_EVENT` and `FINISHED_EVENT` in vocabulary/learn.rs. */
const PROGRESS_EVENT = "vocabulary-learning-progress";
const FINISHED_EVENT = "vocabulary-learning-finished";
const AUTO_REFERENCE = "__auto__";
/** Same limit as the custom words field and `MAX_WORD_CHARS`. */
const MAX_WORD_CHARS = 50;

type CommandResult =
  | { status: "ok"; data: LearnedVocabulary }
  | { status: "error"; error: string };

interface LearnedWordsProps {
  descriptionMode?: "inline" | "tooltip";
  grouped?: boolean;
}

const icon = (d: string) => (
  <svg
    className="w-3 h-3"
    fill="none"
    stroke="currentColor"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={d} />
  </svg>
);
const removeIcon = icon("M6 18L18 6M6 6l12 12");
const editIcon = icon(
  "M15.232 5.232l3.536 3.536M9 13l6.232-6.232a2.5 2.5 0 113.536 3.536L12.536 16.536 8 18l1.464-4.536z",
);

/** Strongest first: most misheard, then most recent. */
const byStrength = <T extends { count: number; last_seen?: number }>(
  a: T,
  b: T,
) => b.count - a.count || (b.last_seen ?? 0) - (a.last_seen ?? 0);

const activeSuspects = (vocabulary: ModelVocabulary | undefined): Suspect[] =>
  (vocabulary?.suspects ?? []).filter((s) => !s.dismissed).sort(byStrength);

/** Key of a suspect's typed answer: suspects repeat across models. */
const answerKey = (modelId: string, heardAs: string) =>
  `${modelId}\u0000${heardAs}`;

export const LearnedWords: React.FC<LearnedWordsProps> = ({
  descriptionMode = "tooltip",
  grouped = false,
}) => {
  const { t } = useTranslation();
  const models = useModelStore((state) => state.models);
  const currentModel = useModelStore((state) => state.currentModel);
  const [vocabulary, setVocabulary] = useState<LearnedVocabulary | null>(null);
  // A run outlives this page: its state lives in the backend, read on mount
  // and followed through the events.
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<LearnProgress | null>(null);
  /** How the last run ended, shown under the button. */
  const [outcome, setOutcome] = useState<LearnOutcome | null>(null);
  /** The learned word being respelled, and its draft. */
  const [editing, setEditing] = useState<{
    modelId: string;
    word: string;
  } | null>(null);
  const [draft, setDraft] = useState("");
  /** The correct word typed for each suspect, by `answerKey`. */
  const [answers, setAnswers] = useState<Record<string, string>>({});

  const modelName = useCallback(
    (id: string) => models.find((m) => m.id === id)?.name ?? id,
    [models],
  );

  /** Tells about a run that ended while this page was open. */
  const announce = useRef<(outcome: LearnOutcome) => void>(() => {});
  announce.current = (ended: LearnOutcome) => {
    if (ended.error) {
      notify({
        title: t("settings.advanced.learnedWords.failed"),
        detail: ended.error,
        level: "error",
      });
    }
    const missing = ended.report?.without_reference ?? [];
    if (missing.length > 0) {
      notify({
        title: t("settings.advanced.learnedWords.noReference"),
        detail: missing.map(modelName).join(", "),
        level: "warning",
      });
    }
  };

  useEffect(() => {
    commands.getLearnedVocabulary().then(setVocabulary);
    commands.getLearnCustomWordsStatus().then((status) => {
      setRunning(status.running);
      setProgress(status.progress);
      setOutcome(status.last);
    });
    const stopProgress = listen<LearnProgress>(PROGRESS_EVENT, (event) => {
      setRunning(true);
      setProgress(event.payload);
    });
    const stopFinished = listen<LearnOutcome>(FINISHED_EVENT, (event) => {
      setRunning(false);
      setProgress(null);
      setOutcome(event.payload);
      announce.current(event.payload);
      commands.getLearnedVocabulary().then(setVocabulary);
    });
    return () => {
      stopProgress.then((stop) => stop());
      stopFinished.then((stop) => stop());
    };
  }, []);

  const referenceOptions = useMemo(
    () => [
      {
        value: AUTO_REFERENCE,
        label: t("settings.advanced.learnedWords.auto"),
      },
      ...models
        .filter(
          (m) =>
            m.is_downloaded && m.accuracy_score > 0 && m.id !== currentModel,
        )
        .sort((a, b) => b.accuracy_score - a.accuracy_score)
        .map((m) => ({ value: m.id, label: m.name })),
    ],
    [models, currentModel, t],
  );

  /** Every model with words or suspects, the one in use first. */
  const modelIds = useMemo(
    () =>
      Object.entries(vocabulary?.models ?? {})
        .filter(
          ([, v]) =>
            (v?.words ?? []).length > 0 || activeSuspects(v).length > 0,
        )
        .map(([id]) => id)
        .sort(
          (a, b) =>
            Number(b === currentModel) - Number(a === currentModel) ||
            modelName(a).localeCompare(modelName(b)),
        ),
    [vocabulary, currentModel, modelName],
  );

  const summary = useMemo(() => {
    const report = outcome?.report;
    if (!report) return null;
    if (report.analyzed === 0) {
      return report.without_reference.length > 0
        ? null
        : t("settings.advanced.learnedWords.nothingNew");
    }
    const all = (perModel: Partial<Record<string, string[]>>) =>
      Object.values(perModel).flatMap((words) => words ?? []);
    const learned = all(report.learned);
    const reinforced = all(report.reinforced);
    const suspected = all(report.suspects);
    return [
      t("settings.advanced.learnedWords.done", { count: report.analyzed }),
      learned.length > 0
        ? t("settings.advanced.learnedWords.found", {
            words: learned.join(", "),
          })
        : t("settings.advanced.learnedWords.noneFound"),
      reinforced.length > 0
        ? t("settings.advanced.learnedWords.reinforced", {
            words: reinforced.join(", "),
          })
        : "",
      suspected.length > 0
        ? t("settings.advanced.learnedWords.suspectsFound", {
            words: suspected.join(", "),
          })
        : "",
      report.cancelled ? t("settings.advanced.learnedWords.stopped") : "",
    ]
      .filter(Boolean)
      .join(" ");
  }, [outcome, t]);

  const applyResult = (result: CommandResult) => {
    if (result.status === "ok") {
      setVocabulary(result.data);
    } else {
      notify({ title: result.error, level: "error" });
    }
  };

  const handleLearn = async () => {
    setRunning(true);
    setProgress(null);
    setOutcome(null);
    // The outcome arrives through `FINISHED_EVENT`. An error here without
    // one means a run was already going on: follow it instead.
    const result = await commands.learnCustomWords();
    if (result.status === "error") {
      const status = await commands.getLearnCustomWordsStatus();
      setRunning(status.running);
      setProgress(status.progress);
      if (!status.running) setOutcome(status.last);
    }
  };

  const handleReference = async (value: string) => {
    applyResult(
      await commands.setVocabularyReferenceModel(
        value === AUTO_REFERENCE ? null : value,
      ),
    );
  };

  const startEditing = (modelId: string, word: string) => {
    setEditing({ modelId, word });
    setDraft(word);
  };

  const saveEdit = async () => {
    const current = editing;
    const newWord = draft.trim();
    setEditing(null);
    if (!current || !newWord || newWord === current.word) return;
    applyResult(
      await commands.renameLearnedWord(current.modelId, current.word, newWord),
    );
  };

  const resolveSuspect = async (modelId: string, heardAs: string) => {
    const key = answerKey(modelId, heardAs);
    const word = (answers[key] ?? "").trim();
    if (!word) return;
    applyResult(
      await commands.resolveVocabularySuspect(modelId, heardAs, word),
    );
    setAnswers(({ [key]: _, ...rest }) => rest);
  };

  const progressText = progress
    ? t(`settings.advanced.learnedWords.phase.${progress.phase}`, {
        done: Math.min(progress.done + 1, progress.total),
        total: progress.total,
      })
    : t("settings.advanced.learnedWords.starting");

  const panelClass = `px-4 p-2 ${grouped ? "" : "rounded-lg border border-line"} flex flex-col gap-2`;

  const renderWord = (modelId: string, learned: LearnedWord) =>
    editing?.modelId === modelId && editing.word === learned.word ? (
      <Input
        key={learned.word}
        type="text"
        variant="compact"
        className="max-w-48"
        autoFocus
        value={draft}
        maxLength={MAX_WORD_CHARS}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={saveEdit}
        onKeyDown={(e) => {
          if (e.key === "Enter") saveEdit();
          else if (e.key === "Escape") setEditing(null);
        }}
      />
    ) : (
      <span
        key={learned.word}
        className="inline-flex items-center gap-1 rounded-md border border-line bg-wash px-2 py-0.5 text-sm"
        title={[
          t("settings.advanced.learnedWords.timesTooltip", {
            count: learned.count,
          }),
          (learned.heard_as ?? []).length > 0
            ? t("settings.advanced.learnedWords.heardAs", {
                spellings: (learned.heard_as ?? []).join(", "),
              })
            : "",
        ]
          .filter(Boolean)
          .join("\n")}
      >
        <button
          type="button"
          className="cursor-text disabled:cursor-not-allowed"
          disabled={running}
          onClick={() => startEditing(modelId, learned.word)}
        >
          {learned.word}
        </button>
        <span className="text-xs font-semibold text-logo-primary">
          ×{learned.count}
        </span>
        <button
          type="button"
          className="text-ink-3 hover:text-ink disabled:cursor-not-allowed"
          disabled={running}
          aria-label={t("settings.advanced.learnedWords.edit", {
            word: learned.word,
          })}
          title={t("settings.advanced.learnedWords.edit", {
            word: learned.word,
          })}
          onClick={() => startEditing(modelId, learned.word)}
        >
          {editIcon}
        </button>
        <button
          type="button"
          className="text-ink-3 hover:text-ink disabled:cursor-not-allowed"
          disabled={running}
          aria-label={t("settings.advanced.customWords.remove", {
            word: learned.word,
          })}
          onClick={async () =>
            applyResult(await commands.removeLearnedWord(modelId, learned.word))
          }
        >
          {removeIcon}
        </button>
      </span>
    );

  const renderSuspect = (modelId: string, suspect: Suspect) => {
    const key = answerKey(modelId, suspect.heard_as);
    return (
      <div key={key} className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-40 flex-1 flex-col">
          <span className="text-sm">
            <span className="font-semibold">{suspect.heard_as}</span>{" "}
            <span
              className="text-xs font-semibold text-logo-primary"
              title={t("settings.advanced.learnedWords.suspects.seen", {
                count: suspect.count,
              })}
            >
              ×{suspect.count}
            </span>
          </span>
          {suspect.context && (
            <span
              className="truncate text-xs italic text-ink-3"
              title={suspect.context}
            >
              “{suspect.context}”
            </span>
          )}
        </div>
        <Input
          type="text"
          variant="compact"
          className="max-w-40"
          maxLength={MAX_WORD_CHARS}
          disabled={running}
          placeholder={t("settings.advanced.learnedWords.suspects.placeholder")}
          value={answers[key] ?? ""}
          onChange={(e) =>
            setAnswers((current) => ({ ...current, [key]: e.target.value }))
          }
          onKeyDown={(e) => {
            if (e.key === "Enter") resolveSuspect(modelId, suspect.heard_as);
          }}
        />
        <Button
          variant="primary"
          size="sm"
          disabled={running || !(answers[key] ?? "").trim()}
          onClick={() => resolveSuspect(modelId, suspect.heard_as)}
        >
          {t("settings.advanced.learnedWords.suspects.save")}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={running}
          onClick={async () =>
            applyResult(
              await commands.dismissVocabularySuspect(
                modelId,
                suspect.heard_as,
              ),
            )
          }
        >
          {t("settings.advanced.learnedWords.suspects.dismiss")}
        </Button>
      </div>
    );
  };

  const renderModel = (modelId: string) => {
    const modelVocabulary = vocabulary?.models?.[modelId];
    const words = [...(modelVocabulary?.words ?? [])].sort(byStrength);
    const suspects = activeSuspects(modelVocabulary);
    return (
      <div key={modelId} className={panelClass}>
        <div className="flex items-center justify-between text-xs text-ink-2">
          <span>
            {t("settings.advanced.learnedWords.forModel", {
              model: modelName(modelId),
              count: words.length,
            })}
            {modelId === currentModel && (
              <span className="ml-1 text-logo-primary">
                {t("settings.advanced.learnedWords.inUse")}
              </span>
            )}
          </span>
          <Button
            variant="danger-ghost"
            size="sm"
            disabled={running}
            onClick={async () =>
              applyResult(await commands.clearLearnedWords(modelId))
            }
          >
            {t("settings.advanced.learnedWords.clear")}
          </Button>
        </div>
        {words.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {words.map((learned) => renderWord(modelId, learned))}
          </div>
        )}
        {suspects.length > 0 && (
          <>
            <div className="mt-1 flex flex-col gap-0.5">
              <span className="text-xs text-ink-2">
                {t("settings.advanced.learnedWords.suspects.title", {
                  count: suspects.length,
                })}
              </span>
              <span className="text-xs text-ink-3">
                {t("settings.advanced.learnedWords.suspects.description")}
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {suspects.map((suspect) => renderSuspect(modelId, suspect))}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <>
      <SettingContainer
        title={t("settings.advanced.learnedWords.title")}
        description={t("settings.advanced.learnedWords.description")}
        descriptionMode={descriptionMode}
        grouped={grouped}
        layout="stacked"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Dropdown
            className="min-w-48"
            options={referenceOptions}
            selectedValue={vocabulary?.reference_model ?? AUTO_REFERENCE}
            onSelect={handleReference}
            disabled={running}
          />
          {running ? (
            <>
              <span className="inline-flex items-center gap-2 text-sm text-ink-2">
                <Spinner />
                {progressText}
              </span>
              <Button
                variant="secondary"
                size="md"
                onClick={() => commands.cancelLearnCustomWords()}
              >
                {t("settings.advanced.learnedWords.cancel")}
              </Button>
            </>
          ) : (
            <Button variant="primary" size="md" onClick={handleLearn}>
              {t("settings.advanced.learnedWords.learn")}
            </Button>
          )}
        </div>
        {!running && summary && (
          <p className="mt-2 text-sm text-ink-2">{summary}</p>
        )}
      </SettingContainer>
      {modelIds.map(renderModel)}
    </>
  );
};
