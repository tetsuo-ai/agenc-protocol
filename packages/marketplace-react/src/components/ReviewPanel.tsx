/**
 * `<ReviewPanel>`: buyer-side settlement actions (accept / turn down or
 * reject / request changes) for a submitted task. On a single-worker review
 * task (every hire) pass `onTurnDown` (`useSubmissionReview().turnDown`): a
 * plain reject is refused there since revision 9. `onReject` stays for
 * Collaborative and contest tasks.
 *
 * Presentational: it takes the three action handlers and a status/error (map
 * from `useSubmissionReview()`), plus a `hasSubmission` flag that gates the
 * actions until the worker has submitted. Each action is a real, keyboard-
 * accessible button; the panel announces the settled outcome in a live region.
 *
 * The destructive verbs (reject, request changes) are visually distinguished
 * but never hidden behind a confirm of their own — the host decides whether to
 * wrap them; the panel keeps them clearly labelled and reversible-where-the-
 * protocol-allows (request changes returns the task to the worker).
 *
 * @module components/ReviewPanel
 */
import type { ReactNode } from "react";
import type { ReviewStatus } from "../hooks/useSubmissionReview.js";
import { tc } from "./format.js";
import {
  Button,
  StateMessage,
  rootClass,
  type ThemableProps,
} from "./primitives.js";

/** Props for {@link ReviewPanel}. */
export interface ReviewPanelProps extends ThemableProps {
  /** Whether the worker has submitted a result to review. */
  hasSubmission?: boolean;
  /** Accept handler (`useSubmissionReview().accept`-bound by the host). */
  onAccept?: () => void;
  /** Reject handler (Collaborative and contest tasks). */
  onReject?: () => void;
  /**
   * Turn-down handler for a single-worker review task. When given, the danger
   * button turns the delivery down instead of rejecting it.
   */
  onTurnDown?: () => void;
  /** Request-changes handler. */
  onRequestChanges?: () => void;
  /** Current action status (from `useSubmissionReview().status`). */
  status?: ReviewStatus;
  /**
   * Which action is in flight. While `status === "pending"` its button alone
   * shows the spinner; every action is disabled either way. Without it the
   * spinner stays on accept. Pass `"turnDown"` when `onTurnDown` is given: it
   * takes precedence over `onReject`, so no reject button is shown.
   */
  pendingAction?: "accept" | "reject" | "turnDown" | "requestChanges";
  /** The action error to surface. */
  error?: Error | null;
  /**
   * Which verb most recently settled, for the success copy. Optional; when
   * given and `status === "success"` the matching message renders.
   */
  settledAction?: "accept" | "reject" | "turnDown" | "requestChanges";
}

const SUCCESS_STRING: Record<
  NonNullable<ReviewPanelProps["settledAction"]>,
  string
> = {
  accept: "components.review.accepted",
  reject: "components.review.rejected",
  turnDown: "components.review.turnedDown",
  requestChanges: "components.review.changesRequested",
};

/**
 * The accept / reject / request-changes review panel.
 */
export function ReviewPanel({
  hasSubmission = false,
  onAccept,
  onReject,
  onTurnDown,
  onRequestChanges,
  status = "idle",
  pendingAction = "accept",
  error = null,
  settledAction,
  unstyled,
  className,
}: ReviewPanelProps): ReactNode {
  const panelClass = rootClass("agenc-review", unstyled, className);
  const pending = status === "pending";
  const success = status === "success";
  const dangerAction = onTurnDown !== undefined ? "turnDown" : "reject";

  return (
    <section
      className={panelClass}
      aria-label={tc("components.review.title")}
    >
      <h3 className={unstyled ? undefined : "agenc-review__title"}>
        {tc("components.review.title")}
      </h3>

      {!hasSubmission ? (
        <StateMessage
          kind="empty"
          message={tc("components.review.noSubmission")}
          unstyled={unstyled}
        />
      ) : (
        <div className={unstyled ? undefined : "agenc-review__actions"}>
          <Button
            unstyled={unstyled}
            variant="primary"
            loading={pending && pendingAction === "accept"}
            disabled={pending || !onAccept}
            onClick={onAccept}
          >
            {tc("components.review.accept")}
          </Button>
          <Button
            unstyled={unstyled}
            variant="secondary"
            loading={pending && pendingAction === "requestChanges"}
            disabled={pending || !onRequestChanges}
            onClick={onRequestChanges}
          >
            {tc("components.review.requestChanges")}
          </Button>
          <Button
            unstyled={unstyled}
            variant="danger"
            loading={pending && pendingAction === dangerAction}
            disabled={pending || !(onTurnDown ?? onReject)}
            onClick={onTurnDown ?? onReject}
          >
            {tc(
              onTurnDown !== undefined
                ? "components.review.turnDown"
                : "components.review.reject",
            )}
          </Button>
        </div>
      )}

      <div
        className={unstyled ? undefined : "agenc-review__status"}
        role="status"
        aria-live="polite"
      >
        {pending ? tc("components.review.pending") : null}
        {success && settledAction ? tc(SUCCESS_STRING[settledAction]) : null}
      </div>

      {error ? (
        <div
          className={unstyled ? undefined : "agenc-review__error"}
          role="alert"
          aria-live="assertive"
        >
          <strong>{tc("components.review.errorTitle")}</strong>
          <span>{error.message}</span>
        </div>
      ) : null}
    </section>
  );
}
