// Which Live Activity on the phone is ours. The phone's reports can arrive late and out of order: iOS
// suspends the app, and often delivers the end of one activity only when it wakes the app for the
// next. So every report names its activity, and the end of an old one never touches the current one.

/** Our belief about the device's Live Activity. `id` and `token` arrive from the app after a push-to-start. */
export interface ActivityRecord {
  id?: string;
  token?: string;
  startedAt: number;
}

export interface ActivityTracking {
  activity?: ActivityRecord;
  /** Activities the phone recently said were over, in case a report about one is still on its way. */
  endedActivities?: string[];
}

const ENDED_LIMIT = 10;

/**
 * The phone reports a running activity and its update token. Returns true if we weren't tracking it:
 * either we lost track of it, or it replaced another. It may be showing old content.
 */
export function reportToken(st: ActivityTracking, { id, token }: { id: string; token: string }, now: number): boolean {
  if (st.endedActivities?.includes(id)) {
    // It ended before its token got here. If we were waiting for a token, it was this one's.
    if (st.activity && !st.activity.id) st.activity = undefined;
    return false;
  }
  const current = st.activity;
  const adopted = !current || (current.id !== undefined && current.id !== id);
  st.activity = { id, token, startedAt: adopted ? now : current.startedAt };
  return adopted;
}

/** The phone reports that an activity is over. Returns whether it was the current one, which is then forgotten. */
export function reportEnded(st: ActivityTracking, id: string): boolean {
  st.endedActivities = [...(st.endedActivities ?? []).filter((x) => x !== id), id].slice(-ENDED_LIMIT);
  if (st.activity?.id !== id) return false;
  st.activity = undefined;
  return true;
}
