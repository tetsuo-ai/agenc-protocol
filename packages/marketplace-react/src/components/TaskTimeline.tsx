/**
 * `<TaskTimeline>` — the lifecycle progress of a hired task.
 *
 * Renders the canonical happy-path stages (Open → In progress → Pending review
 * → Completed) as an ordered, accessible list with the current stage marked,
 * and surfaces the terminal off-path states (Cancelled / Disputed / Rejected-
 * frozen) when reached. One `role="status"` line carries the summary for screen
 * readers: "Step 2 of 4: In progress" on the happy path, the bare label off it.
 * Presentational: it takes a `TaskStatus | null` (from
 * `useTaskStatus().status`) plus loading/error, so it renders under SSR and in
 * Ladle without owning a reader.
 *
 * @module components/TaskTimeline
 */
import type { CSSProperties, ReactNode } from "react";
import { TaskStatus } from "@tetsuo-ai/marketplace-sdk";
import { tc } from "./format.js";
import { StateMessage, cx, rootClass, type ThemableProps } from "./primitives.js";

/** Props for {@link TaskTimeline}. */
export interface TaskTimelineProps extends ThemableProps {
  /** The current task status (from `useTaskStatus().status`). */
  status: TaskStatus | null;
  /** True while loading the status. */
  isLoading?: boolean;
  /** A read error. */
  error?: Error | null;
  /** Retry handler for the error state. */
  onRetry?: () => void;
}

/** The happy-path stages in order. */
const HAPPY_PATH: ReadonlyArray<{ status: TaskStatus; stringId: string }> = [
  { status: TaskStatus.Open, stringId: "components.taskTimeline.status.Open" },
  {
    status: TaskStatus.InProgress,
    stringId: "components.taskTimeline.status.InProgress",
  },
  {
    status: TaskStatus.PendingValidation,
    stringId: "components.taskTimeline.status.PendingValidation",
  },
  {
    status: TaskStatus.Completed,
    stringId: "components.taskTimeline.status.Completed",
  },
];

/**
 * Off-path statuses + their tone class suffix. A turned-down task
 * (RejectFrozen) still moves: it ends Completed or Cancelled.
 */
const OFF_PATH: Partial<Record<TaskStatus, { stringId: string; tone: string }>> =
  {
    [TaskStatus.Cancelled]: {
      stringId: "components.taskTimeline.status.Cancelled",
      tone: "cancelled",
    },
    [TaskStatus.Disputed]: {
      stringId: "components.taskTimeline.status.Disputed",
      tone: "disputed",
    },
    [TaskStatus.RejectFrozen]: {
      stringId: "components.taskTimeline.status.RejectFrozen",
      tone: "rejected",
    },
  };

/**
 * `.agenc-visually-hidden` as an inline style, for `unstyled` only: that mode
 * may not emit the class, and without it the step summary would show up as an
 * extra line of text in the host's layout.
 */
const VISUALLY_HIDDEN: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
};

/** The index of `status` within the happy path, or -1. */
function happyIndex(status: TaskStatus): number {
  return HAPPY_PATH.findIndex((s) => s.status === status);
}

/**
 * Render a task's lifecycle progress.
 */
export function TaskTimeline({
  status,
  isLoading = false,
  error = null,
  onRetry,
  unstyled,
  className,
}: TaskTimelineProps): ReactNode {
  const timelineClass = rootClass("agenc-timeline", unstyled, className);

  if (error) {
    return (
      <div className={timelineClass}>
        <StateMessage kind="error" onRetry={onRetry} unstyled={unstyled} />
      </div>
    );
  }
  if (isLoading && status === null) {
    return (
      <div className={timelineClass}>
        <StateMessage kind="loading" unstyled={unstyled} />
      </div>
    );
  }
  if (status === null) {
    return (
      <div className={timelineClass}>
        <StateMessage
          kind="empty"
          message={tc("components.taskTimeline.empty")}
          unstyled={unstyled}
        />
      </div>
    );
  }

  const offPath = OFF_PATH[status];
  const currentIndex = offPath ? -1 : happyIndex(status);
  const currentStage = HAPPY_PATH[currentIndex];
  // A status this version does not know gets no summary, never a guessed step.
  const stepSummary = currentStage
    ? tc("components.taskTimeline.step", {
        current: currentIndex + 1,
        total: HAPPY_PATH.length,
        label: tc(currentStage.stringId),
      })
    : null;

  return (
    <div
      className={timelineClass}
      role="group"
      aria-label={tc("components.taskTimeline.title")}
    >
      <ol className={unstyled ? undefined : "agenc-timeline__list"}>
        {HAPPY_PATH.map((stage, index) => {
          const done = currentIndex > index;
          const current = currentIndex === index;
          const state = done ? "done" : current ? "current" : "upcoming";
          return (
            <li
              key={stage.status}
              className={
                unstyled
                  ? undefined
                  : cx("agenc-timeline__step", `agenc-timeline__step--${state}`)
              }
              aria-current={current ? "step" : undefined}
            >
              <span
                className={unstyled ? undefined : "agenc-timeline__marker"}
                aria-hidden="true"
              />
              <span className={unstyled ? undefined : "agenc-timeline__label"}>
                {tc(stage.stringId)}
              </span>
            </li>
          );
        })}
      </ol>
      {/* The same element for every status, so a change between two statuses
          updates a live region that is already on the page. */}
      <p
        className={
          unstyled
            ? undefined
            : offPath
              ? cx(
                  "agenc-timeline__terminal",
                  `agenc-timeline__terminal--${offPath.tone}`,
                )
              : "agenc-visually-hidden"
        }
        style={unstyled && !offPath ? VISUALLY_HIDDEN : undefined}
        role="status"
      >
        {offPath ? tc(offPath.stringId) : stepSummary}
      </p>
    </div>
  );
}
